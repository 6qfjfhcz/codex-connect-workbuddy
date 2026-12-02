/**
 * OpenAI Responses ⇄ Chat Completions 翻译层。
 *
 * Codex 只说 Responses 协议：请求体是 { instructions, input[], tools[] }，
 * 响应必须是一串带名字的 SSE 事件（response.created → ... → response.completed），
 * 少一个事件它就会报 "stream closed before response.completed" 并重试。
 *
 * 上游（WorkBuddy）说的是 Chat Completions，所以这里做两件事：
 *   1. 请求方向：input 数组还原成 messages，保留工具调用历史；
 *   2. 响应方向：把 chat 的增量重新包装成 Responses 的事件序列。
 */

const SYSTEM_FALLBACK = 'You are a helpful assistant.';

/** 把 Responses 的 content（字符串或 parts 数组）压成纯文本。 */
export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Responses 请求体 → 上游 chat 请求体。
 * 工具调用历史必须按原顺序回放：少了 assistant.tool_calls，上游会认为
 * 下一条 role:tool 是非法的。
 */
export function responsesToChat(body, fallbackModel) {
  const messages = [];

  const instructions =
    typeof body.instructions === 'string' && body.instructions.trim() !== ''
      ? body.instructions
      : SYSTEM_FALLBACK;
  messages.push({ role: 'system', content: instructions });

  /**
   * 把一次 function_call 挂到上一条 assistant 消息上。
   *
   * Codex 的 Responses 历史里，文本和工具调用是分开的 item：
   *   assistant text -> function_call A -> function_call B -> tool A -> tool B
   * 上游 Chat Completions 要求这些调用属于同一条 assistant 消息：
   *   assistant(content + tool_calls A,B) -> tool A -> tool B
   * 如果每条 function_call 都新起一条 assistant 消息，上游会报
   * “tool calls and tool results do not match”。
   */
  const pushToolCall = (call) => {
    const last = messages[messages.length - 1];
    if (last?.role === 'assistant' && Array.isArray(last.tool_calls)) {
      last.tool_calls.push(call);
      return;
    }
    if (last?.role === 'assistant' && !last.tool_calls && (last.content ?? '') !== '') {
      last.tool_calls = [call];
      return;
    }
    messages.push({ role: 'assistant', content: '', tool_calls: [call] });
  };

  const input = body.input;

  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;

      if (item.type === 'function_call') {
        pushToolCall({
          id: item.call_id ?? 'call_0',
          type: 'function',
          function: {
            name: item.name ?? '',
            arguments:
              typeof item.arguments === 'string'
                ? item.arguments
                : JSON.stringify(item.arguments ?? {}),
          },
        });
        continue;
      }

      if (item.type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: item.call_id ?? '',
          content: contentToText(item.output),
        });
        continue;
      }

      // reasoning 之类的条目不进上游历史，跳过即可。
      if (item.type === 'message' || item.role !== undefined) {
        const role =
          item.role === 'assistant' ? 'assistant' : item.role === 'system' ? 'system' : 'user';
        const text = contentToText(item.content);
        if (text !== '') {
          const last = messages[messages.length - 1];
          // 同一条 assistant 消息的文字和 tool_calls 合并，避免连续两条 assistant。
          if (role === 'assistant' && last?.role === 'assistant' && !last.tool_calls && last.content === '') {
            last.content = text;
          } else if (role === 'assistant' && last?.role === 'assistant' && !last.tool_calls) {
            last.content = `${last.content}\n${text}`;
          } else {
            messages.push({ role, content: text });
          }
        }
      }
    }
  }

  const out = {
    model: typeof body.model === 'string' && body.model !== '' ? body.model : fallbackModel,
    messages,
  };

  if (typeof body.max_output_tokens === 'number') out.max_tokens = body.max_output_tokens;
  else if (typeof body.max_tokens === 'number') out.max_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const tools = [];
    for (const tool of body.tools) {
      if (!tool || typeof tool !== 'object') continue;

      // 普通函数工具
      if (tool.type === 'function' && tool.name) {
        tools.push({
          type: 'function',
          function: {
            name: tool.name,
            description: typeof tool.description === 'string' ? tool.description : undefined,
            parameters: tool.parameters ?? { type: 'object', properties: {} },
          },
        });
        continue;
      }

      // Codex 把每个 MCP 服务器打包成一个 namespace 工具，真正的工具在 tools[] 里。
      // 上游只认扁平函数，所以展开成 <namespace>__<tool>，调用时再原样带回。
      if (tool.type === 'namespace' && typeof tool.name === 'string' && Array.isArray(tool.tools)) {
        for (const nested of tool.tools) {
          if (!nested || nested.type !== 'function' || !nested.name) continue;
          tools.push({
            type: 'function',
            function: {
              name: `${tool.name}__${nested.name}`,
              description: [tool.description, nested.description].filter((d) => typeof d === 'string' && d !== '').join('\n\n') || undefined,
              parameters: nested.parameters ?? { type: 'object', properties: {} },
            },
          });
        }
      }
    }
    if (tools.length > 0) out.tools = tools;
  }

  const tc = body.tool_choice;
  if (typeof tc === 'string') out.tool_choice = tc;
  else if (tc && typeof tc === 'object' && typeof tc.type === 'string') {
    if (tc.type === 'auto' || tc.type === 'required' || tc.type === 'none') out.tool_choice = tc.type;
    else if (tc.type === 'function' && typeof tc.name === 'string') {
      out.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }

  return out;
}

