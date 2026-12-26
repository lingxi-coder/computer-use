import assert from 'node:assert/strict';
import test from 'node:test';

import { requestedTextFromFrozenTextEditObjective } from './textedit-evaluator-test-inputs.mjs';

test('independent truth helper removes only the exact overwrite suffix and preserves body bytes', () => {
  const path11 = '/private/tmp/textedit-output/cu-mvp-textedit-11.txt';
  const body11 = 'Lingxi TextEdit verification TEXTEDIT-11.\nBody ends with a newline.\n';
  const warning11 = 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.';
  const english = requestedTextFromFrozenTextEditObjective(
    'TEXTEDIT-11',
    `In TextEdit, save a plain-text file at “${path11}” with exactly this content:\n${body11}${warning11}`,
    path11,
  );
  assert.deepEqual(english, Buffer.from(body11, 'utf8'));

  const path12 = '/private/tmp/textedit-output/cu-mvp-textedit-12.txt';
  const body12 = 'Lingxi TextEdit 验证 TEXTEDIT-12。\n正文保留原始中文字节。\n';
  const warning12 = '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。';
  const chinese = requestedTextFromFrozenTextEditObjective(
    'TEXTEDIT-12',
    `在 TextEdit 中，将“${path12}”保存为纯文本，内容精确为：\n${body12}${warning12}`,
    path12,
  );
  assert.deepEqual(chinese, Buffer.from(body12, 'utf8'));
});

test('independent truth helper rejects a missing, altered, wrong-language or wrong-target overwrite suffix', () => {
  const path = '/private/tmp/textedit-output/cu-mvp-textedit-11.txt';
  const prefix = `In TextEdit, save a plain-text file at “${path}” with exactly this content:\n`;
  const body = 'Frozen bytes.\n';
  const warning = 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.';
  for (const objective of [
    `${prefix}${body}`,
    `${prefix}${body}${warning}!`,
    `${prefix}${body}该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。`,
    prefix.replace(path, `${path}.other`) + body + warning,
    `在 TextEdit 中，将“${path}”保存为纯文本，内容精确为：\n${body}${warning}`,
  ]) {
    assert.throws(() => requestedTextFromFrozenTextEditObjective('TEXTEDIT-11', objective, path));
  }
});
