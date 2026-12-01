import test from 'node:test';
import assert from 'node:assert/strict';

import { providerBlock, upsertProvider } from '../src/config-write.mjs';

test('没有 provider 块时追加，且不动原有内容', () => {
  const original = 'model_provider = "custom"\nmodel = "deepseek-flash"\n';
  const next = upsertProvider(original, providerBlock(8799));

  assert.ok(next.startsWith(original.trimEnd()));
  assert.match(next, /\[model_providers\.workbuddy\]/u);
  assert.match(next, /base_url = "http:\/\/localhost:8799\/v1"/u);
});

test('已有 provider 块时整块替换，不产生重复', () => {
  const original = [
    'model = "auto"',
    '',
    '[model_providers.workbuddy]',
    'name = "WorkBuddy"',
    'base_url = "http://localhost:8788/v1"',
    'wire_api = "responses"',
    '',
    '[windows]',
    'sandbox = "elevated"',
    '',
  ].join('\n');

  const next = upsertProvider(original, providerBlock(8799));

  assert.equal(next.match(/\[model_providers\.workbuddy\]/gu).length, 1);
  assert.match(next, /localhost:8799/u);
  assert.match(next, /\[windows\]\nsandbox = "elevated"/u);
});

test('空文件只写 provider 块', () => {
  const next = upsertProvider('', providerBlock(8799));
  assert.equal(next.trim(), providerBlock(8799).trim());
});
