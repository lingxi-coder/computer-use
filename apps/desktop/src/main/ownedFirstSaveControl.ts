import type { Duplex } from 'node:stream';
import type { StopAck } from '@computer-use/desktop-api';
import type { OwnedRevisitChallenge, OwnedRevisitCompletion } from './ownedRevisitTypes.js';

const MAX_FRAME_BYTES = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export type OwnedFirstSaveHostMessage =
  | { type: 'first_save_authorize'; version: 1; request_id: string; request: unknown }
  | { type: 'first_save_receipt'; version: 1; request_id: string; intent_id: string; receipt: unknown }
  | { type: 'first_save_promote'; version: 1; request_id: string; challenge: unknown }
  | { type: 'first_save_watch_handoff'; version: 1; request_id: string }
  | { type: 'first_save_revisit'; version: 1; request_id: string; challenge: OwnedRevisitChallenge }
  | { type: 'first_save_abort'; version: 1; request_id: string; reason_code: string };

export type OwnedFirstSaveMainReply =
  | { type: 'first_save_authorized'; version: 1; request_id: string; accepted: boolean }
  | { type: 'first_save_receipt_accepted'; version: 1; request_id: string; accepted: boolean }
  | { type: 'first_save_promoted'; version: 1; request_id: string; completion: unknown;
    new_device_token: string; new_source_token: string }
  | { type: 'first_save_watch_ready'; version: 1; request_id: string; accepted: boolean }
  | { type: 'first_save_revisited'; version: 1; request_id: string; completion: OwnedRevisitCompletion;
    new_device_token: string; new_source_token: string }
  | { type: 'first_save_rejected'; version: 1; request_id: string; reason_code: string };

export type OwnedFirstSaveControlHandler =
  (message: OwnedFirstSaveHostMessage) => Promise<OwnedFirstSaveMainReply | null> | OwnedFirstSaveMainReply | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function hasExactKeys(value: Record<string, unknown>, names: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...names].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** Only the correlated all-scope cancel ACK can authorize replacing first-save peers. */
export function isOwnedFirstSaveHandoffStopAck(value: unknown): value is StopAck {
  if (!isRecord(value) || !hasExactKeys(value, [
    'at_ms', 'cleanup', 'disposition', 'revoked_permits', 'scope', 'source', 'stop_floor', 'stop_seq',
  ]) || !Number.isSafeInteger(value['at_ms']) || (value['at_ms'] as number) < 0
    || !Number.isSafeInteger(value['revoked_permits']) || (value['revoked_permits'] as number) < 0
    || (value['revoked_permits'] as number) > 0xffff_ffff
    || !Number.isSafeInteger(value['stop_seq']) || (value['stop_seq'] as number) < 1
    || !Number.isSafeInteger(value['stop_floor']) || (value['stop_floor'] as number) < (value['stop_seq'] as number)
    || value['disposition'] !== 'cancel' || value['source'] !== 'supervisor'
    || !['not_needed', 'released'].includes(String(value['cleanup']))) return false;
  const scope = value['scope'];
  return isRecord(scope) && hasExactKeys(scope, ['scope']) && scope['scope'] === 'all';
}

function decodeHostMessage(value: unknown): OwnedFirstSaveHostMessage {
  if (!isRecord(value) || value['version'] !== 1 || !validId(value['request_id'])) {
    throw new Error('private first-save Host message is invalid');
  }
  const base = ['type', 'version', 'request_id'] as const;
  switch (value['type']) {
    case 'first_save_authorize':
      if (!hasExactKeys(value, [...base, 'request']) || !isRecord(value['request'])) break;
      return value as unknown as OwnedFirstSaveHostMessage;
    case 'first_save_receipt':
      if (!hasExactKeys(value, [...base, 'intent_id', 'receipt']) || !validId(value['intent_id'])
        || !isRecord(value['receipt'])) break;
      return value as unknown as OwnedFirstSaveHostMessage;
    case 'first_save_promote':
      if (!hasExactKeys(value, [...base, 'challenge']) || !isRecord(value['challenge'])) break;
      return value as unknown as OwnedFirstSaveHostMessage;
    case 'first_save_watch_handoff':
      if (!hasExactKeys(value, base)) break;
      return value as unknown as OwnedFirstSaveHostMessage;
    case 'first_save_revisit':
      if (!hasExactKeys(value, [...base, 'challenge']) || !isRecord(value['challenge'])) break;
      return value as unknown as OwnedFirstSaveHostMessage;
    case 'first_save_abort':
      if (!hasExactKeys(value, [...base, 'reason_code']) || !validId(value['reason_code'])) break;
      return value as unknown as OwnedFirstSaveHostMessage;
  }
  throw new Error('private first-save Host message is invalid');
}

