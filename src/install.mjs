#!/usr/bin/env node
/**
 * 一次性安装器。
 *
 *   node src/install.mjs            只检查 + 打印将要改什么（默认不变更）
 *   node src/install.mjs --apply    真写：provider 块、profile、模型目录、导入账号
 *
 * 只碰 ~/.codex/config.toml 与它旁边的新文件；每次改 config.toml 前都备份。
 */

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findWorkBuddyExe, loadCredentials } from './creds.mjs';
import { buildCatalog, catalogPath, patchConfigCatalogPath, writeCatalog } from './catalog.mjs';
import { importFromDesktop, listPool } from './pool.mjs';
import { providerBlock, mcpServerBlock, upsertMcpServer, upsertProvider } from './config-write.mjs';

const APPLY = process.argv.includes('--apply');
const PORT = Number(process.env.PORT ?? 8799);
const CODEX_HOME = process.env.CODEX_HOME ?? path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.codex');
const CONFIG = path.join(CODEX_HOME, 'config.toml');
const PROFILE = path.join(CODEX_HOME, 'workbuddy.config.toml');
const BASE_URL = `http://localhost:${PORT}/v1`;
const MCP_SCRIPT = fileURLToPath(new URL('./mcp.mjs', import.meta.url));

function ok(label, detail = '') {
  console.log(`  ✓ ${label}${detail ? `  ${detail}` : ''}`);
}

function warn(label, detail = '') {
  console.log(`  ! ${label}${detail ? `  ${detail}` : ''}`);
}

async function main() {
  console.log(`codex-connect-workbuddy 安装器（${APPLY ? '写入模式' : '演练模式'}）\n`);

  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) ok('Node.js', process.version);
  else warn('Node.js 版本偏低', `${process.version}，建议 20+`);

  try {
    ok('WorkBuddy 可执行文件', findWorkBuddyExe());
  } catch (error) {
    warn('找不到 WorkBuddy', error.message);
  }

  try {
    const credential = await loadCredentials();
    const expires = credential.expiresAt ? new Date(credential.expiresAt).toISOString().slice(0, 10) : '未知';
    ok('桌面端登录态', `${credential.nickname ?? credential.uid} · 到 ${expires}`);
  } catch (error) {
    warn('读不到桌面端登录态', error.message);
  }

  console.log(`\nCodex 配置：${CONFIG}`);
  let original = '';
  try {
    original = await readFile(CONFIG, 'utf8');
  } catch {
    warn('config.toml 不存在', '将新建');
  }

  const hasProvider = /^\[model_providers\.workbuddy\]/mu.test(original);
  const nextToml = upsertMcpServer(
    upsertProvider(original),
    mcpServerBlock({ command: process.execPath, script: MCP_SCRIPT, bridge: `http://localhost:${PORT}` }),
  );
  console.log(`  provider 块：${hasProvider ? '已存在，按当前端口重写' : '将追加'}`);
  console.log(`  base_url：${BASE_URL}`);
  console.log(`  MCP 服务器：${MCP_SCRIPT}`);
  console.log(`  MCP 启动器：${process.execPath}`);

  const profileText = ['model = "auto"', 'model_provider = "workbuddy"', ''].join('\n');
  console.log(`  profile 文件：${PROFILE}${existsSync(PROFILE) ? '（已存在，保留）' : '（将新建）'}`);

  console.log(`  模型目录：${catalogPath()}`);

  if (!APPLY) {
    console.log('\n以上为演练。确认无误后加 --apply 执行。');
    console.log('\n将要写入的 provider 块：\n');
    console.log(providerBlock());
    return;
  }

  const backup = `${CONFIG}.bak-${new Date().toISOString().replace(/[-:T]/gu, '').slice(0, 14)}`;
  if (original !== '') await writeFile(backup, original, 'utf8');
  await writeFile(CONFIG, nextToml, 'utf8');
  ok('已写 config.toml', original !== '' ? `备份 ${backup}` : '新建');

  if (!existsSync(PROFILE)) {
    await writeFile(PROFILE, profileText, 'utf8');
    ok('已写 profile', PROFILE);
  } else {
    ok('profile 已存在，未改', PROFILE);
  }

  try {
    const { catalog, models, carriedCount, upstreamCount } = await buildCatalog();
    await writeCatalog(catalog);
    await patchConfigCatalogPath();
    ok('模型目录已生成', `上游 ${upstreamCount} 个，条目 ${models.length} 个，沿用其它 ${carriedCount} 个`);
  } catch (error) {
    warn('模型目录生成失败', error.message);
  }

  try {
    const record = await importFromDesktop();
    ok('已导入桌面端账号', record.nickname ?? record.uid);
  } catch (error) {
    warn('导入账号失败', error.message);
  }

  const pool = await listPool();
  ok('账号池', `${pool.length} 个 · ${pool.map((a) => a.nickname ?? a.uid.slice(0, 8)).join(', ')}`);

  console.log('\n下一步：');
  console.log('  1. node src/server.mjs           # 前台起桥，看到 listening 即成功');
  console.log('  2. codex --profile workbuddy     # 另开终端，用 WorkBuddy 模型');
}

main().catch((error) => {
  console.error(`安装失败：${error.message}`);
  process.exitCode = 1;
});
