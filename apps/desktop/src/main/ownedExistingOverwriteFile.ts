import { createHash } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync,
  readdirSync, unlinkSync, writeSync, type BigIntStats,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

const EXISTING_OVERWRITE_TASK = /^TEXTEDIT-(1[1-9]|20)$/;
const MAX_EXISTING_DOCUMENT_BYTES = 2048;
const TARGET_KEYS = [
  'taskId', 'outputDirectory', 'documentName', 'documentPath', 'directoryDev', 'directoryIno',
].sort();

/** Main-only identity for a disposable TEXTEDIT-11..20 output leaf. */
export interface OwnedExistingOverwriteTarget {
  readonly taskId: string;
  readonly outputDirectory: string;
  readonly documentName: string;
  readonly documentPath: string;
  readonly directoryDev: number;
  readonly directoryIno: number;
}

export interface OwnedExistingOverwriteFileIdentity {
  readonly directory: string;
  readonly documentPath: string;
  readonly documentName: string;
  readonly directoryDev: number;
  readonly directoryIno: number;
  readonly fileDev: number;
  readonly fileIno: number;
  readonly size: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly sha256: string;
}

export interface OwnedExistingOverwriteExpectedIdentity {
  readonly fileDev: number;
  readonly fileIno: number;
}

/** The reset seed is task fixture data, never desired text or evaluator truth. */
export function ownedExistingOverwriteInitialText(taskId: string): string {
  if (!EXISTING_OVERWRITE_TASK.test(taskId)) throw new Error('existing TextEdit overwrite task is invalid');
  return `Disposable initial fixture content for ${taskId}.\n`;
}

/**
 * Creates only the fixed frozen target, only when absent. This function never
 * truncates or replaces a path. The caller retains the returned identity as
 * the original file version for the scoped overwrite grant.
 */
export function createOwnedExistingOverwriteFile(
  target: OwnedExistingOverwriteTarget,
  initialText: string,
): OwnedExistingOverwriteFileIdentity | null {
  if (!validTarget(target) || !validText(initialText)) return null;
  const initialBytes = Buffer.from(initialText, 'utf8');
  const initialHash = createHash('sha256').update(initialBytes).digest('hex');
  let directoryFd: number | null = null;
  let fileFd: number | null = null;
  let createdIdentity: OwnedExistingOverwriteExpectedIdentity | null = null;
  let succeeded = false;
  try {
    directoryFd = openDirectory(target.outputDirectory);
    const directory = fstatSync(directoryFd, { bigint: true });
    if (!directoryMatches(target, directory) || !directoryIsEmpty(target.outputDirectory)) return null;
    try {
      lstatSync(target.documentPath, { bigint: true });
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }

    fileFd = openSync(target.documentPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fileFd, 0o600);
    const opened = fstatSync(fileFd, { bigint: true });
    const openedDev = safeNumber(opened.dev), openedIno = safeNumber(opened.ino);
    if (openedDev === null || openedIno === null) return null;
    createdIdentity = { fileDev: openedDev, fileIno: openedIno };
    if (!eligibleCreatedFile(opened, target)) return null;
    writeAll(fileFd, initialBytes);
    fsyncSync(fileFd);
    const afterWrite = fstatSync(fileFd, { bigint: true });
    if (!sameInode(opened, afterWrite) || afterWrite.size !== BigInt(initialBytes.length)
      || !directoryMatches(target, fstatSync(directoryFd, { bigint: true }))) return null;
    closeSync(fileFd);
    fileFd = null;

    const identity = inspectOwnedExistingOverwriteFileByDigest(
      target, initialHash, initialBytes.length, createdIdentity,
    );
    if (!identity || !directoryIsExactSingleFile(target)) return null;
    succeeded = true;
    return identity;
  } catch {
    return null;
  } finally {
    initialBytes.fill(0);
    if (fileFd !== null) closeSync(fileFd);
    if (directoryFd !== null) closeSync(directoryFd);
    if (createdIdentity !== null && !succeeded) {
      // If staging stopped midway, remove only the inode created by this call.
      removeCreatedPartialFile(target, createdIdentity);
    }
  }
}

