/**
 * 账号池：多账号存储、令牌续期、按余额挑号、失败换号。
 *
 * 账号来源有两条：
 *   1. 桌面端登录态（只读，绝不写回 App 的文件）；
 *   2. 本桥自己的副本，落在 ~/.codex/ccb-accounts/<region>/<uid>.json。
 * 同一个 uid 在两边都有时，谁的 lastRefreshAt 更新用谁——这样用户在桌面端
 * 重新登录后，桥会自动用上新令牌，不需要手动同步。
 *
 * 令牌续期走 POST /v2/auth/token/refresh，头里带 X-Refresh-Token。
 * 续期结果只写自己的副本，不碰桌面端文件。
 */

import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { loadCredentials } from './creds.mjs';
import { CLIENT_VERSION } from './upstream.mjs';
import { fetchCredits } from './credits.mjs';

const HOME = process.env.CCB_HOME ?? path.join(homedir(), '.codex', 'ccb-accounts');
const STATE_FILE = path.join(HOME, 'state.json');

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const CREDITS_TTL_MS = 10 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 60 * 1000;

export function regionOf(domain) {
  const lowered = String(domain ?? '').toLowerCase();
  return lowered.includes('workbuddy.ai') || lowered.includes('codebuddy.ai') ? 'global' : 'cn';
}

export function accountsDir() {
  return HOME;
}

async function ensureDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** 原子写：先写同目录临时文件再 rename，权限 0600。 */
export async function writeJsonAtomic(file, value) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

async function removeFile(file) {
  try {
    await unlink(file);
  } catch {
    /* 已经不在就算了 */
  }
}

/** 单账号文件路径。uid 只允许安全字符，避免拼出目录穿越。 */
function accountFile(record) {
  const safeUid = String(record.uid).replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(HOME, regionOf(record.domain), `${safeUid}.json`);
}

/** 把各种来源的凭据归一成同一种记录。 */
export function toRecord(credential, { source = 'vault' } = {}) {
  const now = Date.now();
  return {
    version: 1,
    uid: String(credential.uid ?? ''),
    nickname: credential.nickname ?? undefined,
    uin: credential.uin ?? undefined,
    domain: credential.domain ?? 'www.workbuddy.cn',
    accessToken: credential.accessToken,
    refreshToken: credential.refreshToken ?? undefined,
    expiresAt: Number(credential.expiresAt ?? 0) || undefined,
    refreshExpiresAt: Number(credential.refreshExpiresAt ?? 0) || undefined,
    lastRefreshAt: Number(credential.lastRefreshAt ?? 0) || now,
    source,
    addedAt: now,
    lastUsedAt: undefined,
  };
}

export async function listVaultAccounts() {
  const out = [];
  let regions = [];
  try {
    regions = await readdir(HOME, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of regions) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(HOME, entry.name);
    let files = [];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
        if (parsed && typeof parsed.accessToken === 'string' && parsed.uid) out.push(parsed);
      } catch {
        /* 坏文件跳过，不能让一个损坏的副本拖垮整个池 */
      }
    }
  }
  return out;
}

export async function saveAccount(record) {
  const next = { ...record, version: 1 };
  await writeJsonAtomic(accountFile(next), next);
  return next;
}

export async function removeAccount(uid) {
  const all = await listVaultAccounts();
  const hit = all.find((a) => a.uid === uid);
  if (!hit) return false;
  await removeFile(accountFile(hit));
  return true;
}

/** 把桌面端当前登录的账号收进池子。 */
export async function importFromDesktop() {
  const credential = await loadCredentials();
  const record = toRecord(credential, { source: 'vault' });
  record.importedFrom = 'desktop';
  return saveAccount(record);
}

async function readState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch {
    return { version: 1, cooldowns: {}, credits: {} };
  }
}

async function writeState(state) {
  await writeJsonAtomic(STATE_FILE, state);
}

/**
 * 合并桌面端与副本，同一个 uid 取 lastRefreshAt 更新的一份。
 * 桌面端读不到不算错误——用户可能根本没装桌面端，纯副本也能跑。
 */
export async function listPool() {
  const byUid = new Map();
  const vault = await listVaultAccounts();
  for (const record of vault) byUid.set(record.uid, { ...record, source: 'vault' });

  try {
    const desktop = toRecord(await loadCredentials(), { source: 'desktop' });
    const existing = byUid.get(desktop.uid);
    const desktopNewer = !existing || (desktop.lastRefreshAt ?? 0) >= (existing.lastRefreshAt ?? 0);
    if (desktopNewer) byUid.set(desktop.uid, { ...desktop, source: 'desktop' });
  } catch {
    /* 桌面端未登录：只跑副本 */
  }

  const state = await readState();
  return [...byUid.values()].map((record) => ({
    ...record,
    cooldownUntil: state.cooldowns?.[record.uid]?.until ?? 0,
    cooldownReason: state.cooldowns?.[record.uid]?.reason ?? undefined,
    credits: state.credits?.[record.uid] ?? undefined,
  }));
}