function validReply(message: OwnedFirstSaveHostMessage, value: unknown): value is OwnedFirstSaveMainReply {
  if (message.type === 'first_save_abort') return value === null;
  if (!isRecord(value) || value['version'] !== 1 || value['request_id'] !== message.request_id) return false;
  const base = ['version', 'request_id'] as const;
  if (value['type'] === 'first_save_rejected') {
    return hasExactKeys(value, ['type', ...base, 'reason_code']) && validId(value['reason_code']);
  }
  switch (message.type) {
    case 'first_save_authorize':
      return value['type'] === 'first_save_authorized'
        && hasExactKeys(value, ['type', ...base, 'accepted']) && typeof value['accepted'] === 'boolean';
    case 'first_save_receipt':
      return value['type'] === 'first_save_receipt_accepted'
        && hasExactKeys(value, ['type', ...base, 'accepted']) && typeof value['accepted'] === 'boolean';
    case 'first_save_promote':
      return value['type'] === 'first_save_promoted'
        && hasExactKeys(value, ['type', ...base, 'completion', 'new_device_token', 'new_source_token'])
        && isRecord(value['completion']) && validToken(value['new_device_token'])
        && validToken(value['new_source_token']) && value['new_device_token'] !== value['new_source_token'];
    case 'first_save_watch_handoff':
      return value['type'] === 'first_save_watch_ready'
        && hasExactKeys(value, ['type', ...base, 'accepted']) && typeof value['accepted'] === 'boolean';
    case 'first_save_revisit':
      return value['type'] === 'first_save_revisited'
        && hasExactKeys(value, ['type', ...base, 'completion', 'new_device_token', 'new_source_token'])
        && isRecord(value['completion']) && validToken(value['new_device_token'])
        && validToken(value['new_source_token']) && value['new_device_token'] !== value['new_source_token'];
  }
}

/** The bounded, one-request-at-a-time Main/Host fd3 protocol for TextEdit first-save. */
export class OwnedFirstSaveControl {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private body: Buffer | null = null;
  private bodyBytes = 0;
  private busy = false;
  private closed = false;
  private readonly requestIds = new Set<string>();

  constructor(
    private readonly stream: Duplex,
    private readonly handle: OwnedFirstSaveControlHandler,
    private readonly onClose: () => void = () => undefined,
  ) {
    stream.on('data', chunk => this.receive(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.once('error', () => this.fail());
    stream.once('end', () => this.fail());
    stream.once('close', () => this.fail());
  }

  close(): void { this.fail(); }

  private receive(chunk: Buffer): void {
    if (this.closed) return;
    let offset = 0;
    while (offset < chunk.length && !this.closed) {
      if (this.busy) { this.fail(); return; }
      if (!this.body) {
        const count = Math.min(4 - this.headerBytes, chunk.length - offset);
        chunk.copy(this.header, this.headerBytes, offset, offset + count);
        this.headerBytes += count;
        offset += count;
        if (this.headerBytes < 4) continue;
        const size = this.header.readUInt32BE(0);
        this.header.fill(0);
        this.headerBytes = 0;
        if (size === 0 || size > MAX_FRAME_BYTES) { this.fail(); return; }
        this.body = Buffer.alloc(size);
      }
      const count = Math.min(this.body.length - this.bodyBytes, chunk.length - offset);
      chunk.copy(this.body, this.bodyBytes, offset, offset + count);
      this.bodyBytes += count;
      offset += count;
      if (this.bodyBytes !== this.body.length) continue;
      let value: unknown;
      try { value = JSON.parse(utf8.decode(this.body)); }
      catch { this.fail(); return; }
      this.body.fill(0);
      this.body = null;
      this.bodyBytes = 0;
      let message: OwnedFirstSaveHostMessage;
      try { message = decodeHostMessage(value); }
      catch { this.fail(); return; }
      if (this.requestIds.has(message.request_id) || this.requestIds.size >= 128) { this.fail(); return; }
      this.requestIds.add(message.request_id);
      this.busy = true;
      void Promise.resolve().then(() => this.handle(message)).then(reply => {
        if (!validReply(message, reply)) { this.fail(); return; }
        if (reply !== null) this.write(reply);
        if (!this.closed) this.busy = false;
      }).catch(() => this.fail());
    }
  }

  private write(value: OwnedFirstSaveMainReply): void {
    if (this.closed) return;
    let body: Buffer;
    try { body = Buffer.from(JSON.stringify(value), 'utf8'); }
    catch { this.fail(); return; }
    if (body.length === 0 || body.length > MAX_FRAME_BYTES) { body.fill(0); this.fail(); return; }
    const frame = Buffer.allocUnsafe(4 + body.length);
    frame.writeUInt32BE(body.length, 0);
    body.copy(frame, 4);
    body.fill(0);
    try {
      this.stream.write(frame, error => {
        frame.fill(0);
        if (error) this.fail();
      });
    } catch { frame.fill(0); this.fail(); }
  }

  private fail(): void {
    if (this.closed) return;
    this.closed = true;
    this.header.fill(0);
    this.body?.fill(0);
    this.body = null;
    this.onClose();
    this.stream.destroy();
  }
}