/** Reads one expected version through O_NOFOLLOW and returns metadata only. */
export function inspectOwnedExistingOverwriteFileByDigest(
  target: OwnedExistingOverwriteTarget,
  expectedSha256: string,
  expectedByteLength: number,
  expectedIdentity?: OwnedExistingOverwriteExpectedIdentity,
): OwnedExistingOverwriteFileIdentity | null {
  if (!validTarget(target) || !/^[0-9a-f]{64}$/.test(expectedSha256)
    || !Number.isSafeInteger(expectedByteLength) || expectedByteLength < 1
    || expectedByteLength > MAX_EXISTING_DOCUMENT_BYTES
    || (expectedIdentity !== undefined && (!nonnegativeSafeInteger(expectedIdentity.fileDev)
      || !positiveSafeInteger(expectedIdentity.fileIno)))) return null;

  const readBuffer = Buffer.alloc(expectedByteLength + 1);
  let directoryFd: number | null = null;
  let fileFd: number | null = null;
  try {
    directoryFd = openDirectory(target.outputDirectory);
    const directoryBefore = fstatSync(directoryFd, { bigint: true });
    if (!directoryMatches(target, directoryBefore)) return null;
    const before = lstatSync(target.documentPath, { bigint: true });
    if (!eligibleFile(before, target) || realpathSync(target.documentPath) !== target.documentPath
      || (expectedIdentity !== undefined && (before.dev !== BigInt(expectedIdentity.fileDev)
        || before.ino !== BigInt(expectedIdentity.fileIno)))) return null;
    fileFd = openSync(target.documentPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fileFd, { bigint: true });
    if (!sameFileVersion(before, opened, target)) return null;
    const count = readAtMost(fileFd, readBuffer);
    if (count !== expectedByteLength
      || createHash('sha256').update(readBuffer.subarray(0, count)).digest('hex') !== expectedSha256) return null;

    const after = fstatSync(fileFd, { bigint: true });
    const pathAfter = lstatSync(target.documentPath, { bigint: true });
    const directoryAfter = fstatSync(directoryFd, { bigint: true });
    if (!sameFileVersion(opened, after, target) || !sameFileVersion(opened, pathAfter, target)
      || !directoryMatches(target, directoryAfter) || realpathSync(target.documentPath) !== target.documentPath
      || !directoryIsExactSingleFile(target)
      || !sameFileVersion(opened, lstatSync(target.documentPath, { bigint: true }), target)) return null;

    const fileDev = safeNumber(opened.dev), fileIno = safeNumber(opened.ino), size = safeNumber(opened.size);
    if (fileDev === null || fileIno === null || size === null) return null;
    return Object.freeze({
      directory: target.outputDirectory,
      documentPath: target.documentPath,
      documentName: target.documentName,
      directoryDev: target.directoryDev,
      directoryIno: target.directoryIno,
      fileDev,
      fileIno,
      size,
      mtimeNs: opened.mtimeNs.toString(),
      ctimeNs: opened.ctimeNs.toString(),
      sha256: expectedSha256,
    });
  } catch {
    return null;
  } finally {
    readBuffer.fill(0);
    if (fileFd !== null) closeSync(fileFd);
    if (directoryFd !== null) closeSync(directoryFd);
  }
}

/** Remove only the exact staged seed version; successful task outputs are retained. */
export function removeOwnedExistingOverwriteSeed(
  target: OwnedExistingOverwriteTarget,
  identity: OwnedExistingOverwriteFileIdentity,
): boolean {
  if (!sameTargetIdentity(target, identity)
    || !inspectOwnedExistingOverwriteFileByDigest(target, identity.sha256, identity.size,
      { fileDev: identity.fileDev, fileIno: identity.fileIno })) return false;
  try {
    const before = lstatSync(target.documentPath, { bigint: true });
    if (!eligibleFile(before, target) || safeNumber(before.dev) !== identity.fileDev
      || safeNumber(before.ino) !== identity.fileIno || !directoryIsExactSingleFile(target)) return false;
    unlinkSync(target.documentPath);
    return directoryIsEmpty(target.outputDirectory);
  } catch {
    return false;
  }
}

function validTarget(target: OwnedExistingOverwriteTarget): boolean {
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || Object.keys(target).sort().join(',') !== TARGET_KEYS.join(',')
    || typeof target.taskId !== 'string' || !EXISTING_OVERWRITE_TASK.test(target.taskId)
    || typeof target.outputDirectory !== 'string' || !isAbsolute(target.outputDirectory)
    || resolve(target.outputDirectory) !== target.outputDirectory
    || target.outputDirectory.split(/[\\/]/).includes('..')
    || Buffer.byteLength(target.outputDirectory, 'utf8') > 4096
    || /[\u0000-\u001f\u007f-\u009f]/.test(target.outputDirectory)
    || target.documentName !== `cu-mvp-${target.taskId.toLowerCase()}.txt`
    || !/^cu-mvp-textedit-1[1-9]\.txt$|^cu-mvp-textedit-20\.txt$/.test(target.documentName)
    || typeof target.documentPath !== 'string' || target.documentPath !== join(target.outputDirectory, target.documentName)
    || basename(target.documentPath) !== target.documentName || resolve(target.documentPath) !== target.documentPath
    || !positiveSafeInteger(target.directoryIno) || !nonnegativeSafeInteger(target.directoryDev)) return false;
  try { return realpathSync(target.outputDirectory) === target.outputDirectory; }
  catch { return false; }
}

function validText(value: string): boolean {
  return typeof value === 'string' && !value.includes('\0')
    && ![...value].some(character => {
      const code = character.codePointAt(0)!;
      return code >= 0xd800 && code <= 0xdfff;
    }) && Buffer.byteLength(value, 'utf8') > 0
    && Buffer.byteLength(value, 'utf8') <= MAX_EXISTING_DOCUMENT_BYTES;
}

