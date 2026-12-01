/**
 * config.toml 的定点修改：只动 `[model_providers.workbuddy]` 这一块。
 * 单独成模块是为了能单测——install.mjs 一被 import 就会跑主流程。
 */

export function providerBlock(port = Number(process.env.PORT ?? 8799)) {
  return [
    '[model_providers.workbuddy]',
    'name = "WorkBuddy"',
    `base_url = "http://localhost:${port}/v1"`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    '',
  ].join('\n');
}

/** 有就替换整块，没有就追加。只认 `[model_providers.workbuddy]` 到下一个 `[` 之前。 */
export function upsertProvider(toml, block = providerBlock()) {
  const re = /^\[model_providers\.workbuddy\][^\n]*\n(?:[^\[\n][^\n]*\n|\n)*/mu;
  if (re.test(toml)) return toml.replace(re, `${block}\n`);
  const trimmed = toml.replace(/\s*$/u, '');
  if (trimmed === '') return block;
  return `${trimmed}\n\n${block}`;
}

/** 单引号字面量：Windows 路径里的反斜杠不用转义。 */
function literal(value) {
  return `'${String(value).replace(/'/gu, "''")}'`;
}

/**
 * MCP 服务器的 config.toml 块。
 *
 * 为什么不放插件的 mcp.json：这版 Codex（0.171.0-alpha）既不展开
 * `${PLUGIN_ROOT}`，也不把插件的目录当 cwd，相对路径会按会话目录解析，
 * 必然 MODULE_NOT_FOUND。所以由安装器写绝对路径。
 */
export function mcpServerBlock({ command, script, bridge = 'http://localhost:8799' }) {
  return [
    '[mcp_servers.workbuddy]',
    `command = ${literal(command)}`,
    `args = [${literal(script)}]`,
    `env = { CCB_BRIDGE = ${literal(bridge)} }`,
    '',
  ].join('\n');
}

export function upsertMcpServer(toml, block) {
  const re = /^\[mcp_servers\.workbuddy\][^\n]*\n(?:[^\[\n][^\n]*\n|\n)*/mu;
  if (re.test(toml)) return toml.replace(re, `${block}\n`);
  const trimmed = toml.replace(/\s*$/u, '');
  if (trimmed === '') return block;
  return `${trimmed}\n\n${block}`;
}
