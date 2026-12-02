/**
 * codex-connect-workbuddy 本地桥。
 *
 * 只监听回环地址；Codex 侧把 provider 的 base_url 指到 http://localhost:<port>/v1。
 * 注意必须用 localhost 而不是 127.0.0.1：Windows 上开着系统代理时，
 * 127.0.0.1 会被 reqwest 交给代理，代理回 502，而 localhost 命中代理例外。
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';

import { loadCredentials } from './creds.mjs';
import { chatStream, CLIENT_VERSION } from './upstream.mjs';
import { fetchCredits, formatSummary } from './credits.mjs';
import { fetchCheckinStatus, claimCheckin } from './checkin.mjs';
import { catalogPath } from './catalog.mjs';
import { listPool, withFailover, ensureFresh, importFromDesktop, removeAccount, pickOrder, POOL_HOME } from './pool.mjs';
import { responsesToChat, buildResponseObject, createStream } from './translate.mjs';

const PORT = Number(process.env.PORT ?? 8799);
const HOST = '127.0.0.1';
const DEFAULT_MODEL = process.env.WORKBUDDY_MODEL ?? 'auto';

process.on('uncaughtException', (error) => {
  console.error('[ccb] uncaughtException', error?.stack ?? error);
});
process.on('unhandledRejection', (error) => {
  console.error('[ccb] unhandledRejection', error?.stack ?? error);
});

/** 目录文件读不到时的兜底，保证 /v1/models 永远有东西返回。 */
const FALLBACK_MODELS = [
  { id: 'auto', display_name: 'auto' },
  { id: 'glm-5.4', display_name: 'GLM-5.4 x0.69' },
  { id: 'deepseek-v4-pro', display_name: 'DeepSeek V4 Pro' },
];

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error.message}`));
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

/** 把 messages 拼成一段文本，只用于估算输入 token。 */
function flatten(messages) {
  return messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
}

async function readModels() {
  try {
    const parsed = JSON.parse(await readFile(catalogPath(), 'utf8'));
    const models = Array.isArray(parsed?.models) ? parsed.models : [];
    if (models.length > 0) {
      return models
        .filter((m) => m?.slug && m.visibility !== 'hide')
        .map((m) => ({
          id: m.slug,
          object: 'model',
          created: 0,
          owned_by: 'workbuddy',
          display_name: m.display_name ?? m.slug,
          context_window: m.context_window,
          max_context_window: m.max_context_window,
          input_modalities: m.input_modalities,
        }));
    }
  } catch {
    /* 落到兜底列表 */
  }
  return FALLBACK_MODELS.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'workbuddy', display_name: m.display_name }));
}

async function handleResponses(req, res, body) {
  const wantsStream = body.stream === true;
  const id = `resp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const abort = new AbortController();
  let clientClosed = false;

  res.on('error', (error) => {
    console.error('[ccb] response error', error?.message ?? error);
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abort.abort();
    }
  });

  const chatBody = responsesToChat(body, DEFAULT_MODEL);
  const model = chatBody.model;
  const promptText = flatten(chatBody.messages);

  console.error(`[ccb] responses model=${model} stream=${wantsStream} input=${Array.isArray(body.input) ? body.input.length : typeof body.input}`);

  if (process.env.CCB_LOG_TOOLS === '1') {
    const names = (Array.isArray(body.tools) ? body.tools : []).map((t) => t?.name ?? '?');
    console.warn(`[ccb] 本次请求工具 ${names.length} 个：${names.join(', ')}`);
  }
  if (process.env.CCB_LOG_TOOLS === '2') {
    const mcpTool = (Array.isArray(body.tools) ? body.tools : []).find((t) => String(t?.name ?? '').startsWith('mcp__'));
    console.warn(`[ccb] mcp 工具定义：${JSON.stringify(mcpTool).slice(0, 2000)}`);
  }

  let stream;
  let headersSent = false;

  const startStream = () => {
    if (headersSent) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const write = (event, data) => {
      if (clientClosed || res.writableEnded || res.destroyed) return false;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return true;
      } catch (error) {
        clientClosed = true;
        console.error('[ccb] response write failed', error?.message ?? error);
        return false;
      }
    };
    stream = createStream({ id, model, createdAt, write });
    stream.start();
    headersSent = true;
  };

  try {
    const result = await withFailover(
      async (credential) => {
        if (!wantsStream) {
          return { mode: 'json', ...(await chatStream(chatBody, credential, { signal: abort.signal })) };
        }

        let emitted = false;
        try {
          const upstream = await chatStream(chatBody, credential, {
            signal: abort.signal,
            onDelta: (d) => {
              if (d.type !== 'text') return;
              startStream();
              stream.delta(d.text);
              emitted = true;
            },
          });
          startStream(); // 有些回答没有正文（只有工具调用），这里补一次
          stream.finish(upstream.toolCalls, promptText);
          return { mode: 'stream' };
        } catch (error) {
          // 已经往客户端写过字了就不能换号重放，否则会重复输出。
          if (emitted) error.partial = true;
          throw error;
        }
      },
      {
        onFailover: ({ from, error, next }) => {
          console.warn(`[ccb] 换号：${from.nickname ?? from.uid} 失败（${error.message}）${next ? ` → ${next.nickname ?? next.uid}` : ''}`);
        },
      },
    );

    if (result.mode === 'json') {
      return json(res, 200, buildResponseObject({ id, model, text: result.text, toolCalls: result.toolCalls, createdAt, promptText }));
    }
    res.end();
  } catch (error) {
    console.error(`[ccb] /v1/responses failed: ${error?.stack ?? error}`);
    if (headersSent) {
      if (!clientClosed) stream.fail(String(error?.message ?? error));
      if (!res.writableEnded) res.end();
      return;
    }
    if (clientClosed) {
      if (!res.writableEnded) res.end();
      return;
    }
    return json(res, 502, { error: { message: String(error?.message ?? error), type: 'upstream_error' } });
  }
}