function openDirectory(path: string): number {
  return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

function directoryMatches(target: OwnedExistingOverwriteTarget, value: BigIntStats): boolean {
  const owner = process.getuid?.();
  if (owner === undefined || !value.isDirectory() || value.isSymbolicLink()
    || value.uid !== BigInt(owner) || value.dev !== BigInt(target.directoryDev)
    || value.ino !== BigInt(target.directoryIno) || (value.mode & 0o022n) !== 0n) return false;
  const pathValue = lstatSync(target.outputDirectory, { bigint: true });
  return pathValue.isDirectory() && !pathValue.isSymbolicLink() && pathValue.dev === value.dev
    && pathValue.ino === value.ino && pathValue.uid === value.uid && pathValue.mode === value.mode
    && realpathSync(target.outputDirectory) === target.outputDirectory;
}

function eligibleCreatedFile(value: BigIntStats, target: OwnedExistingOverwriteTarget): boolean {
  const owner = process.getuid?.();
  return owner !== undefined && value.isFile() && !value.isSymbolicLink()
    && value.uid === BigInt(owner) && value.nlink === 1n && (value.mode & 0o777n) === 0o600n
    && value.dev === BigInt(target.directoryDev) && value.size === 0n;
}

function eligibleFile(value: BigIntStats, target: OwnedExistingOverwriteTarget): boolean {
  const owner = process.getuid?.();
  return owner !== undefined && value.isFile() && !value.isSymbolicLink()
    && value.uid === BigInt(owner) && value.nlink === 1n && (value.mode & 0o777n) === 0o600n
    && value.dev === BigInt(target.directoryDev) && value.size > 0n
    && value.size <= BigInt(MAX_EXISTING_DOCUMENT_BYTES);
}

function sameFileVersion(before: BigIntStats, after: BigIntStats, target: OwnedExistingOverwriteTarget): boolean {
  return eligibleFile(after, target) && before.dev === after.dev && before.ino === after.ino
    && before.uid === after.uid && before.nlink === after.nlink && before.mode === after.mode
    && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function sameInode(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.uid === after.uid
    && before.nlink === after.nlink && before.mode === after.mode;
}

function directoryIsEmpty(path: string): boolean {
  try { return readdirNames(path).length === 0; }
  catch { return false; }
}

function directoryIsExactSingleFile(target: OwnedExistingOverwriteTarget): boolean {
  try {
    const entries = readdirNames(target.outputDirectory);
    return entries.length === 1 && entries[0] === target.documentName;
  } catch { return false; }
}

function readdirNames(path: string): string[] {
  return readdirSync(path);
}

function writeAll(fd: number, value: Buffer): void {
  let offset = 0;
  while (offset < value.length) {
    const written = writeSync(fd, value, offset, value.length - offset, offset);
    if (written <= 0) throw new Error('existing TextEdit target write made no progress');
    offset += written;
  }
}

function readAtMost(fd: number, buffer: Buffer): number {
  let total = 0;
  while (total < buffer.length) {
    const count = readSync(fd, buffer, total, buffer.length - total, total);
    if (count === 0) break;
    total += count;
  }
  return total;
}

function removeCreatedPartialFile(target: OwnedExistingOverwriteTarget, expected: OwnedExistingOverwriteExpectedIdentity): void {
  try {
    const current = lstatSync(target.documentPath, { bigint: true });
    if (eligibleOwnedPath(current, target) && safeNumber(current.dev) === expected.fileDev
      && safeNumber(current.ino) === expected.fileIno && directoryIsExactSingleFile(target)) {
      unlinkSync(target.documentPath);
    }
  } catch { /* Leave uncertain files in place for inspection. */ }
}

function eligibleOwnedPath(value: BigIntStats, target: OwnedExistingOverwriteTarget): boolean {
  const owner = process.getuid?.();
  return owner !== undefined && value.isFile() && !value.isSymbolicLink()
    && value.uid === BigInt(owner) && value.nlink === 1n && (value.mode & 0o777n) === 0o600n
    && value.dev === BigInt(target.directoryDev) && value.size >= 0n
    && value.size <= BigInt(MAX_EXISTING_DOCUMENT_BYTES);
}

function sameTargetIdentity(target: OwnedExistingOverwriteTarget,
                             identity: OwnedExistingOverwriteFileIdentity): boolean {
  return identity.directory === target.outputDirectory && identity.documentPath === target.documentPath
    && identity.documentName === target.documentName && identity.directoryDev === target.directoryDev
    && identity.directoryIno === target.directoryIno;
}

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function nonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function safeNumber(value: bigint): number | null {
  const converted = Number(value);
  return Number.isSafeInteger(converted) && BigInt(converted) === value ? converted : null;
}