export async function markCooldown(uid, ms = DEFAULT_COOLDOWN_MS, reason) {
  const state = await readState();
  state.cooldowns ??= {};
  state.cooldowns[uid] = { until: Date.now() + ms, reason };
  await writeState(state);
}

export async function clearCooldown(uid) {
  const state = await readState();
  if (state.cooldowns?.[uid]) {
    delete state.cooldowns[uid];
    await writeState(state);
  }
}

function refreshHosts(region) {
  return region === 'global'
    ? ['https://www.workbuddy.ai']
    : ['https://copilot.tencent.com', 'https://www.workbuddy.cn'];
}

/**
 * 续期一次。成功返回新记录并写盘；失败抛错，由调用方决定是冷却还是报错。
 */
export async function refreshRecord(record) {
  if (!record.refreshToken) {
    throw new Error('这个账号没有 refreshToken，需要重新登录后导入');
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': `WorkBuddy/${CLIENT_VERSION} WorkBuddy/${CLIENT_VERSION} CLI/${CLIENT_VERSION}`,
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': 'SaaS',
    'X-No-Enterprise-Id': '1',
    'X-Refresh-Token': record.refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
  };
  if (record.uid) headers['X-User-Id'] = record.uid;
  if (record.domain) headers['X-Domain'] = record.domain;

  let lastError;
  for (const host of refreshHosts(regionOf(record.domain))) {
    let response;
    try {
      response = await fetch(`${host}/v2/auth/token/refresh`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      lastError = error;
      continue;
    }

    if (response.status === 404) {
      lastError = new Error(`续期接口在 ${host} 上不存在`);
      continue;
    }

    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }

    if (!response.ok) {
      const message = body?.msg ?? body?.message ?? text.slice(0, 200);
      throw new Error(`续期被拒绝（HTTP ${response.status}${body?.code ? ` / ${body.code}` : ''}）：${message}`);
    }

    const auth = body?.data?.data ?? body?.data;
    if (!auth?.accessToken) {
      throw new Error(`续期响应里没有 accessToken：${text.slice(0, 200)}`);
    }

    const now = Date.now();
    const next = {
      ...record,
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken ?? record.refreshToken,
      expiresAt: Number(auth.expiresAt) || (auth.expiresIn ? now + auth.expiresIn * 1000 : record.expiresAt),
      refreshExpiresAt:
        Number(auth.refreshExpiresAt) || (auth.refreshExpiresIn ? now + auth.refreshExpiresIn * 1000 : record.refreshExpiresAt),
      lastRefreshAt: now,
      source: 'vault',
    };
    // 续期结果永远写自己的副本：桌面端的 auth 文件是 App 的私有状态，不碰。
    // 合并时按 lastRefreshAt 取新，所以副本不会盖住用户在桌面端的新登录。
    await saveAccount(next);
    return next;
  }

  throw new Error(`续期请求失败：${lastError?.message ?? '所有区域端点都不可达'}`);
}

function isExpired(record, marginMs = REFRESH_MARGIN_MS) {
  if (!record.expiresAt) return false;
  return record.expiresAt - Date.now() < marginMs;
}

/** 需要时先续期；不需要就原样返回。 */
export async function ensureFresh(record, { marginMs = REFRESH_MARGIN_MS } = {}) {
  if (!isExpired(record, marginMs)) return record;
  return refreshRecord(record);
}

/**
 * 给一个账号补余额快照（带 10 分钟缓存）。
 * 余额只用于排序和展示，拿不到就当未知，绝不让它把请求打挂。
 */
async function hydrateCredits(record, { force = false } = {}) {
  const cached = record.credits;
  if (!force && cached && Date.now() - cached.checkedAt < CREDITS_TTL_MS) return record;

  try {
    const fresh = await ensureFresh(record);
    const credits = await fetchCredits(fresh);
    const state = await readState();
    state.credits ??= {};
    state.credits[record.uid] = {
      totalRemain: credits.totalRemain,
      packageCount: credits.packageCount,
      nextExpiry: credits.packages
        .map((p) => p.cycleEnd)
        .filter(Boolean)
        .sort()[0],
      checkedAt: Date.now(),
    };
    await writeState(state);
    return { ...record, credits: state.credits[record.uid] };
  } catch {
    return record;
  }
}

