#!/usr/bin/env node
/**
 * 自检：把所有「装了但跑不起来」的原因一次列清楚。
 *
 *   node src/doctor.mjs            本地检查（不联网查余额）
 *   node src/doctor.mjs --online   额外查一次余额
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { findWorkBuddyExe, loadCredentials } from './creds.mjs';
import { catalogPath } from './catalog.mjs';
import { listPool, POOL_HOME } from './pool.mjs';
import { fetchCredits } from './credits.mjs';

const ONLINE = process.argv.includes('--online');
const PORT = Number(process.env.PORT ?? 8799);
const CODEX_HOME = process.env.CODEX_HOME ?? path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.codex');

const results = [];

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((detail) => results.push({ name, ok: true, detail: detail ?? '' }))
    .catch((error) => results.push({ name, ok: false, detail: String(error?.message ?? error) }));
}

await check('Node.js 20+', () => {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) throw new Error(`当前 ${process.version}`);
  return process.version;
});

await check('WorkBuddy 已安装', () => findWorkBuddyExe());

await check('桌面端登录态', async () => {
  const credential = await loadCredentials();
  const expires = credential.expiresAt ? new Date(credential.expiresAt).toISOString().slice(0, 10) : '未知';
  return `${credential.nickname ?? credential.uid} · 到期 ${expires}`;
});

await check('账号池', async () => {
  const pool = await listPool();
  if (pool.length === 0) throw new Error(`空池（${POOL_HOME}），运行 node src/accounts.mjs import`);
  return `${pool.length} 个 · ${POOL_HOME}`;
});

await check('config.toml provider', async () => {
  const toml = await readFile(path.join(CODEX_HOME, 'config.toml'), 'utf8');
  if (!/^\[model_providers\.workbuddy\]/mu.test(toml)) throw new Error('没有 [model_providers.workbuddy] 块，运行 node src/install.mjs --apply');
  const match = toml.match(/^\[model_providers\.workbuddy\][^\n]*\n(?:[^\[\n][^\n]*\n|\n)*/mu);
  const baseUrl = match?.[0].match(/base_url\s*=\s*"([^"]+)"/u)?.[1];
  if (!baseUrl) throw new Error('provider 块里没有 base_url');
  if (baseUrl.includes('127.0.0.1')) throw new Error(`base_url 用了 127.0.0.1（会被系统代理接管），改成 localhost：${baseUrl}`);
  return baseUrl;
});

await check('模型目录', async () => {
  const file = catalogPath();
  if (!existsSync(file)) throw new Error(`没有 ${file}，运行 node src/catalog.mjs --apply`);
  const parsed = JSON.parse(await readFile(file, 'utf8'));
  const models = parsed?.models ?? [];
  if (models.length === 0) throw new Error('目录里没有模型');
  const toml = await readFile(path.join(CODEX_HOME, 'config.toml'), 'utf8');
  const referenced = toml.match(/^\s*model_catalog_json\s*=\s*'([^']+)'/mu)?.[1];
  if (referenced && path.resolve(referenced) !== path.resolve(file)) {
    throw new Error(`config.toml 指向的是 ${referenced}，不是当前目录；重跑 node src/catalog.mjs --apply`);
  }
  return `${models.length} 条 · ${file}`;
});

await check('Codex profile', async () => {
  const file = path.join(CODEX_HOME, 'workbuddy.config.toml');
  if (!existsSync(file)) throw new Error(`没有 ${file}，运行 node src/install.mjs --apply`);
  const text = await readFile(file, 'utf8');
  if (!/model_provider\s*=\s*"workbuddy"/u.test(text)) throw new Error('profile 里没把 model_provider 指到 workbuddy');
  return file;
});

await check('桥在跑', async () => {
  const response = await fetch(`http://localhost:${PORT}/health`, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (body.status !== 'ok') throw new Error(`status=${body.status}（${body.error ?? '未知'}）`);
  return `端口 ${PORT} · 池 ${body.pool?.count ?? 0} 个`;
});

await check('插件已安装', async () => {
  const dir = path.join(CODEX_HOME, 'plugins', 'cache', 'codex-connect-workbuddy');
  if (!existsSync(dir)) throw new Error('未安装；codex plugin add codex-connect-workbuddy@codex-connect-workbuddy');
  return dir;
});

if (ONLINE) {
  await check('积分查询', async () => {
    const pool = await listPool();
    const result = await fetchCredits(pool[0]);
    return `剩余 ${result.totalRemain} · ${result.packageCount} 个套餐`;
  });
}

let failed = 0;
for (const item of results) {
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail ? `  ${item.detail}` : ''}`);
  if (!item.ok) failed += 1;
}

console.log(`\n${failed === 0 ? '全部通过。' : `${failed} 项需要处理。`}`);
process.exitCode = failed === 0 ? 0 : 1;
