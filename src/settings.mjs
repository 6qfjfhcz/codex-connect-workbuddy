#!/usr/bin/env node
/**
 * ccb settings —— 打开本地桥的账号管理页（http://localhost:8799/settings）。
 * 桥没起时会先用当前 node 拉起 server.mjs，再打开浏览器。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || '8799';
const URL = `http://localhost:${PORT}/settings`;
const HEALTH = `http://localhost:${PORT}/health`;
const noOpen = process.argv.includes('--no-open');

function logFile(name) {
  const dir = path.join(process.env.LOCALAPPDATA || process.env.HOME || HERE, 'ccb');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

async function isUp() {
  try {
    const res = await fetch(HEALTH, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureBridge() {
  if (await isUp()) return true;
  console.log('本地桥未运行，正在启动…');
  const out = fs.openSync(logFile('bridge.log'), 'a');
  const err = fs.openSync(logFile('bridge.err'), 'a');
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    detached: true,
    stdio: ['ignore', out, err],
    env: { ...process.env, PORT },
    windowsHide: true,
  });
  child.unref();
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (await isUp()) return true;
  }
  return false;
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    const edge = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ].find((p) => fs.existsSync(p));
    if (edge) {
      spawn(edge, [`--app=${url}`], { detached: true, stdio: 'ignore' }).unref();
      return;
    }
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
}

const ready = await ensureBridge();
if (!ready) {
  console.error(`本地桥启动失败，请手动运行：node "${path.join(HERE, 'server.mjs')}"`);
  process.exit(1);
}
console.log(`账号管理页：${URL}`);
if (!noOpen) openBrowser(URL);
