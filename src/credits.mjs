/**
 * 积分余额查询（只读）。
 *
 * 上游这条是 POST，不是 GET —— 路径同名但方法错会 404，别被路径迷惑。
 * 返回是套餐数组：每个套餐有自己的剩余/总量与周期结束时间，
 * 顶层的 TotalDosage 是所有套餐剩余之和，直接当“总余额”用。
 */

import { loadCredentials } from './creds.mjs';
import { CLIENT_VERSION } from './upstream.mjs';

const BILLING_URL =
  process.env.WORKBUDDY_BILLING_URL ?? 'https://www.workbuddy.cn/v2/billing/meter/get-user-resource';

function headersFor(credential) {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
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

/** 拉一次余额。注意：这是真实请求，但只读、不扣积分。 */
export async function fetchCredits(credential) {
  const res = await fetch(BILLING_URL, {
    method: 'POST',
    headers: headersFor(credential),
    body: '{}',
  });

  if (!res.ok) {
    throw new Error(`查积分失败：HTTP ${res.status}`);
  }

  const body = await res.json();
  const data = body?.data?.Response?.Data;
  if (!data) {
    throw new Error(`积分响应结构不符：${JSON.stringify(body).slice(0, 200)}`);
  }

  const packages = (data.Accounts ?? []).map((a) => ({
    name: a.PackageName || a.ProductName || '未命名套餐',
    remain: a.CapacityRemain ?? 0,
    size: a.CapacitySize ?? 0,
    used: a.CapacityUsed ?? 0,
    unit: a.CapacityUnit ?? 'credits',
    cycleEnd: a.CycleEndTime || undefined,
  }));

  return {
    totalRemain: data.TotalDosage ?? packages.reduce((s, p) => s + p.remain, 0),
    packageCount: data.TotalCount ?? packages.length,
    packages,
    checkedAt: new Date().toISOString(),
  };
}

/** 一行摘要，给 /health 和命令行用。 */
export function formatSummary(credits) {
  const parts = [`剩余 ${credits.totalRemain}`];
  if (credits.packages.length > 0) {
    const next = credits.packages
      .filter((p) => p.cycleEnd)
      .sort((a, b) => String(a.cycleEnd).localeCompare(String(b.cycleEnd)))[0];
    if (next) parts.push(`最近到期 ${next.cycleEnd}`);
  }
  return parts.join(' · ');
}

// CLI: node src/credits.mjs
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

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
  try {
    const credential = await loadCredentials();
    const credits = await fetchCredits(credential);
    console.log(formatSummary(credits));
    console.log('');
    for (const p of credits.packages) {
      console.log(`  ${p.name}`);
      console.log(`    剩余 ${p.remain} / ${p.size} ${p.unit}${p.cycleEnd ? `，周期到 ${p.cycleEnd}` : ''}`);
    }
  } catch (error) {
    console.error(`查询失败：${error.message}`);
    process.exitCode = 1;
  }
}