function earliestExpiry(record) {
  const raw = record.credits?.nextExpiry;
  if (!raw) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(String(raw).replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

/**
 * 挑号顺序：
 *   1. 不在冷却期；
 *   2. 还有余额（未知排在有余额之后、空余额之前）；
 *   3. 先用快过期的（免得白白作废）；
 *   4. 余额少的优先（大包留到最后）；
 *   5. 最久没用的优先，做轮转。
 */
export async function pickOrder({ withCredits = true } = {}) {
  const pool = await listPool();
  if (pool.length === 0) {
    throw new Error('账号池是空的：先在 WorkBuddy 里登录，然后运行 node src/accounts.mjs import');
  }

  const now = Date.now();
  let candidates = pool.filter((a) => (a.cooldownUntil ?? 0) <= now);
  if (candidates.length === 0) {
    // 全在冷却：退化成最早解冻的那个，别让请求直接失败
    candidates = [...pool].sort((a, b) => (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0)).slice(0, 1);
  }

  const hydrated = withCredits ? await Promise.all(candidates.map((a) => hydrateCredits(a))) : candidates;

  return hydrated.sort((a, b) => {
    const rank = (record) => {
      const known = typeof record.credits?.totalRemain === 'number';
      if (!known) return 1;
      return record.credits.totalRemain > 0 ? 0 : 2;
    };
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;

    const byExpiry = earliestExpiry(a) - earliestExpiry(b);
    if (byExpiry !== 0 && Number.isFinite(byExpiry)) return byExpiry;

    const remainA = a.credits?.totalRemain ?? Number.POSITIVE_INFINITY;
    const remainB = b.credits?.totalRemain ?? Number.POSITIVE_INFINITY;
    if (remainA !== remainB) return remainA - remainB;

    return (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0);
  });
}

export async function touchAccount(uid) {
  const all = await listVaultAccounts();
  const hit = all.find((a) => a.uid === uid);
  if (!hit) return;
  await saveAccount({ ...hit, lastUsedAt: Date.now() });
}

/** 从上游错误里判断该怎么处理。400 这类是请求本身的问题，换号也没用。 */
export function classifyError(error) {
  const status = error?.status;
  const code = error?.code;
  const message = String(error?.message ?? '');

  if (error?.partial) return { action: 'stop', reason: '已经向客户端输出了内容，不能换号重放' };
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return { action: 'stop', reason: '客户端已断开' };
  if (status === 400 || status === 404 || status === 422) return { action: 'stop', reason: '请求本身有问题，换号无用' };
  if (status === 401 || status === 403) return { action: 'refresh', reason: '登录态失效' };
  if (status === 429 || code === 6004 || /usage exceeds|frequency limit|排队/.test(message)) {
    const resetAt = parseResetAt(message);
    return { action: 'cooldown', reason: '限流或余额不足', until: resetAt };
  }
  if (status >= 500) return { action: 'cooldown', reason: '上游 5xx', ms: 30_000 };
  return { action: 'cooldown', reason: '上游错误', ms: DEFAULT_COOLDOWN_MS };
}

/** 从「usage will reset at 2026-10-16 11:34:04 UTC+8」这类文案里抠出恢复时间。 */
export function parseResetAt(message) {
  const m = String(message).match(/(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/);
  if (!m) return undefined;
  const ms = Date.parse(m[1].replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 带换号的操作包装。
 * operation(credential, record) 抛错时按 classifyError 决定下一步；
 * 如果 operation 已经往客户端写了字节，自己给 error.partial = true。
 */
export async function withFailover(operation, { onFailover } = {}) {
  const order = await pickOrder();
  const failures = [];

  for (let index = 0; index < order.length; index += 1) {
    let record = order[index];
    try {
      record = await ensureFresh(record);
      await touchAccount(record.uid);
      const result = await operation(record, { attempt: index });
      await clearCooldown(record.uid);
      return result;
    } catch (error) {
      const verdict = classifyError(error);
      if (verdict.action === 'stop') throw error;

      if (verdict.action === 'refresh') {
        try {
          record = await refreshRecord(record);
          await touchAccount(record.uid);
          const result = await operation(record, { attempt: index });
          await clearCooldown(record.uid);
          return result;
        } catch (refreshError) {
          failures.push(`${record.uid.slice(0, 8)}: ${refreshError.message}`);
          await markCooldown(record.uid, 60 * 60 * 1000, refreshError.message);
          onFailover?.({ from: record, error: refreshError, next: order[index + 1] });
          continue;
        }
      }

      const cooldownMs = verdict.until ? Math.max(verdict.until - Date.now(), 60_000) : (verdict.ms ?? DEFAULT_COOLDOWN_MS);
      failures.push(`${record.uid.slice(0, 8)}: ${error.message}`);
      await markCooldown(record.uid, cooldownMs, verdict.reason);
      onFailover?.({ from: record, error, next: order[index + 1] });
    }
  }

  throw new Error(`所有账号都失败了：\n${failures.join('\n')}`);
}

export { HOME as POOL_HOME, STATE_FILE };
