/**
 * 账号池命令行。
 *
 *   node src/accounts.mjs                 看池子（含余额、冷却、到期）
 *   node src/accounts.mjs import          把桌面端当前登录收进池子
 *   node src/accounts.mjs refresh [uid]   续期（不写桌面端文件）
 *   node src/accounts.mjs remove <uid>    移出池子
 *   node src/accounts.mjs credits         强制刷新每个账号的余额
 */

import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

import { fetchCredits } from './credits.mjs';
import {
  ensureFresh,
  importFromDesktop,
  listPool,
  listVaultAccounts,
  POOL_HOME,
  refreshRecord,
  removeAccount,
} from './pool.mjs';

const isDirectRun =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  })();

function daysLeft(timestamp) {
  if (!timestamp) return '未记录';
  const ms = timestamp - Date.now();
  if (ms <= 0) return '已过期';
  return `${Math.floor(ms / 86_400_000)} 天`;
}

function shortUid(uid) {
  return String(uid).slice(0, 8);
}

async function showPool({ forceCredits = false } = {}) {
  const pool = await listPool();
  if (pool.length === 0) {
    console.log('池子是空的。');
    console.log(`先确认 WorkBuddy 桌面端已登录，然后运行：node src/accounts.mjs import`);
    console.log(`池子目录：${POOL_HOME}`);
    return;
  }

  console.log(`池子：${pool.length} 个账号 · ${POOL_HOME}\n`);
  for (const account of pool) {
    let credits = account.credits;
    if (forceCredits || !credits) {
      try {
        const fresh = await ensureFresh(account);
        const result = await fetchCredits(fresh);
        credits = { totalRemain: result.totalRemain, packageCount: result.packageCount };
      } catch (error) {
        credits = { error: error.message };
      }
    }

    const cooldown = (account.cooldownUntil ?? 0) > Date.now()
      ? `冷却中（${account.cooldownReason ?? '上游拒绝'}，${Math.ceil((account.cooldownUntil - Date.now()) / 1000)}s）`
      : '可用';

    console.log(`${account.nickname ?? '(未命名)'}  ${shortUid(account.uid)}  ${account.source === 'desktop' ? '桌面端' : '副本'}`);
    console.log(`  区域 ${account.domain} · 令牌剩 ${daysLeft(account.expiresAt)} · ${cooldown}`);
    console.log(`  余额 ${credits?.totalRemain ?? '未知'}${credits?.packageCount ? `（${credits.packageCount} 个套餐）` : ''}${credits?.error ? ` · 查询失败：${credits.error}` : ''}`);
  }
}

if (isDirectRun) {
  const [command = 'list', argument] = process.argv.slice(2);

  try {
    switch (command) {
      case 'list':
        await showPool();
        break;

      case 'import': {
        const record = await importFromDesktop();
        console.log(`已导入：${record.nickname ?? record.uid}`);
        console.log(`副本：${POOL_HOME}`);
        break;
      }

      case 'refresh': {
        const targets = (await listPool()).filter((a) => !argument || a.uid === argument || shortUid(a.uid) === argument);
        if (targets.length === 0) throw new Error('没找到要续期的账号');
        for (const account of targets) {
          const next = await refreshRecord(account);
          console.log(`${next.nickname ?? next.uid}：续期成功，令牌剩 ${daysLeft(next.expiresAt)}`);
        }
        break;
      }

      case 'remove': {
        if (!argument) throw new Error('用法：node src/accounts.mjs remove <uid 或前 8 位>');
        const vault = await listVaultAccounts();
        const hit = vault.find((a) => a.uid === argument || shortUid(a.uid) === argument);
        if (!hit) throw new Error('副本里没有这个账号（桌面端账号无法从池子里删除）');
        await removeAccount(hit.uid);
        console.log(`已移出：${hit.nickname ?? hit.uid}`);
        break;
      }

      case 'credits':
        await showPool({ forceCredits: true });
        break;

      default:
        console.log('用法：node src/accounts.mjs [list|import|refresh [uid]|remove <uid>|credits]');
        process.exitCode = 1;
    }
  } catch (error) {
    console.error(`失败：${error.message}`);
    process.exitCode = 1;
  }
}
