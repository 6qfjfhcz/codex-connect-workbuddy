/**
 * 上游调用：WorkBuddy 的 /v2/chat/completions（SSE）。
 *
 * 这条接口不是公开 API，是桌面客户端自己用的通道，所以请求头必须装成客户端：
 * X-IDE-Type / X-IDE-Name / X-IDE-Version / X-Product / X-User-Id / X-Domain。
 * 少一个就会被渠道校验拦掉（400 + 业务码 11128）。
 */

const ENDPOINTS = {
  cn: 'https://copilot.tencent.com',
  global: 'https://www.workbuddy.ai',
};

export const CLIENT_VERSION = process.env.WORKBUDDY_CLIENT_VERSION ?? '37.10.3-43';

export class UpstreamError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.code = code;
  }
}

function originFor(credential) {
  const domain = String(credential.domain ?? '');
  const isGlobal = domain.includes('workbuddy.ai') || domain.includes('codebuddy.ai');
  return isGlobal ? ENDPOINTS.global : ENDPOINTS.cn;
}

function headersFor(credential) {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': `WorkBuddy/${CLIENT_VERSION} WorkBuddy/${CLIENT_VERSION} CLI/${CLIENT_VERSION}`,
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': 'SaaS',
    'X-No-Enterprise-Id': '1',
    'Accept-Language': 'zh-CN',
    Authorization: `Bearer ${credential.accessToken}`,
  };
  if (credential.uid) h['X-User-Id'] = credential.uid;
  else h['X-No-User-Id'] = '1';
  if (credential.domain) h['X-Domain'] = credential.domain;
  else h['X-No-Department-Info'] = '1';
  return h;
}

/** 排队三码：告诉调用方是排队，不是错误。 */
const QUEUE_CODES = new Set([6020, 6021, 6022]);

/**
 * 发起一次流式对话。
 * onDelta({type:'text'|'reasoning', text}) 逐块回调；
 * 返回 { text, toolCalls, finishReason }。
 */
export async function chatStream(chatBody, credential, { onDelta, signal } = {}) {
  const url = `${originFor(credential)}/v2/chat/completions`;
  const payload = {
    model: chatBody.model,
    stream: true,
    messages: chatBody.messages,
  };
  if (chatBody.tools) payload.tools = chatBody.tools;
  if (chatBody.tool_choice) payload.tool_choice = chatBody.tool_choice;
  if (typeof chatBody.max_tokens === 'number') payload.max_tokens = chatBody.max_tokens;
  if (typeof chatBody.temperature === 'number') payload.temperature = chatBody.temperature;

  const res = await fetch(url, {
    method: 'POST',
    headers: headersFor(credential),
    body: JSON.stringify(payload),
    signal,
  });

  const contentType = res.headers.get('content-type') ?? '';

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    let code;
    let msg = raw;
    try {
      const parsed = JSON.parse(raw);
      code = parsed?.code;
      msg = parsed?.msg ?? parsed?.message ?? raw;
    } catch {
      /* 保持原文 */
    }
    if (QUEUE_CODES.has(code)) {
      throw new UpstreamError(`模型排队中（上游码 ${code}），请稍后重发或换模型`, { status: 429, code });
    }
    throw new UpstreamError(`上游拒绝（HTTP ${res.status}${code ? ` / ${code}` : ''}）：${String(msg).slice(0, 300)}`, {
      status: res.status,
      code,
    });
  }

  if (!contentType.includes('text/event-stream')) {
    const body = await res.text().catch(() => '');
    throw new UpstreamError(`上游没有返回 SSE 流（Content-Type: ${contentType || '空'}）：${body.slice(0, 300)}`);
  }

  let text = '';
  const toolCalls = [];
  let finishReason;
  let buffer = '';

  const decoder = new TextDecoder();

  const handleData = (raw) => {
    const data = raw.trim();
    if (data === '' || data === '[DONE]') return;

    let obj;
    try {
      obj = JSON.parse(data);
    } catch {
      return;
    }

    if (obj.error) {
      throw new UpstreamError(String(obj.error.message ?? obj.error), { code: obj.error.code });
    }

    const choice = obj.choices?.[0];
    if (!choice) return;

    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content !== '') {
      text += delta.content;
      onDelta?.({ type: 'text', text: delta.content });
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      onDelta?.({ type: 'reasoning', text: delta.reasoning_content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = call.index ?? 0;
        toolCalls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (call.id) toolCalls[index].id = call.id;
        if (call.function?.name) toolCalls[index].function.name += call.function.name;
        if (typeof call.function?.arguments === 'string') {
          toolCalls[index].function.arguments += call.function.arguments;
        }
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line.startsWith('data:')) handleData(line.slice(5));
    }
  }
  if (buffer.startsWith('data:')) handleData(buffer.slice(5));

  const calls = toolCalls.filter(Boolean).map((call, i) => ({
    id: call.id || `call_${i}`,
    type: 'function',
    function: { name: call.function.name, arguments: call.function.arguments },
  }));

  return { text, toolCalls: calls, finishReason };
}
