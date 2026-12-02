import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildResponseObject,
  contentToText,
  createStream,
  estimateTokens,
  responsesToChat,
} from '../src/translate.mjs';

test('contentToText 支持字符串与 parts', () => {
  assert.equal(contentToText('hi'), 'hi');
  assert.equal(contentToText([{ type: 'input_text', text: 'a' }, { text: 'b' }]), 'a\nb');
  assert.equal(contentToText(undefined), '');
});

test('responsesToChat 保留工具调用历史顺序', () => {
  const chat = responsesToChat(
    {
      instructions: '你是助手',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '查天气' }] },
        { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"绵阳"}' },
        { type: 'function_call_output', call_id: 'call_1', output: '晴' },
      ],
      tools: [{ type: 'function', name: 'get_weather', description: '查天气', parameters: { type: 'object' } }],
      tool_choice: 'auto',
      max_output_tokens: 128,
    },
    'auto',
  );

  assert.equal(chat.messages[0].role, 'system');
  assert.equal(chat.messages[1].content, '查天气');
  assert.equal(chat.messages[2].tool_calls[0].id, 'call_1');
  assert.equal(chat.messages[3].role, 'tool');
  assert.equal(chat.messages[3].tool_call_id, 'call_1');
  assert.equal(chat.tools[0].function.name, 'get_weather');
  assert.equal(chat.tool_choice, 'auto');
  assert.equal(chat.max_tokens, 128);
});

test('responsesToChat 把同一条 assistant 的文字和多个工具调用合并', () => {
  const chat = responsesToChat(
    {
      instructions: '你是助手',
      input: [
        { type: 'message', role: 'user', content: '看看项目' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我先看目录。' }] },
        { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{"cmd":"dir"}' },
        { type: 'function_call', call_id: 'call_b', name: 'exec_command', arguments: '{"cmd":"cd"}' },
        { type: 'function_call_output', call_id: 'call_a', output: 'A' },
        { type: 'function_call_output', call_id: 'call_b', output: 'B' },
      ],
    },
    'auto',
  );

  const assistants = chat.messages.filter((m) => m.role === 'assistant');
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0].content, '我先看目录。');
  assert.deepEqual(assistants[0].tool_calls.map((c) => c.id), ['call_a', 'call_b']);
  assert.deepEqual(chat.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['call_a', 'call_b']);
});

test('responsesToChat 缺 instructions 时给系统兜底，不产生空消息', () => {
  const chat = responsesToChat({ input: [{ type: 'message', role: 'user', content: '你好' }] }, 'glm-5.4');
  assert.equal(chat.model, 'glm-5.4');
  assert.equal(chat.messages[0].content, 'You are a helpful assistant.');
  assert.equal(chat.messages.length, 2);
});

test('namespace 工具展开成 namespace__tool 的扁平函数', () => {
  const chat = responsesToChat(
    {
      input: [{ type: 'message', role: 'user', content: '查余额' }],
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object' } },
        {
          type: 'namespace',
          name: 'mcp__workbuddy',
          description: 'WorkBuddy MCP',
          tools: [
            {
              type: 'function',
              name: 'workbuddy_credits',
              description: '查余额',
              parameters: { type: 'object', properties: {} },
            },
          ],
        },
      ],
    },
    'auto',
  );

  const names = chat.tools.map((t) => t.function.name);
  assert.deepEqual(names, ['exec_command', 'mcp__workbuddy__workbuddy_credits']);
  assert.match(chat.tools[1].function.description, /WorkBuddy MCP/u);
  assert.equal(chat.tools[1].function.name, 'mcp__workbuddy__workbuddy_credits');
});

test('usage 不能是 0，否则 Codex 的自动压缩永不触发', () => {
  const response = buildResponseObject({
    id: 'resp_1',
    model: 'auto',
    text: '四个字',
    toolCalls: [],
    createdAt: 1,
    promptText: '一个比较长的提示词，用来确保 token 估算不是零',
  });
  assert.ok(response.usage.input_tokens > 0);
  assert.ok(response.usage.output_tokens > 0);
  assert.equal(response.output[0].type, 'message');
});

test('流式事件严格按 Responses 生命周期发出', () => {
  const events = [];
  const stream = createStream({
    id: 'resp_1',
    model: 'auto',
    createdAt: 1,
    write: (event) => events.push(event),
  });

  stream.start();
  stream.delta('你');
  stream.delta('好');
  stream.finish([{ id: 'call_1', function: { name: 'f', arguments: '{}' } }], '提示');

  assert.equal(events[0], 'response.created');
  assert.equal(events[1], 'response.in_progress');
  assert.ok(events.includes('response.output_text.delta'));
  assert.ok(events.includes('response.function_call_arguments.done'));
  assert.equal(events.at(-1), 'response.completed');

  const completed = events.filter((e) => e === 'response.completed');
  assert.equal(completed.length, 1);
});

test('估算 token：中文按字，英文按四字符', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('你好'), 2);
  assert.ok(estimateTokens('hello 世界') >= 2);
});
