import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
  type BigIntStats,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

const FIRST_SAVE_TASK = /^TEXTEDIT-(0[1-9]|10)$/;
const MAX_FIRST_SAVE_BYTES = 2048;

export interface OwnedFirstSaveFileTarget {
  readonly taskId: string;
  readonly outputDirectory: string;
  readonly documentName: string;
  readonly documentPath: string;
  readonly directoryDev: number;
  readonly directoryIno: number;
}

export interface OwnedFirstSaveFileIdentity {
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

export interface OwnedFirstSaveExpectedFileIdentity {
  readonly fileDev: number;
  readonly fileIno: number;
}

/**
 * Confirms the catalog leaf is still absent under the exact owner-controlled directory.
 * Path aliases and symlinked directories are rejected so later receipts bind one spelling.
 */
export function ownedFirstSaveTargetIsAbsent(target: OwnedFirstSaveFileTarget): boolean {
  let directoryFd: number | null = null;
  try {
    if (!validTarget(target)) return false;
    directoryFd = openDirectory(target.outputDirectory);
    const opened = fstatSync(directoryFd, { bigint: true });
    if (!directoryMatches(target, opened)) return false;
    try {
      lstatSync(target.documentPath, { bigint: true });
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    return directoryMatches(target, fstatSync(directoryFd, { bigint: true }));
  } catch {
    return false;
  } finally {
    if (directoryFd !== null) closeSync(directoryFd);
  }
}

/**
 * Independently verifies TextEdit's saved file against Main's frozen expected content.
 * Reads through an O_NOFOLLOW descriptor, checks the descriptor and path before and after,
 * and returns only file identity/hash metadata. File bytes never escape this function.
 */
export function inspectOwnedFirstSaveFile(
  target: OwnedFirstSaveFileTarget,
  expectedText: string,
): OwnedFirstSaveFileIdentity | null {
  if (typeof expectedText !== 'string' || expectedText.includes('\0')
    || [...expectedText].some((character) => {
      const code = character.codePointAt(0)!;
      return code >= 0xd800 && code <= 0xdfff;
    })) return null;
  const expectedBytes = Buffer.from(expectedText, 'utf8');
  if (expectedBytes.length === 0 || expectedBytes.length > MAX_FIRST_SAVE_BYTES) {
    expectedBytes.fill(0);
    return null;
  }
  const expectedHash = createHash('sha256').update(expectedBytes).digest('hex');
  try {
    return inspectOwnedFirstSaveFileVersion(target, expectedHash, expectedBytes.length, expectedBytes);
  } finally {
    expectedBytes.fill(0);
  }
}

/** Rechecks an already pinned saved version when the exact bytes are no longer in scope. */
export function inspectOwnedFirstSaveFileByDigest(
  target: OwnedFirstSaveFileTarget,
  expectedSha256: string,
  expectedByteLength: number,
  expectedIdentity?: OwnedFirstSaveExpectedFileIdentity,
): OwnedFirstSaveFileIdentity | null {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)
    || !Number.isSafeInteger(expectedByteLength) || expectedByteLength < 1
    || expectedByteLength > MAX_FIRST_SAVE_BYTES
    || (expectedIdentity !== undefined && (!positiveSafeInteger(expectedIdentity.fileIno)
      || !nonnegativeSafeInteger(expectedIdentity.fileDev)))) return null;
  return inspectOwnedFirstSaveFileVersion(target, expectedSha256, expectedByteLength, null, expectedIdentity);
}

