import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { HeadlessBrowserError } from '../src/main/headless/cdpPipe.js';
import { launchOwnedBrowser } from '../src/main/headless/ownedBrowser.js';

function isInvalidInput(error: unknown): boolean {
  return error instanceof HeadlessBrowserError && error.code === 'invalid_input';
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

test('launchOwnedBrowser rejects symlink and extra paths before invoking the executable', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cu-headless-path-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const profileParent = join(root, 'profiles');
  const fixture = join(root, 'fixture.html');
  const chrome = join(root, 'fake-chrome');
  const marker = join(root, 'chrome-was-started');
  mkdirSync(profileParent);
  writeFileSync(fixture, '<!doctype html><title>fixture</title>');
  writeFileSync(chrome, `#!/bin/sh\nprintf launched > ${shellQuote(marker)}\nexit 0\n`);
  chmodSync(chrome, 0o700);

  const fixtureLink = join(root, 'fixture-link.html');
  const chromeLink = join(root, 'chrome-link');
  const profileLink = join(root, 'profiles-link');
  symlinkSync(fixture, fixtureLink);
  symlinkSync(chrome, chromeLink);
  symlinkSync(profileParent, profileLink);

  const base = { chromeExecutable: chrome, fixturePath: fixture, profileParent };
  const cases = [
    { name: 'fixture symlink', options: { ...base, fixturePath: fixtureLink } },
    { name: 'executable symlink', options: { ...base, chromeExecutable: chromeLink } },
    { name: 'profile parent symlink', options: { ...base, profileParent: profileLink } },
    { name: 'extra user profile field', options: { ...base, userDataDir: root } },
  ];

  for (const item of cases) {
    await assert.rejects(launchOwnedBrowser(item.options), isInvalidInput, item.name);
    assert.equal(existsSync(marker), false, `${item.name} must be rejected before Chrome starts`);
    assert.deepEqual(readdirSync(profileParent), [], `${item.name} must not leave an owned profile behind`);
  }
});

test('real owned Chrome writes and freshly observes the fixed fixture text input', {
  skip: !process.env.CU_HEADLESS_CHROME_PATH
    ? 'set CU_HEADLESS_CHROME_PATH to opt into the real owned-Chrome process check'
    : false,
}, async (t) => {
  const chromeExecutable = process.env.CU_HEADLESS_CHROME_PATH!;
  const fixturePath = fileURLToPath(new URL('../../../fixtures/headless/readonly-page.html', import.meta.url));
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'cu-headless-text-process-test-'));
  const profileParent = join(root, 'profiles');
  mkdirSync(profileParent);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const session = await launchOwnedBrowser({ chromeExecutable, fixturePath, profileParent });
  try {
    const before = await session.observe();
    const axTarget = before.rawAX.nodes.filter((node) => !node.ignored
      && node.role?.value === 'textbox' && node.name?.value === 'Text entry');
    assert.equal(axTarget.length, 1, 'the static fixture exposes one exact Text entry textbox');
    const backendDOMNodeId = axTarget[0]!.backendDOMNodeId;
    assert.ok(Number.isSafeInteger(backendDOMNodeId));
    const inputState = before.textInputStates?.find((state) => state.backendDOMNodeId === backendDOMNodeId);
    const captureDiagnostic = JSON.stringify({
      document: { url: before.document.url, frameId: before.document.frameId, loaderId: before.document.loaderId },
      textboxes: before.rawAX.nodes.filter((node) => node.role?.value === 'textbox').slice(0, 8).map((node) => ({
        ignored: node.ignored,
        role: node.role?.value,
        name: node.name?.value,
        backendDOMNodeId: node.backendDOMNodeId,
        frameId: node.frameId,
        valueType: node.value?.type,
        valueKind: typeof node.value?.value,
        valueBytes: typeof node.value?.value === 'string' ? Buffer.byteLength(node.value.value, 'utf8') : null,
      })),
      textInputStates: (before.textInputStates ?? []).slice(0, 8).map((state) => ({
        backendDOMNodeId: state.backendDOMNodeId,
        kind: state.kind,
        nativeTextInput: state.nativeTextInput,
        connected: state.connected,
        topDocument: state.topDocument,
        disabled: state.disabled,
        readOnly: state.readOnly,
        blockedByAriaOrInert: state.blockedByAriaOrInert,
        valueBytes: state.value === null ? null : Buffer.byteLength(state.value, 'utf8'),
      })),
    });
    assert.ok(inputState, `the native text evidence was omitted; bounded local-fixture capture: ${captureDiagnostic}`);
    assert.deepEqual(inputState && {
      kind: inputState.kind,
      value: inputState.value,
      disabled: inputState.disabled,
      readOnly: inputState.readOnly,
      nativeTextInput: inputState.nativeTextInput,
      blockedByAriaOrInert: inputState.blockedByAriaOrInert,
    }, {
      kind: 'input_text',
      value: '',
      disabled: false,
      readOnly: false,
      nativeTextInput: true,
      blockedByAriaOrInert: false,
    }, `unexpected native text evidence; bounded local-fixture capture: ${captureDiagnostic}`);

    const desiredValue = 'owned browser text write 4827';
    const result = await session.setText({
      expectedDocument: before.document,
      backendDOMNodeId: backendDOMNodeId!,
      expectedValue: '',
      desiredValue,
      expectedSourceSequence: before.provenance.sequence,
      inputDeadlineMonotonicMs: performance.now() + 5_000,
      isSourceActive: () => true,
    });
    assert.equal(result.outcome, 'completed');
    assert.ok(result.inputEndMonotonicMs >= result.submittedMonotonicMs);

    const after = await session.observe();
    const updatedNode = after.rawAX.nodes.find((node) => node.backendDOMNodeId === backendDOMNodeId);
    assert.equal(updatedNode?.role?.value, 'textbox');
    assert.equal(updatedNode?.name?.value, 'Text entry');
    assert.equal(updatedNode?.value?.value, desiredValue, 'fresh AX readback observes the actual DOM text');
    assert.equal(after.textInputStates?.find((state) => state.backendDOMNodeId === backendDOMNodeId)?.value, desiredValue);
  } finally {
    let closeError: unknown;
    try { await session.close(); } catch (error) { closeError = error; }
    assert.deepEqual(readdirSync(profileParent), [], 'closing removes the owned Chrome profile');
    if (closeError !== undefined) throw closeError;
  }
});
