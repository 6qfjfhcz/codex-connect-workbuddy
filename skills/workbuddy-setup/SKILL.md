---
name: workbuddy-setup
description: 安装、配置和排查 codex-connect-workbuddy。用于把 WorkBuddy 桌面端登录态接成 Codex 的模型供应商、生成带倍率的模型目录、导入账号池、启动本地桥、查询积分与签到，以及 Codex 连不上桥或看不到模型时。
---

# WorkBuddy for Codex 安装与排障

本插件把 WorkBuddy 桌面端的登录态接成 Codex 的模型供应商：Codex 说 Responses 协议，桥把它翻译成 WorkBuddy 的 chat 协议，并把积分倍率写进 Codex 的模型选择器。插件另外提供只读的 MCP 资源（余额、签到状态、账号、模型）。

## 前置条件

1. Windows 10/11（macOS、Linux 未验证）。
2. WorkBuddy 桌面端已登录。桥默认用 `CLIENT_VERSION=37.10.3-43` 伪装客户端版本，可用环境变量覆盖。
3. Node.js 20+。检查：`node -v`。没有就 `winget install OpenJS.NodeJS.LTS`。
4. 仓库已克隆到本地，下称 `<REPO>`。

## 一键安装

```powershell
cd <REPO>
node src/install.mjs --apply
node src/doctor.mjs --online
```

`install.mjs --apply` 会做五件事，每件都可重复执行：

1. 备份 `~/.codex/config.toml` 为 `config.toml.bak-YYYYMMDDHHMMSS`。
2. 写入 `[model_providers.workbuddy]`（`base_url = "http://localhost:8799/v1"`、`wire_api = "responses"`、`requires_openai_auth = false`）。
3. 写入 `[mcp_servers.workbuddy]`，用**绝对路径**指向 `src/mcp.mjs`（Codex 不展开 `${PLUGIN_ROOT}`，相对路径会按会话目录解析，必须写绝对路径）。
4. 生成并接管模型目录 `~/.codex/ccb-model-catalog.json`（上游全部模型 + `auto`），把 `model_catalog_json` 指过去。
5. 从桌面端导入账号到账号池 `~/.codex/ccb-accounts`。

`doctor.mjs --online` 逐项自检：Node、登录态、桥、账号池、模型目录、Codex 配置、MCP 配置、上游连通、积分、签到。任何一项红都会给出修复命令。

## 启动桥

```powershell
cd <REPO>
node src/server.mjs
```

看到 `[ccb] listening on http://localhost:8799` 即成功。端口必须写 `localhost`，不要写 `127.0.0.1` —— 开着系统代理时后者会被代理接管并回 502。

想开机自启，把启动命令写进 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` 下的 `.vbs`（无窗口）：

```vbscript
CreateObject("WScript.Shell").Run """C:\Program Files\nodejs\node.exe"" ""<REPO>\src\server.mjs""", 0, False
```

## 在 Codex 里用

```powershell
codex exec --profile workbuddy --trust "你的问题"
codex --profile workbuddy
```

`--trust` 是必须的：Codex 默认把 MCP 子进程关进沙箱，读不到 `%LOCALAPPDATA%` 下的登录态，工具会全挂。信任一次后会记住这个项目。

模型选择器里带倍率，例如 `GLM-5.4 x0.69`、`GLM-5.3-Flash x0.08`、`极致 x1.00`。倍率是「相对基准价的倍数」，不是积分折扣。

## 查积分、签到、账号

**在 Codex 会话里**，只读数据走 MCP 资源（Codex 自带的 `read_mcp_resource` 工具）：

- `workbuddy://status` —— 账号池状态、令牌到期、冷却
- `workbuddy://credits` —— 当前账号余额与套餐明细
- `workbuddy://checkin` —— 今天签没签、连签天数、今日积分
- `workbuddy://models` —— 模型与倍率

Codex 会把 MCP 工具包成 namespace 嵌套调用，第三方桥伪造不出来，所以本服务器在 Codex 下**不暴露可直接调用的工具**，只暴露资源。签到这种写操作走命令行：

```powershell
node src/cli.mjs credits            # 余额
node src/cli.mjs checkin            # 只看签到状态
node src/cli.mjs checkin --yes      # 真领取（写操作，必须显式确认）
node src/cli.mjs accounts list      # 账号池
node src/cli.mjs settings           # 打开图形化账号管理页
node src/cli.mjs doctor --online    # 自检
```

`settings` 会在浏览器里打开 `http://localhost:8799/settings`（桥没起会自动拉起），可以看账号、余额、令牌到期、冷却，测试/删除账号，从桌面端导入、导出清单，以及签到和诊断。Codex 不允许第三方插件扩展它自己的设置导航，所以这是独立页面，不是 Codex 内置设置页。

HTTP 接口同源：

```powershell
curl http://localhost:8799/health
curl http://localhost:8799/credits
curl "http://localhost:8799/credits?all=1"
curl http://localhost:8799/checkin
curl -X POST http://localhost:8799/checkin -H "Content-Type: application/json" -d "{\"confirm\":true}"
```

## 排障

- `stream closed before response.completed`：上游 SSE 事件序不对。桥已按 Codex 要求重排，出现这个多半是桥版本旧了，拉最新代码。
- `上游拒绝（HTTP 400 / 11128）`：客户端身份头没带全。检查 `src/upstream.mjs` 的 `headersFor`，尤其是 `X-IDE-*` 与 `User-Agent`。
- `401/403`：登录态过期。先在 WorkBuddy 里重新登录，再 `node src/accounts.mjs import`。
- 端口被占：`PORT=8800 node src/server.mjs`，同时改 provider 的 `base_url`。
- 模型选择器里没有新模型：`node src/catalog.mjs --apply`，重启 Codex。
- Codex 里读资源报 `unknown server`：`codex mcp get workbuddy` 看 command/args 是否为绝对路径且 enabled。
- 桥起来了但 Codex 连不上：确认 `base_url` 是 `http://localhost:8799/v1`，且 `wire_api = "responses"`。

## 边界

- 只读桌面端的 auth 文件，绝不改写；令牌续期只写桥自己的副本（`~/.codex/ccb-accounts`，权限 0600，原子写）。
- 签到是写操作：命令行必须 `--yes`，HTTP 必须 `confirm: true`。
- 非官方项目，与 WorkBuddy、OpenAI 均无隶属关系；使用风险自负，遵守 WorkBuddy 的服务条款。
