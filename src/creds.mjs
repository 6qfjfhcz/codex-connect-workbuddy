/**
 * 凭据读取。
 *
 * WorkBuddy 桌面端把登录态写在
 *   %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info
 * 新版把 accessToken / refreshToken / nickname 换成了
 *   { "$wbEncrypted": 1, "envelope": "<base64>" }
 * 这种信封，AES-256-GCM 加密。字段密钥不在用户手里，是 App 构建期内置的，
 * 所以只能向写下这个文件的二进制本身要：用 ELECTRON_RUN_AS_NODE=1 起它一次，
 * 调 process._linkedBinding('electron_browser_workbuddy_storage').loggerGet()，
 * 拿回 32 字节的 at-rest secret，再 SHA-256 得到实际密钥。
 *
 * 本文件的策略：只读，绝不写桌面端的 auth 文件。
 */

import { createDecipheriv, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const HELPER = String.raw`process.stdout.write(String(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet()))`;

const AUTH_FILE = path.join(
  process.env.LOCALAPPDATA ?? '',
  'CodeBuddyExtension',
  'Data',
  'Public',
  'auth',
  'workbuddy-desktop.info',
);

const EXE_CANDIDATES = [
  process.env.WORKBUDDY_EXE,
  'D:\\WorkBuddy\\WorkBuddy.exe',
  'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe',
  'C:\\Program Files (x86)\\WorkBuddy\\WorkBuddy.exe',
].filter(Boolean);

/** 长度前缀：4 字节大端长度 + utf8 内容。 */
function lp(text) {
  const bytes = Buffer.from(text, 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

/** AAD 必须和加密端逐字节一致，否则 GCM 校验必然失败。 */
function buildAad(keyId, suite) {
  const suiteBytes = Buffer.allocUnsafe(4);
  suiteBytes.writeUInt32BE(suite);
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'),
    Buffer.from([1]),
    lp('WBEV1'),
    lp('sym-v1'),
    suiteBytes,
    lp(keyId),
    Buffer.from([2]),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
}

function b64(value, expected) {
  if (typeof value !== 'string') return undefined;
  const buf = Buffer.from(value, 'base64');
  if (buf.length === 0) return undefined;
  if (expected !== undefined && buf.length !== expected) return undefined;
  return buf;
}

/** 解一个信封字段；解不开返回 undefined，让上层报“读不到 token”。 */
export function openField(protectorKey, wrapped) {
  if (!wrapped || typeof wrapped !== 'object') return undefined;
  if (wrapped.$wbEncrypted !== 1 || typeof wrapped.envelope !== 'string') return undefined;

  let inner;
  try {
    inner = JSON.parse(Buffer.from(wrapped.envelope, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!inner || typeof inner !== 'object') return undefined;
  if (inner.suite !== 1 || !/^[0-9a-f]{16}$/u.test(inner.keyId ?? '')) return undefined;

  const nonce = b64(inner.nonce, 12);
  const authTag = b64(inner.authTag, 16);
  const ciphertext = b64(inner.ciphertext);
  if (!nonce || !authTag || !ciphertext) return undefined;

  try {
    const decipher = createDecipheriv('aes-256-gcm', protectorKey, nonce, { authTagLength: 16 });
    decipher.setAAD(buildAad(inner.keyId, inner.suite));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/** 找一个可运行的 WorkBuddy 可执行文件。 */
export function findWorkBuddyExe() {
  for (const candidate of EXE_CANDIDATES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error(
    '找不到 WorkBuddy 可执行文件。请安装桌面端，或用环境变量 WORKBUDDY_EXE 指向它（例如 D:\\WorkBuddy\\WorkBuddy.exe）。',
  );
}

let cachedSecret;

/** 起一次 App 自己要 at-rest secret；结果只在内存里缓存。 */
export function fetchAtRestSecret() {
  if (cachedSecret) return Promise.resolve(cachedSecret);

  const exe = findWorkBuddyExe();
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      ['-e', HELPER],
      { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
      (error, stdout) => {
        if (error) {
          reject(new Error(`向 WorkBuddy 取密钥失败：${error.killed ? '超时' : `退出码 ${error.code}`}`));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(String(stdout).trim());
        } catch {
          reject(new Error('WorkBuddy 返回的密钥载荷不是 JSON'));
          return;
        }
        if (parsed?.version !== 1 || typeof parsed?.atRestSecretKey !== 'string') {
          reject(new Error('WorkBuddy 密钥载荷结构不符'));
          return;
        }
        const raw = Buffer.from(parsed.atRestSecretKey, 'base64');
        if (raw.length !== 32) {
          reject(new Error('WorkBuddy at-rest 密钥不是 32 字节'));
          return;
        }
        cachedSecret = parsed.atRestSecretKey;
        resolve(cachedSecret);
      },
    );
  });
}

/**
 * 读并解出登录态。
 * 返回 { accessToken, refreshToken, uid, domain, expiresAt, encrypted }。
 */
export async function loadCredentials(authFile = AUTH_FILE) {
  const text = await readFile(authFile, 'utf8');
  const doc = JSON.parse(text);
  const auth = doc.auth && typeof doc.auth === 'object' ? doc.auth : doc;
  const account = doc.account && typeof doc.account === 'object' ? doc.account : {};

  let accessToken = auth.accessToken;
  let refreshToken = auth.refreshToken;
  const encrypted =
    (accessToken && typeof accessToken === 'object' && accessToken.$wbEncrypted === 1) ||
    (refreshToken && typeof refreshToken === 'object' && refreshToken.$wbEncrypted === 1);

  if (encrypted) {
    const secret = await fetchAtRestSecret();
    const protectorKey = createHash('sha256').update(secret, 'utf8').digest();
    accessToken = openField(protectorKey, accessToken);
    refreshToken = openField(protectorKey, refreshToken);

    // 昵称同样是加密字段，顺手解出来给账号池当显示名；解不开不影响主流程。
    if (account.nickname && typeof account.nickname === 'object' && account.nickname.$wbEncrypted === 1) {
      const value = openField(protectorKey, account.nickname);
      account.nickname = typeof value === 'string' && value !== '' ? value : undefined;
    }
  }

  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new Error('auth 文件里没有可用的 accessToken（可能是未登录，或信封解密失败）');
  }

  return {
    accessToken,
    refreshToken: typeof refreshToken === 'string' ? refreshToken : undefined,
    uid: account.uid ?? auth.uid,
    nickname: typeof account.nickname === 'string' ? account.nickname : undefined,
    uin: account.uin,
    domain: account.domain ?? auth.domain ?? 'www.workbuddy.cn',
    expiresAt: auth.expiresAt ?? account.expiresAt,
    refreshExpiresAt: auth.refreshExpiresAt ?? account.refreshExpiresAt,
    lastRefreshAt: auth.lastRefreshTime ?? account.lastRefreshTime,
    encrypted,
  };
}

export { AUTH_FILE };