function inspectOwnedFirstSaveFileVersion(
  target: OwnedFirstSaveFileTarget,
  expectedHash: string,
  expectedLength: number,
  expectedBytes: Buffer | null,
  expectedIdentity?: OwnedFirstSaveExpectedFileIdentity,
): OwnedFirstSaveFileIdentity | null {
  const readBuffer = Buffer.alloc(expectedLength + 1);
  let directoryFd: number | null = null;
  let fileFd: number | null = null;
  try {
    if (!validTarget(target)) return null;
    directoryFd = openDirectory(target.outputDirectory);
    const directoryBefore = fstatSync(directoryFd, { bigint: true });
    if (!directoryMatches(target, directoryBefore)) return null;

    const before = lstatSync(target.documentPath, { bigint: true });
    if (!eligibleFile(before, target) || realpathSync(target.documentPath) !== target.documentPath
      || (expectedIdentity !== undefined && (before.dev !== BigInt(expectedIdentity.fileDev)
        || before.ino !== BigInt(expectedIdentity.fileIno)))) return null;
    fileFd = openSync(target.documentPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fileFd, { bigint: true });
    if (!sameFileVersion(before, opened, target)) return null;

    const count = readAtMost(fileFd, readBuffer);
    if (count !== expectedLength
      || (expectedBytes !== null && !readBuffer.subarray(0, count).equals(expectedBytes))
      || createHash('sha256').update(readBuffer.subarray(0, count)).digest('hex') !== expectedHash) return null;

    const after = fstatSync(fileFd, { bigint: true });
    const pathAfter = lstatSync(target.documentPath, { bigint: true });
    const directoryAfter = fstatSync(directoryFd, { bigint: true });
    if (!sameFileVersion(opened, after, target) || !sameFileVersion(opened, pathAfter, target)
      || !directoryMatches(target, directoryAfter)
      || realpathSync(target.documentPath) !== target.documentPath) return null;

    const directoryPathAfter = lstatSync(target.outputDirectory, { bigint: true });
    if (!directoryMatches(target, directoryPathAfter)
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
      sha256: expectedHash,
    });
  } catch {
    return null;
  } finally {
    readBuffer.fill(0);
    if (fileFd !== null) closeSync(fileFd);
    if (directoryFd !== null) closeSync(directoryFd);
  }
}

function validTarget(target: OwnedFirstSaveFileTarget): boolean {
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || Object.keys(target).sort().join(',') !== [
      'directoryDev', 'directoryIno', 'documentName', 'documentPath', 'outputDirectory', 'taskId',
    ].sort().join(',')
    || typeof target.taskId !== 'string' || !FIRST_SAVE_TASK.test(target.taskId)
    || target.documentName !== `cu-mvp-${target.taskId.toLowerCase()}.txt`
    || typeof target.outputDirectory !== 'string' || !isAbsolute(target.outputDirectory)
    || resolve(target.outputDirectory) !== target.outputDirectory
    || target.outputDirectory.split(/[\\/]/).includes('..')
    || Buffer.byteLength(target.outputDirectory, 'utf8') > 4096
    || /[\u0000-\u001f\u007f-\u009f]/.test(target.outputDirectory)
    || typeof target.documentPath !== 'string'
    || target.documentPath !== join(target.outputDirectory, target.documentName)
    || basename(target.documentPath) !== target.documentName
    || resolve(target.documentPath) !== target.documentPath
    || !positiveSafeInteger(target.directoryIno) || !nonnegativeSafeInteger(target.directoryDev)) return false;
  try {
    return realpathSync(target.outputDirectory) === target.outputDirectory;
  } catch {
    return false;
  }
}

function openDirectory(path: string): number {
  return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

function directoryMatches(target: OwnedFirstSaveFileTarget, value: BigIntStats): boolean {
  const owner = process.getuid?.();
  if (owner === undefined || !value.isDirectory() || value.isSymbolicLink()
    || value.uid !== BigInt(owner) || value.dev !== BigInt(target.directoryDev)
    || value.ino !== BigInt(target.directoryIno) || (value.mode & 0o022n) !== 0n) return false;
  const pathValue = lstatSync(target.outputDirectory, { bigint: true });
  return pathValue.isDirectory() && !pathValue.isSymbolicLink()
    && pathValue.dev === value.dev && pathValue.ino === value.ino && pathValue.uid === value.uid
    && pathValue.mode === value.mode && realpathSync(target.outputDirectory) === target.outputDirectory;
}

function eligibleFile(value: BigIntStats, target: OwnedFirstSaveFileTarget): boolean {
  const owner = process.getuid?.();
  return owner !== undefined && value.isFile() && !value.isSymbolicLink()
    && value.uid === BigInt(owner) && value.nlink === 1n
    && (value.mode & 0o777n) === 0o600n
    && value.dev === BigInt(target.directoryDev)
    && value.size > 0n && value.size <= BigInt(MAX_FIRST_SAVE_BYTES);
}

function sameFileVersion(before: BigIntStats, after: BigIntStats, target: OwnedFirstSaveFileTarget): boolean {
  return eligibleFile(after, target) && before.dev === after.dev && before.ino === after.ino
    && before.uid === after.uid && before.nlink === after.nlink && before.mode === after.mode
    && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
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
