#!/usr/bin/env node
/**
 * MCP stdio 服务器：把余额、签到、账号、模型暴露成工具。
 *
 * 这里不直接读登录态、也不直连上游 —— Codex 的 Windows 沙箱会拦住
 * AppData 下的 auth 文件（ACL 拒绝）。因此本进程只当「薄客户端」，
 * 所有需要权限的动作都转发给本地桥（默认 http://localhost:8799），
 * 桥跑在沙箱外，有完整权限。
 *
 * 传输协议是「一行一个 JSON-RPC 消息」；stdout 只能写协议消息。
 */

import { createInterface } from 'node:readline';

console.log = (...args) => console.error('[ccb-mcp]', ...args);

const VERSION = '1.0.0';
const PROTOCOL_VERSION = '2024-11-05';
let exposeTools = true;
const BRIDGE = process.env.CCB_BRIDGE ?? `http://localhost:${process.env.PORT ?? 8799}`;

const TOOLS = [
  {
    name: 'workbuddy_status',
    description: '查看 WorkBuddy 账号池状态：账号、令牌到期、冷却、余额。数据来自本地桥。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'workbuddy_credits',
    description: '查询 WorkBuddy 积分余额。默认当前账号；all=true 查全部账号。只读，不扣积分。',
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'true 表示查池子里所有账号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workbuddy_checkin_status',
    description: '查看每日签到状态：今天签没签、连签天数、今日可得积分。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'workbuddy_checkin_claim',
    description: '领取今天的签到积分（写操作）。必须显式传 confirm=true 才会执行。',
    inputSchema: {
      type: 'object',
      properties: { confirm: { type: 'boolean', description: '必须为 true，否则只返回状态' } },
      required: ['confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'workbuddy_accounts',
    description: '列出账号池（不含令牌）；importDesktop=true 可把桌面端当前登录导入池子。',
    inputSchema: {
      type: 'object',
      properties: { importDesktop: { type: 'boolean', description: 'true 表示导入桌面端当前登录' } },
      additionalProperties: false,
    },
  },
  {
    name: 'workbuddy_models',
    description: '列出 WorkBuddy 模型与积分倍率（显示名里带 x0.69），可按关键词过滤。只读。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '按模型名/id 过滤，忽略大小写' } },
      additionalProperties: false,
    },
  },
];

function text(value) {
  return { content: [{ type: 'text', text: value }], isError: false };
}

function fail(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function callBridge(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`${BRIDGE}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(40_000),
    });
  } catch (error) {
    throw new Error(
      `连不上本地桥 ${BRIDGE}（${error.message}）。\n`
        + '先在仓库目录运行 node src/server.mjs（或确认开机启动项里的桥已跑起来），端口要和 Codex 配置里的 base_url 一致。',
    );
  }

  const raw = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    throw new Error(parsed?.error?.message ?? `桥返回 HTTP ${response.status}：${raw.slice(0, 200)}`);
  }
  return parsed ?? raw;
}

async function status() {
  const health = await callBridge('/health');
  const pool = await callBridge('/accounts');
  if (!pool?.accounts?.length) {
    return text(`桥在跑（${BRIDGE}），但账号池是空的。先打开 WorkBuddy 登录，再调用 workbuddy_accounts 传 importDesktop=true。`);
  }
  const lines = [`桥：${BRIDGE} · ${health.status} · 账号池 ${pool.count} 个`, ''];
  for (const account of pool.accounts) {
    const expires = account.expiresAt ? account.expiresAt.slice(0, 10) : '未知';
    lines.push(`- ${account.nickname ?? account.uid} [${account.uid.slice(0, 8)}] ${account.domain}`);
    lines.push(
      `  令牌到期 ${expires} · ${account.cooldownUntil ? `冷却到 ${account.cooldownUntil.slice(11, 19)}（${account.cooldownReason ?? ''}）` : '可用'}`
        + (account.credits ? ` · 余额 ${account.credits.totalRemain}` : ''),
    );
  }
  return text(lines.join('\n'));
}

function formatCredits(item) {
  const lines = [`${item.nickname ?? item.uid}：剩余 ${item.totalRemain}`];
  for (const pkg of item.packages ?? []) {
    lines.push(`  · ${pkg.name} ${pkg.remain}/${pkg.size}${pkg.cycleEnd ? `，${pkg.cycleEnd} 到期` : ''}`);
  }
  return lines.join('\n');
}

async function credits(args) {
  if (args.all === true) {
    const result = await callBridge('/credits?all=1');
    return text(result.items.map((item) => (item.error ? `${item.nickname ?? item.uid}：查询失败——${item.error}` : formatCredits(item))).join('\n\n'));
  }
  return text(formatCredits(await callBridge('/credits')));
}

async function checkinStatus() {
  const result = await callBridge('/checkin');
  const lines = result.items.map((item) => {
    if (item.error) return `${item.nickname ?? item.uid}：失败——${item.error}`;
    const s = item.status;
    if (!s) return `${item.nickname ?? item.uid}：签到活动不可用`;
    if (!s.active) return `${item.nickname ?? item.uid}：活动未开启`;
    return `${item.nickname ?? item.uid}：${s.checkedIn ? '今天已签' : '今天未签'} · 连签 ${s.streakDays} 天 · 今日 ${s.todayCredit} 积分`;
  });
  return text(lines.join('\n'));
}

async function checkinClaim(args) {
  if (args.confirm !== true) {
    const preview = await checkinStatus();
    return text(`未执行领取（写操作需要 confirm=true）。当前状态：\n${preview.content[0].text}`);
  }
  const result = await callBridge('/checkin', { method: 'POST', body: { confirm: true } });
  const lines = result.items.map((item) => {
    if (item.error) return `${item.nickname ?? item.uid}：失败——${item.error}`;
    if (item.claimed) return `${item.nickname ?? item.uid}：签到成功${item.claimed.credit !== undefined ? ` +${item.claimed.credit} 积分` : ''}`;
    if (item.status?.checkedIn) return `${item.nickname ?? item.uid}：今天已经签过了`;
    return `${item.nickname ?? item.uid}：未领取（活动不可用）`;
  });
  return text(lines.join('\n'));
}

async function accounts(args) {
  if (args.importDesktop === true) {
    const record = await callBridge('/accounts/import', { method: 'POST', body: {} });
    return text(`已把桌面端当前登录导入池子：${record.nickname ?? record.uid}`);
  }
  const pool = await callBridge('/accounts');
  const lines = [`池子：${pool.count} 个`];
  for (const account of pool.accounts) {
    lines.push(`- ${account.nickname ?? '(未命名)'} [${account.uid.slice(0, 8)}] ${account.source === 'desktop' ? '来自桌面端' : '来自副本'}`);
  }
  lines.push('', '要增加账号：在 WorkBuddy 里登录另一个账号，再 importDesktop=true。');
  return text(lines.join('\n'));
}

async function models(args) {
  const result = await callBridge('/models');
  const needle = String(args.query ?? '').toLowerCase();
  const rows = (result.models ?? [])
    .filter((m) => !needle || String(m.id).toLowerCase().includes(needle) || String(m.name).toLowerCase().includes(needle))
    .map((m) => `- ${m.name} · ${m.id}${m.contextWindow ? ` · 上下文 ${m.contextWindow}` : ''}`);
  if (rows.length === 0) return text(`没有匹配「${args.query}」的模型。`);
  return text([`共 ${rows.length} 个模型：`, ...rows].join('\n'));
}

const HANDLERS = {
  workbuddy_status: status,
  workbuddy_credits: credits,
  workbuddy_checkin_status: checkinStatus,
  workbuddy_checkin_claim: checkinClaim,
  workbuddy_accounts: accounts,
  workbuddy_models: models,
};

/**
 * 资源列表。
 *
 * 为什么还要资源：Codex 把 MCP 工具包成 namespace 嵌套调用，桥接层没法伪造
 * 那种调用项；但 Codex 自带 list_mcp_resources / read_mcp_resource 两个顶层
 * 工具，读资源这条路是通的。只读数据全放资源里，保证任何版本都能用。
 */
const RESOURCES = [
  { uri: 'workbuddy://status', name: 'WorkBuddy 账号池状态', description: '账号、令牌到期、冷却、余额', mimeType: 'text/plain' },
  { uri: 'workbuddy://credits', name: 'WorkBuddy 积分余额', description: '当前账号余额与套餐明细', mimeType: 'text/plain' },
  { uri: 'workbuddy://checkin', name: 'WorkBuddy 签到状态', description: '今天签没签、连签天数、今日积分', mimeType: 'text/plain' },
  { uri: 'workbuddy://models', name: 'WorkBuddy 模型与倍率', description: '模型 id、显示名、上下文窗口', mimeType: 'text/plain' },
];

async function readResource(uri) {
  switch (uri) {
    case 'workbuddy://status':
      return (await status()).content[0].text;
    case 'workbuddy://credits':
      return (await credits({})).content[0].text;
    case 'workbuddy://checkin':
      return (await checkinStatus()).content[0].text;
    case 'workbuddy://models':
      return (await models({})).content[0].text;
    default:
      throw new Error(`没有这个资源：${uri}`);
  }
}

async function handle(message) {
  const { id, method, params } = message;

  if (method === 'initialize') {
    const clientName = String(params?.clientInfo?.name ?? '');
    // Codex 把 MCP 工具包成 namespace 嵌套调用，第三方桥伪造不出来；它自带的
    // list_mcp_resources / read_mcp_resource 是顶层工具，读资源稳定可用。
    // 所以对 Codex 只暴露资源、不暴露工具，避免模型去调一个必然失败的命名空间。
    exposeTools = !/codex/i.test(clientName);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: exposeTools
          ? { tools: { listChanged: false }, resources: { listChanged: false } }
          : { resources: { listChanged: false } },
        serverInfo: { name: 'codex-connect-workbuddy', version: VERSION },
        instructions: exposeTools
          ? undefined
          : '只读数据请用 read_mcp_resource 读取 workbuddy://status、workbuddy://credits、workbuddy://checkin、workbuddy://models；本服务器在 Codex 下不提供可直接调用的工具。写入类操作（领取签到）请让用户运行 ccb checkin --yes。',
      },
    };
  }

  if (method === 'notifications/initialized' || method === 'initialized') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: exposeTools ? TOOLS : [] } };

  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: RESOURCES } };
  if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
  if (method === 'resources/read') {
    const uri = params?.uri;
    try {
      const contents = await readResource(uri);
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'text/plain', text: contents }] },
      };
    } catch (error) {
      return { jsonrpc: '2.0', id, error: { code: -32002, message: String(error?.message ?? error) } };
    }
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const handler = HANDLERS[name];
    if (!handler) return { jsonrpc: '2.0', id, result: fail(`没有这个工具：${name}`) };
    try {
      return { jsonrpc: '2.0', id, result: await handler(params?.arguments ?? {}) };
    } catch (error) {
      return { jsonrpc: '2.0', id, result: fail(String(error?.message ?? error)) };
    }
  }

  if (id === undefined) return null;
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

// 串行处理；stdin 关闭时等最后一个调用跑完再退出。
let tail = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;

  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '不是合法 JSON' } })}\n`);
    return;
  }

  tail = tail
    .then(async () => {
      const response = await handle(message);
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    })
    .catch((error) => console.error('[ccb-mcp] 处理消息失败：', error));
});

rl.on('close', () => {
  tail.finally(() => process.exit(0));
});

process.on('uncaughtException', (error) => {
  console.error('[ccb-mcp] 未捕获异常：', error);
});