async function poolSummary() {
  const pool = await listPool();
  let activeUid;
  try {
    const order = await pickOrder({ withCredits: false });
    activeUid = order[0]?.uid;
  } catch {
    /* 空池或全部冷却：没有当前账号 */
  }
  return {
    count: pool.length,
    activeUid,
    accounts: pool.map((a) => ({
      uid: a.uid,
      nickname: a.nickname,
      domain: a.domain,
      source: a.source,
      expiresAt: a.expiresAt ? new Date(a.expiresAt).toISOString() : undefined,
      cooldownUntil: (a.cooldownUntil ?? 0) > Date.now() ? new Date(a.cooldownUntil).toISOString() : undefined,
      cooldownReason: a.cooldownReason,
      credits: a.credits ? { totalRemain: a.credits.totalRemain, nextExpiry: a.credits.nextExpiry } : undefined,
    })),
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const path = url.pathname;

  try {
    if (req.method === 'GET' && (path === '/settings' || path === '/settings/')) {
      const html = await readFile(new URL('./settings.html', import.meta.url), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (req.method === 'GET' && path === '/health') {
      let credential;
      let error;
      try {
        credential = await loadCredentials();
      } catch (e) {
        error = e.message;
      }
      let pool;
      try {
        pool = await poolSummary();
      } catch (e) {
        pool = { count: 0, error: e.message };
      }
      return json(res, 200, {
        status: credential ? 'ok' : 'degraded',
        provider: 'workbuddy',
        clientVersion: CLIENT_VERSION,
        defaultModel: DEFAULT_MODEL,
        domain: credential?.domain,
        uid: credential?.uid,
        account: credential?.nickname,
        pool,
        poolHome: POOL_HOME,
        error,
      });
    }

    if (req.method === 'GET' && path === '/v1/models') {
      return json(res, 200, { object: 'list', data: await readModels() });
    }

    if (req.method === 'POST' && path === '/v1/responses') {
      const body = await readBody(req);
      return await handleResponses(req, res, body);
    }

    if (req.method === 'GET' && path === '/accounts') {
      return json(res, 200, await poolSummary());
    }

    if (req.method === 'POST' && path === '/accounts/import') {
      const record = await importFromDesktop();
      return json(res, 200, { status: 'ok', uid: record.uid, nickname: record.nickname });
    }

    if (req.method === 'GET' && path === '/accounts/export') {
      const summary = await poolSummary();
      const payload = {
        exportedAt: new Date().toISOString(),
        note: '不含 accessToken / refreshToken，只导出账号清单，避免令牌泄露',
        ...summary,
      };
      const text = JSON.stringify(payload, null, 2);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="workbuddy-accounts.json"',
        'Content-Length': Buffer.byteLength(text),
      });
      return res.end(text);
    }

    const testMatch = path.match(/^\/accounts\/([^/]+)\/test$/u);
    if (req.method === 'POST' && testMatch) {
      const uid = decodeURIComponent(testMatch[1]);
      const account = (await listPool()).find((a) => a.uid === uid);
      if (!account) return json(res, 404, { error: { message: '账号不存在' } });
      try {
        const credential = await ensureFresh(account);
        const credits = await fetchCredits(credential);
        return json(res, 200, {
          status: 'ok',
          uid,
          nickname: account.nickname,
          ...credits,
          summary: formatSummary(credits),
        });
      } catch (error) {
        return json(res, 502, { status: 'error', uid, message: String(error?.message ?? error) });
      }
    }

    const oneMatch = path.match(/^\/accounts\/([^/]+)$/u);
    if (req.method === 'DELETE' && oneMatch) {
      if (url.searchParams.get('confirm') !== '1') {
        return json(res, 400, { error: { message: '删除账号必须带 confirm=1' } });
      }
      const uid = decodeURIComponent(oneMatch[1]);
      const account = (await listPool()).find((a) => a.uid === uid);
      if (!account) return json(res, 404, { error: { message: '账号不存在' } });
      const removed = await removeAccount(uid);
      return json(res, 200, {
        status: 'ok',
        removed,
        note: removed
          ? '已删除桥里的副本'
          : '这个账号只存在于 WorkBuddy 桌面端登录态，桥里没有副本可删；请在桌面端退出登录',
      });
    }

    if (req.method === 'GET' && path === '/models') {
      const models = await readModels();
      return json(res, 200, {
        count: models.length,
        models: models.map((m) => ({
          id: m.id,
          name: m.display_name ?? m.id,
          contextWindow: m.context_window,
          maxContextWindow: m.max_context_window,
          modalities: m.input_modalities,
        })),
      });
    }

    if (req.method === 'GET' && path === '/credits') {
      const wantsAll = url.searchParams.get('all') === '1';
      const pool = await listPool();
      if (wantsAll) {
        const items = [];
        for (const account of pool) {
          try {
            const credential = await ensureFresh(account);
            const credits = await fetchCredits(credential);
            items.push({ uid: account.uid, nickname: account.nickname, ...credits, summary: formatSummary(credits) });
          } catch (error) {
            items.push({ uid: account.uid, nickname: account.nickname, error: error.message });
          }
        }
        return json(res, 200, { count: items.length, items });
      }
      const account = pool[0] ?? (await loadCredentials());
      const credential = await ensureFresh(account);
      const credits = await fetchCredits(credential);
      return json(res, 200, {
        uid: account.uid,
        nickname: account.nickname,
        ...credits,
        summary: formatSummary(credits),
      });
    }

    if (path === '/checkin' && (req.method === 'GET' || req.method === 'POST')) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const pool = await listPool();
      const items = [];
      for (const account of pool) {
        try {
          const credential = await ensureFresh(account);
          const status = await fetchCheckinStatus(credential);
          let claimed;
          // 写操作必须显式 confirm，否则只报状态。
          if (body.confirm === true && status?.active && !status.checkedIn) {
            claimed = await claimCheckin(credential);
          }
          items.push({ uid: account.uid, nickname: account.nickname, status, claimed });
        } catch (error) {
          items.push({ uid: account.uid, nickname: account.nickname, error: error.message });
        }
      }
      return json(res, 200, { count: items.length, items });
    }

    if (req.method === 'POST' && path === '/refresh') {
      return json(res, 200, { status: 'ok', note: '每次请求都会重读凭据，无需显式刷新' });
    }

    return json(res, 404, { error: { message: `没有这个路由：${req.method} ${path}` } });
  } catch (error) {
    if (!res.headersSent) {
      return json(res, 500, { error: { message: String(error?.message ?? error), type: 'bridge_error' } });
    }
    res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[ccb] listening on http://localhost:${PORT}`);
  console.log(`[ccb] 把 Codex provider 的 base_url 指向 http://localhost:${PORT}/v1`);
});
