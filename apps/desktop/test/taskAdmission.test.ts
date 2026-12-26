import assert from 'node:assert/strict';
import test from 'node:test';
import type { Envelope, UiProjection } from '@computer-use/desktop-api';
import { TaskAdmissionError, TaskAdmissionTracker } from '../src/main/taskAdmission.js';

const ui = (id: string): UiProjection => ({ root: { root_task_id: id } }) as UiProjection;
const reply = (id: string, message: Envelope['message']): Envelope => ({ in_reply_to: id, message }) as Envelope;

test('only the matching envelope from the exact Host can acknowledge admission', async () => {
  const tracker = new TaskAdmissionTracker();
  const host = {};
  const pending = tracker.wait('request-1', host, 'old-root');
  assert.equal(tracker.receive({}, reply('request-1', { type: 'ui_projection', payload: ui('new-root') })), false);
  assert.equal(tracker.receive(host, reply('unrelated', { type: 'ui_projection', payload: ui('new-root') })), false);
  assert.equal(tracker.busy, true);
  assert.equal(tracker.receive(host, reply('request-1', { type: 'ui_projection', payload: ui('new-root') })), true);
  assert.equal((await pending).root!.root_task_id, 'new-root');
  assert.equal(tracker.busy, false);
  assert.equal(tracker.receive(host, reply('request-1', { type: 'ui_projection', payload: ui('new-root') })), false);
});

test('explicit admission rejection differs from invalid or unrelated acknowledgements', async () => {
  const tracker = new TaskAdmissionTracker();
  const host = {};
  const refused = tracker.wait('one', host, null);
  tracker.receive(host, reply('one', { type: 'command_ack', payload: { accepted: false, code: null, reason: 'task_admission_rejected' } }));
  await assert.rejects(refused, error => error instanceof TaskAdmissionError && error.outcome === 'rejected');
  const malformed = tracker.wait('two', host, 'old-root');
  tracker.receive(host, reply('two', { type: 'ui_projection', payload: ui('old-root') }));
  await assert.rejects(malformed, error => error instanceof TaskAdmissionError && error.outcome === 'unconfirmed');
});

test('timeout, transport failure and session retirement are unconfirmed outcomes', async () => {
  const tracker = new TaskAdmissionTracker(5);
  const host = {};
  const pending = tracker.wait('one', host, null);
  const rejected = assert.rejects(pending, error => error instanceof TaskAdmissionError && error.outcome === 'unconfirmed');
  await new Promise(resolve => setTimeout(resolve, 15));
  await rejected;
  assert.equal(tracker.busy, true);
  assert.throws(() => tracker.wait('again', host, null), /Restart the session/);
  const fresh = new TaskAdmissionTracker();
  const second = fresh.wait('two', host, null);
  assert.throws(() => fresh.wait('three', host, null), /Another task/);
  fresh.fail({}, 'unrelated old Host'); assert.equal(fresh.busy, true);
  fresh.fail(host, 'Host closed');
  await assert.rejects(second, /Host closed/);
  assert.equal(fresh.busy, true);
});
