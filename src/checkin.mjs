/**
 * 每日签到。
 *
 * 两条接口都在计费前缀下，且都是 POST：
 *   POST /v2/billing/meter/checkin-activity-status   只读，查今天签没签
 *   POST /v2/billing/meter/daily-checkin             写操作，真发积分
 *
 * 写操作默认不执行：命令行必须带 --yes，HTTP 必须带 confirm:true。
 */

import { CLIENT_VERSION } from './upstream.mjs';

const HOSTS = {
  cn: ['https://copilot.tencent.com', 'https://www.workbuddy.cn'],
  global: ['https://www.workbuddy.ai'],
};

function regionOf(domain) {
  const lowered = String(domain ?? '').toLowerCase();
  return lowered.includes('workbuddy.ai') || lowered.includes('codebuddy.ai') ? 'global' : 'cn';
}

function headersFor(credential) {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': `WorkBuddy/${CLIENT_VERSION} WorkBuddy/${CLIENT_VERSION} CLI/${CLIENT_VERSION}`,
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': 'SaaS',
    'X-No-Enterprise-Id': '1',
    Authorization: `Bearer ${credential.accessToken}`,
  };
  if (credential.uid) h['X-User-Id'] = credential.uid;
  if (credential.domain) h['X-Domain'] = credential.domain;
  return h;
}

async function postBilling(path, credential) {
  let lastError;
  for (const host of HOSTS[regionOf(credential.domain)]) {
    let response;
    try {
      response = await fetch(`${host}${path}`, {
        method: 'POST',
        headers: headersFor(credential),
        body: '{}',
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      lastError = error;
      continue;
    }

    if (response.status === 404) {
      lastError = new Error(`接口在 ${host} 上不存在`);
      continue;
    }

    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`响应不是 JSON：${text.slice(0, 200)}`);
    }

    if (!response.ok || (typeof body.code === 'number' && body.code !== 0)) {
      throw new Error(`签到接口拒绝（HTTP ${response.status}${body.code !== undefined ? ` / ${body.code}` : ''}）：${body.msg ?? text.slice(0, 200)}`);
    }
    return body.data;
  }
  throw new Error(`签到请求失败：${lastError?.message ?? '所有端点都不可达'}`);
}

/** 今天的签到状态。 */
export async function fetchCheckinStatus(credential) {
  const data = await postBilling('/v2/billing/meter/checkin-activity-status', credential);
  if (!data) return null;
  return {
    active: data.active === true,
    checkedIn: data.today_checked_in === true,
    streakDays: data.streak_days ?? 0,
    todayCredit: data.today_credit ?? data.daily_credit ?? 0,
    totalCredits: data.total_credits ?? 0,
    endTime: data.end_time,
    theme: data.theme_name,
    buttonText: data.claim_button_text,
  };
}

/** 真正领取。会加积分，调用前请确认。 */
export async function claimCheckin(credential) {
  const data = await postBilling('/v2/billing/meter/daily-checkin', credential);
  return {
    raw: data ?? null,
    credit: data?.credit ?? data?.today_credit ?? data?.daily_credit ?? undefined,
    streakDays: data?.streak_days ?? undefined,
  };
}

export function formatStatus(account, status) {
  if (!status) return `${account.nickname ?? account.uid}：签到活动不可用`;
  if (!status.active) return `${account.nickname ?? account.uid}：活动未开启`;
  return `${account.nickname ?? account.uid}：${status.checkedIn ? '今天已签' : '今天未签'} · 连签 ${status.streakDays} 天 · 今日 ${status.todayCredit} 积分`;
}

// CLI: node src/checkin.mjs [--yes] [--json]
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { listPool, ensureFresh } from './pool.mjs';

const isDirectRun =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  })();

if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  const claim = args.has('--yes');
  const asJson = args.has('--json');

  const pool = await listPool();
  if (pool.length === 0) {
    console.error('账号池是空的：先在 WorkBuddy 里登录，再运行 node src/accounts.mjs import');
    process.exitCode = 1;
  } else {
    const results = [];
    for (const account of pool) {
      const label = account.nickname ?? account.uid;
      try {
        const credential = await ensureFresh(account);
        const status = await fetchCheckinStatus(credential);
        let claimed;
        if (claim && status?.active && !status.checkedIn) {
          claimed = await claimCheckin(credential);
        }
        results.push({ account: label, status, claimed });
        if (!asJson) {
          console.log(formatStatus(account, status));
          if (claimed) {
            console.log(`  已签到${claimed.credit !== undefined ? `：+${claimed.credit} 积分` : ''}`);
          }
        }
      } catch (error) {
        results.push({ account: label, error: String(error.message ?? error) });
        if (!asJson) console.log(`${label}：失败——${error.message}`);
      }
    }
    if (asJson) console.log(JSON.stringify(results, null, 2));
    if (!claim && !asJson) console.log('\n（只查了状态。要真的领取，加 --yes）');
  }
}
