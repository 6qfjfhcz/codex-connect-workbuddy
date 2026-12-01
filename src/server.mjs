/**
 * codex-connect-workbuddy 本地桥。
 *
 * 只监听回环地址；Codex 侧把 provider 的 base_url 指到 http://localhost:<port>/v1。
 * 注意必须用 localhost 而不是 127.0.0.1：Windows 上开着系统代理时，
 * 127.0.0.1 会被 reqwest 交给代理，代理回 502，而 localhost 命中代理例外。
 */

import http from 'node:http';
import { loadCredentials } from './creds.mjs';
import { chatStream, CLIENT_VERSION } from './upstream.mjs';
import { fetchCredits } from './credits.mjs';
import { responsesToChat, buildResponseObject, createStream } from './translate.mjs';

const PORT = Number(process.env.PORT ?? 8799);
const HOST = '127.0.0.1';
const DEFAULT_MODEL = process.env.WORKBUDDY_MODEL ?? 'auto';

/** 模型列表：Codex 目前不请求这个接口，但留着方便别人接（curl / 其它客户端）。 */
const MODELS = [
  { id: 'auto', object: 'model', created: 0, owned_by: 'workbuddy' },
  { id: 'glm-5.4', object: 'model', created: 0, owned_by: 'workbuddy' },
  { id: 'deepseek-v4-pro', object: 'model', created: 0, owned_by: 'workbuddy' },
  { id: 'deepseek-v4-flash', object: 'model', created: 0, owned_by: 'workbuddy' },
  { id: 'minimax-m2.7', object: 'model', created: 0, owned_by: 'workbuddy' },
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

async function handleResponses(req, res, body) {
  const wantsStream = body.stream === true;
  const id = `resp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = Math.floor(Date.now() / 1000);

  const chatBody = responsesToChat(body, DEFAULT_MODEL);
  const model = chatBody.model;
  const promptText = flatten(chatBody.messages);

  const credential = await loadCredentials();

  if (!wantsStream) {
    const result = await chatStream(chatBody, credential);
    return json(res, 200, buildResponseObject({ id, model, text: result.text, toolCalls: result.toolCalls, createdAt, promptText }));
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const write = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const stream = createStream({ id, model, createdAt, write });
  stream.start();

  try {
    const result = await chatStream(chatBody, credential, {
      onDelta: (d) => {
        if (d.type === 'text') stream.delta(d.text);
      },
    });
    stream.finish(result.toolCalls, promptText);
  } catch (error) {
    // 状态行已经发出去了，错误只能写在流里。
    stream.fail(String(error?.message ?? error));
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const path = url.pathname;

  try {
    if (req.method === 'GET' && path === '/health') {
      let credential;
      let error;
      try {
        credential = await loadCredentials();
      } catch (e) {
        error = e.message;
      }
      return json(res, 200, {
        status: credential ? 'ok' : 'degraded',
        provider: 'workbuddy',
        clientVersion: CLIENT_VERSION,
        domain: credential?.domain,
        uid: credential?.uid,
        defaultModel: DEFAULT_MODEL,
        error,
      });
    }

    if (req.method === 'GET' && path === '/v1/models') {
      return json(res, 200, { object: 'list', data: MODELS });
    }

    if (req.method === 'POST' && path === '/v1/responses') {
      const body = await readBody(req);
      return await handleResponses(req, res, body);
    }

    if (req.method === 'GET' && path === '/credits') {
      const credential = await loadCredentials();
      const credits = await fetchCredits(credential);
      return json(res, 200, credits);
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