/**
 * 上游不回 usage。按字符粗估，否则 Codex 认为上下文永远没涨，
 * 自动压缩永远不触发，长会话会直接撞上游限流。
 */
export function estimateTokens(text) {
  if (!text) return 0;
  let ascii = 0;
  let wide = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) > 0x2e80) wide += 1;
    else ascii += 1;
  }
  return Math.ceil(ascii / 4) + wide;
}

/** 非流式响应对象。 */
export function buildResponseObject({ id, model, text, toolCalls, createdAt, promptText }) {
  const output = [];

  if (text !== '') {
    output.push({
      id: `msg_${id}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }

  for (const call of toolCalls ?? []) {
    output.push({
      id: `fc_${call.id}`,
      type: 'function_call',
      status: 'completed',
      call_id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    });
  }

  const inTok = estimateTokens(promptText);
  const outTok = estimateTokens(text);

  return {
    id,
    object: 'response',
    created_at: createdAt,
    status: 'completed',
    model,
    output,
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    usage: {
      input_tokens: inTok,
      output_tokens: outTok,
      total_tokens: inTok + outTok,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
    incomplete_details: null,
  };
}

/**
 * 流式事件发生器。顺序必须严格照 Responses 的生命周期来，
 * Codex 的解析器按事件名推进状态机。
 */
export function createStream({ id, model, createdAt, write }) {
  let seq = 0;
  const emit = (type, data) => write(type, { type, sequence_number: seq++, ...data });

  const envelope = (status, extra = {}) => ({
    id,
    object: 'response',
    created_at: createdAt,
    status,
    model,
    output: [],
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    usage: null,
    incomplete_details: null,
    ...extra,
  });

  const itemId = `msg_${id}`;
  let opened = false;
  let buffer = '';

  const openItem = () => {
    if (opened) return;
    opened = true;
    emit('response.output_item.added', {
      output_index: 0,
      item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    });
    emit('response.content_part.added', {
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  };

  return {
    start() {
      emit('response.created', { response: envelope('in_progress') });
      emit('response.in_progress', { response: envelope('in_progress') });
    },

    delta(text) {
      if (!text) return;
      openItem();
      buffer += text;
      emit('response.output_text.delta', {
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: text,
        logprobs: [],
      });
    },

    finish(toolCalls, promptText) {
      const output = [];

      if (opened) {
        emit('response.output_text.done', {
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          text: buffer,
          logprobs: [],
        });
        emit('response.content_part.done', {
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: buffer, annotations: [] },
        });
        emit('response.output_item.done', {
          output_index: 0,
          item: {
            id: itemId,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: buffer, annotations: [] }],
          },
        });
        output.push({
          id: itemId,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: buffer, annotations: [] }],
        });
      }

      let idx = output.length;
      for (const call of toolCalls ?? []) {
        const callItemId = `fc_${call.id}`;
        const args = call.function.arguments === '' ? '{}' : call.function.arguments;

        emit('response.output_item.added', {
          output_index: idx,
          item: {
            id: callItemId,
            type: 'function_call',
            status: 'in_progress',
            call_id: call.id,
            name: call.function.name,
            arguments: '',
          },
        });
        emit('response.function_call_arguments.delta', {
          item_id: callItemId,
          output_index: idx,
          delta: args,
        });
        emit('response.function_call_arguments.done', {
          item_id: callItemId,
          output_index: idx,
          name: call.function.name,
          arguments: args,
        });
        emit('response.output_item.done', {
          output_index: idx,
          item: {
            id: callItemId,
            type: 'function_call',
            status: 'completed',
            call_id: call.id,
            name: call.function.name,
            arguments: args,
          },
        });

        output.push({
          id: callItemId,
          type: 'function_call',
          status: 'completed',
          call_id: call.id,
          name: call.function.name,
          arguments: args,
        });
        idx += 1;
      }

      const inTok = estimateTokens(promptText);
      const outTok = estimateTokens(buffer);

      emit('response.completed', {
        response: envelope('completed', {
          output,
          usage: {
            input_tokens: inTok,
            output_tokens: outTok,
            total_tokens: inTok + outTok,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }),
      });
    },

    fail(message) {
      emit('response.failed', {
        response: envelope('failed', { error: { code: 'server_error', message } }),
      });
    },
  };
}
