import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import test from 'node:test';

import { isOwnedFirstSaveHandoffStopAck, OwnedFirstSaveControl, type OwnedFirstSaveMainReply } from '../src/main/ownedFirstSaveControl.js';
import type { OwnedRevisitCompletion } from '../src/main/ownedRevisitTypes.js';

class TestDuplex extends Duplex {
  readonly written: Buffer[] = [];
  _read(): void {}
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.written.push(Buffer.from(chunk));
    callback();
  }
  send(value: unknown, chunks: readonly number[] = []): void {
    const body = Buffer.from(JSON.stringify(value), 'utf8');
    const frame = Buffer.alloc(4 + body.length);
    frame.writeUInt32BE(body.length, 0);
    body.copy(frame, 4);
    body.fill(0);
    let offset = 0;
    for (const size of chunks) {
      if (offset >= frame.length) break;
      this.push(Buffer.from(frame.subarray(offset, offset + size)));
      offset += size;
    }
    if (offset < frame.length) this.push(Buffer.from(frame.subarray(offset)));
    frame.fill(0);
  }
  decodedReplies(): unknown[] {
    return this.written.map(frame => JSON.parse(frame.subarray(4).toString('utf8')) as unknown);
  }
}

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('first-save control parses fragmented frames and replies with the exact correlated authorization', async () => {
  const stream = new TestDuplex();
  const seen: string[] = [];
  const control = new OwnedFirstSaveControl(stream, message => {
    seen.push(message.type);
    return { type: 'first_save_authorized', version: 1, request_id: message.request_id, accepted: true };
  });
  stream.send({ type: 'first_save_authorize', version: 1, request_id: 'first-save-1', request: { grant: {}, intent: {}, acked_stop_seq: 0 } }, [1, 2, 3, 7]);
  await tick();
  assert.deepEqual(seen, ['first_save_authorize']);
  assert.deepEqual(stream.decodedReplies(), [{
    type: 'first_save_authorized', version: 1, request_id: 'first-save-1', accepted: true,
  }]);
  control.close();
});

test('first-save control requires one outstanding request and unique request IDs', async () => {
  const stream = new TestDuplex();
  let release!: (reply: OwnedFirstSaveMainReply) => void;
  const control = new OwnedFirstSaveControl(stream, _message => new Promise(resolve => { release = resolve; }));
  stream.send({ type: 'first_save_watch_handoff', version: 1, request_id: 'handoff-1' });
  await tick();
  release({ type: 'first_save_watch_ready', version: 1, request_id: 'handoff-1', accepted: true });
  await tick();
  assert.equal(stream.destroyed, false);
  stream.send({ type: 'first_save_watch_handoff', version: 1, request_id: 'handoff-1' });
  await new Promise<void>(resolve => stream.once('close', resolve));
  assert.equal(stream.destroyed, true);
  control.close();
});

test('first-save control closes on unknown fields, oversized frames, and mismatched replies', async t => {
  for (const [name, send] of [
    ['unknown field', (stream: TestDuplex) => stream.send({ type: 'first_save_watch_handoff', version: 1, request_id: 'bad', extra: true })],
    ['oversized frame', (stream: TestDuplex) => {
      const header = Buffer.alloc(4); header.writeUInt32BE(64 * 1024 + 1); stream.push(header);
    }],
    ['mismatched reply', (stream: TestDuplex) => stream.send({
      type: 'first_save_authorize', version: 1, request_id: 'authorize-1', request: {},
    })],
  ] as const) {
    await t.test(name, async () => {
      const stream = new TestDuplex();
      const control = new OwnedFirstSaveControl(stream, message => ({
        type: 'first_save_authorized', version: 1,
        request_id: message.request_id === 'authorize-1' ? 'wrong-id' : message.request_id,
        accepted: true,
      }));
      send(stream);
      await new Promise<void>(resolve => stream.once('close', resolve));
      assert.equal(stream.destroyed, true);
      control.close();
    });
  }
});

test('first-save abort consumes the Main flow without writing an unsupported reply', async () => {
  const stream = new TestDuplex();
  const seen: string[] = [];
  const control = new OwnedFirstSaveControl(stream, message => {
    seen.push(message.type);
    return null;
  });
  stream.send({ type: 'first_save_abort', version: 1, request_id: 'abort-1', reason_code: 'operator_stop' });
  await tick();
  assert.deepEqual(seen, ['first_save_abort']);
  assert.deepEqual(stream.written, []);
  control.close();
});

