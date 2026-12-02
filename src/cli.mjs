#!/usr/bin/env node
/**
 * 统一入口：ccb <命令> [参数]
 * 各子命令仍是独立脚本，这里只做分发，保证 `node src/xxx.mjs` 和 `ccb xxx` 行为一致。
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const COMMANDS = {
  start: 'server.mjs',
  serve: 'server.mjs',
  install: 'install.mjs',
  doctor: 'doctor.mjs',
  catalog: 'catalog.mjs',
  models: 'catalog.mjs',
  accounts: 'accounts.mjs',
  credits: 'credits.mjs',
  checkin: 'checkin.mjs',
  settings: 'settings.mjs',
  mcp: 'mcp.mjs',
};

const [command, ...rest] = process.argv.slice(2);

if (!command || command === 'help' || command === '--help' || command === '-h') {
  console.log(`用法：ccb <命令> [参数]

  start              起本地桥（默认 8799）
  install [--apply]  写 Codex 的 provider / profile / 模型目录
  doctor [--online]  自检
  catalog [--apply]  生成模型目录
  accounts [...]     账号池：list / import / refresh / remove / credits
  credits            查余额
  checkin [--yes]    查签到；--yes 才真的领
  settings           打开账号管理页（http://localhost:8799/settings）
  mcp                以 MCP stdio 方式运行（给 Codex 插件用）

环境变量：PORT、CCB_HOME、CODEX_HOME、WORKBUDDY_EXE、WORKBUDDY_CLIENT_VERSION`);
  process.exit(0);
}

const script = COMMANDS[command];
if (!script) {
  console.error(`没有这个命令：${command}`);
  process.exitCode = 1;
} else {
  const child = spawn(process.execPath, [path.join(HERE, script), ...rest], { stdio: 'inherit' });
  child.on('exit', (code) => {
    process.exitCode = code ?? 0;
  });
}
