# Changelog

## v1.2.2 - 2026-12-02

- 修复同一轮并行工具调用被拆成多条 `assistant` 消息，导致 WorkBuddy 返回 `11148 tool calls and tool results do not match`。
- 修复客户端中途断开后桥继续写 SSE、可能导致进程退出的问题；断开时同时取消上游请求。
- `AbortError` 不再被误判为账号故障并触发冷却。
- 新增桥守护启动脚本 `scripts/start-bridge.cmd`，进程退出后自动拉起。
- 增加请求与异常日志，便于定位后续上游/连接问题。
- 测试：19 项全部通过。