test('first-save Root revisit carries one exact challenge and returns new file-backed observer tokens', async () => {
  const stream = new TestDuplex();
  const fileVersion = { dev: 1, ino: 2, size: 3, sha256: 'a'.repeat(64), mtime_ns: '1', ctime_ns: '1' };
  const completion: OwnedRevisitCompletion = {
    version: 1, transition_id: 'transition-1', root_task_id: 'root-1', task_revision: 1, root_epoch: 1,
    new_registration: {
      version: 1, registration_id: 'registration-2', pid: 43, start_seconds: 1, start_micros: 1,
      executable_path: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit', bundle_id: 'com.apple.TextEdit',
      document_path: '/private/tmp/cu-mvp-textedit-01.txt', document_sha256: 'a'.repeat(64),
      document_dev: 1, document_ino: 2, directory_dev: 3, directory_ino: 4, issued_unix_ms: 1,
    },
    file_lineage: { directory_dev: 3, directory_ino: 4,
      before_close: fileVersion, after_close: fileVersion, after_reopen: fileVersion },
    new_device_session_epoch: 2, reopen_boundary_ms: 100, clock_domain: 'test-clock',
  };
  const control = new OwnedFirstSaveControl(stream, message => {
    assert.equal(message.type, 'first_save_revisit');
    if (message.type !== 'first_save_revisit') return null;
    assert.deepEqual(message.challenge, { version: 1, transition_id: 'transition-1' });
    return {
      type: 'first_save_revisited', version: 1, request_id: message.request_id,
      completion,
      new_device_token: 'a'.repeat(64), new_source_token: 'b'.repeat(64),
    };
  });
  stream.send({ type: 'first_save_revisit', version: 1, request_id: 'revisit-1',
    challenge: { version: 1, transition_id: 'transition-1' } });
  await tick();
  assert.deepEqual(stream.decodedReplies(), [{
    type: 'first_save_revisited', version: 1, request_id: 'revisit-1',
    completion,
    new_device_token: 'a'.repeat(64), new_source_token: 'b'.repeat(64),
  }]);
  control.close();
});

test('a busy private-control abort closes the channel and cancels its in-flight Main handler', async () => {
  const stream = new TestDuplex();
  const cancellation = new AbortController();
  let handlerCancelled = false;
  const control = new OwnedFirstSaveControl(stream, message => new Promise(resolve => {
    cancellation.signal.addEventListener('abort', () => {
      handlerCancelled = true;
      resolve({ type: 'first_save_watch_ready', version: 1, request_id: message.request_id, accepted: false });
    }, { once: true });
  }), () => cancellation.abort());
  stream.send({ type: 'first_save_watch_handoff', version: 1, request_id: 'handoff-busy' });
  await tick();
  stream.send({ type: 'first_save_abort', version: 1, request_id: 'abort-busy', reason_code: 'operator_stop' });
  await new Promise<void>(resolve => stream.once('close', resolve));
  await tick();
  assert.equal(cancellation.signal.aborted, true);
  assert.equal(handlerCancelled, true);
  assert.equal(stream.destroyed, true);
  control.close();
});

test('first-save handoff requires the exact all-scope cancel Stop receipt with confirmed cleanup', () => {
  const ack = {
    at_ms: 500, cleanup: 'released', disposition: 'cancel', revoked_permits: 1,
    scope: { scope: 'all' }, source: 'supervisor', stop_floor: 3, stop_seq: 3,
  };
  assert.equal(isOwnedFirstSaveHandoffStopAck(ack), true);
  assert.equal(isOwnedFirstSaveHandoffStopAck({ ...ack, cleanup: 'not_needed' }), true);
  for (const invalid of [
    { ...ack, scope: { scope: 'root', root_id: 'root-1' } },
    { ...ack, disposition: 'pause' },
    { ...ack, source: 'operator_button' },
    { ...ack, stop_floor: 2 },
    { ...ack, cleanup: 'held' },
    { ...ack, extra: true },
  ]) assert.equal(isOwnedFirstSaveHandoffStopAck(invalid), false);
});
