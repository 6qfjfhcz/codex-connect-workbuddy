import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HOME = await mkdtemp(path.join(tmpdir(), 'ccb-pool-'));
process.env.CCB_HOME = HOME;
process.env.LOCALAPPDATA = path.join(HOME, 'no-desktop'); // 隔离桌面端登录态

const { classifyError, parseResetAt, pickOrder, regionOf } = await import('../src/pool.mjs');

function account(uid, extra = {}) {
  return {
    version: 1,
    uid,
    nickname: uid,
    domain: 'www.workbuddy.cn',
    accessToken: 'token',
    refreshToken: 'refresh',
    expiresAt: Date.now() + 30 * 86_400_000,
    lastRefreshAt: Date.now(),
    ...extra,
  };
}

async function seed() {
  await mkdir(path.join(HOME, 'cn'), { recursive: true });
  await writeFile(path.join(HOME, 'cn', 'a.json'), JSON.stringify(account('aaaa1111', { nickname: '大包' })));
  await writeFile(path.join(HOME, 'cn', 'b.json'), JSON.stringify(account('bbbb2222', { nickname: '快过期' })));
  await writeFile(path.join(HOME, 'cn', 'c.json'), JSON.stringify(account('cccc3333', { nickname: '冷却中' })));
  return {
    version: 1,
    cooldowns: { cccc3333: { until: Date.now() + 3600_000, reason: '限流' } },
    credits: {
      aaaa1111: { totalRemain: 900, packageCount: 1, nextExpiry: '2027-06-01 00:00:00', checkedAt: Date.now() },
      bbbb2222: { totalRemain: 100, packageCount: 1, nextExpiry: '2026-12-05 00:00:00', checkedAt: Date.now() },
      cccc3333: { totalRemain: 999, packageCount: 1, nextExpiry: '2026-12-01 00:00:00', checkedAt: Date.now() },
    },
  };
}

test('regionOf 按域名区分区域', () => {
  assert.equal(regionOf('www.workbuddy.cn'), 'cn');
  assert.equal(regionOf('www.codebuddy.cn'), 'cn');
  assert.equal(regionOf('www.workbuddy.ai'), 'global');
  assert.equal(regionOf(''), 'cn');
});

test('parseResetAt 认识中英文恢复时间', () => {
  const ms = parseResetAt('usage will reset at 2026-10-16 11:34:04 UTC+8');
  assert.equal(new Date(ms).toISOString().slice(0, 10), '2026-10-16');
  assert.equal(parseResetAt('没有时间'), undefined);
});

test('classifyError：400 不换号，401 续期，429 冷却', () => {
  assert.equal(classifyError({ status: 400 }).action, 'stop');
  assert.equal(classifyError({ status: 401 }).action, 'refresh');
  assert.equal(classifyError({ status: 429 }).action, 'cooldown');
  assert.equal(classifyError({ status: 500 }).action, 'cooldown');
  assert.equal(classifyError({ status: 429, partial: true }).action, 'stop');
  assert.equal(classifyError({ name: 'AbortError' }).action, 'stop');
});

test('pickOrder：先跳过冷却，再用快过期的，大包垫后', async () => {
  await writeFile(path.join(HOME, 'state.json'), JSON.stringify(await seed()));
  const order = await pickOrder();
  assert.deepEqual(
    order.map((a) => a.uid),
    ['bbbb2222', 'aaaa1111'],
  );
});
