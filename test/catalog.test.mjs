import assert from 'node:assert/strict';
import test from 'node:test';

import { prettyModelName, vendorLabel } from '../src/catalog.mjs';

test('厂家标签覆盖常见模型前缀', () => {
  assert.deepEqual(vendorLabel('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash'), {
    label: 'DeepSeek',
    base: 'V4.1-Flash',
  });
  assert.deepEqual(vendorLabel('hy4-preview-x', 'Hy4 preview'), {
    label: '混元',
    base: 'Hy4 preview',
  });
  assert.deepEqual(vendorLabel('glm-5.4', 'GLM-5.4'), { label: '智谱', base: 'GLM-5.4' });
  assert.deepEqual(vendorLabel('kimi-k3-1', 'Kimi-K3'), { label: '月之暗面', base: 'Kimi-K3' });
  assert.deepEqual(vendorLabel('fast-model', '快速'), { label: 'WorkBuddy', base: '快速' });
  assert.deepEqual(vendorLabel('step-5', 'Step-5'), { label: '阶跃星辰', base: 'Step-5' });
});

test('MiniMax / 可灵 / 小米 去掉重复的厂家前缀', () => {
  assert.deepEqual(vendorLabel('minimax-m2.5', 'MiniMax-M2.5'), { label: 'MiniMax', base: 'M2.5' });
  assert.deepEqual(vendorLabel('kling-video-v3', 'Kling-Video-V3'), { label: '可灵', base: 'Video-V3' });
  assert.deepEqual(vendorLabel('mimo-v2.6-pro', 'Xiaomi MiMo-V2.6-Pro'), {
    label: '小米',
    base: 'MiMo-V2.6-Pro',
  });
});

test('未知厂家不加前缀', () => {
  assert.deepEqual(vendorLabel('space-bunny', 'Space-Bunny'), { label: '', base: 'Space-Bunny' });
});

test('名字大小写统一', () => {
  assert.equal(prettyModelName('r1'), 'R1');
  assert.equal(prettyModelName('v3-0324'), 'V3-0324');
  assert.equal(prettyModelName('3b'), '3B');
  assert.equal(prettyModelName('Hy4 flash'), 'Hy4 Flash');
  assert.equal(prettyModelName('quick-answer'), 'Quick-Answer');
});
