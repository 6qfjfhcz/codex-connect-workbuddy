# codex-connect-workbuddy

把 **WorkBuddy 桌面端**的登录态接成 **Codex** 的模型供应商：模型照常选，积分照常扣，倍率直接显示在 Codex 的模型选择器里。

> **非官方项目。** 与 WorkBuddy（腾讯）、OpenAI 均无隶属或背书关系。它复用你本机已登录的桌面端会话，等同于你用脚本调用自己的账号。使用风险自负，请遵守 WorkBuddy 的服务条款；账号风控、额度变化、接口变更导致的任何后果由使用者承担。MIT 协议，不提供任何担保。

## 它解决什么问题

Codex 只会说 OpenAI 的 Responses 协议，WorkBuddy 只会说自己的 chat 协议，两边对不上。这个项目在中间放一个本地桥：

```
Codex ──Responses/SSE──▶ 本地桥 :8799 ──chat/SSE──▶ copilot.tencent.com
                              │
                              ├─ 账号池（多账号、令牌续期、失败换号）
                              ├─ 模型目录（58 个模型 + auto，带倍率）
                              └─ MCP 资源（余额、签到、账号、模型）
```

桥只监听 `localhost`，不对外网开放，不转发你的对话内容到任何第三方（除了 WorkBuddy 自己的上游）。

## 特性

- **零配置登录**：直接读 WorkBuddy 桌面端的登录态，不用扫码、不用填 token。
- **倍率可见**：把上游 `credits` 倍率写进 Codex 模型目录，`GLM-5.4 x0.69`、`GLM-5.3-Flash x0.08` 一眼看清哪个便宜。
- **账号池**：支持多账号，自动挑「有余额、快到期、最近没用」的那个；失败自动换号，令牌到期自动续期。
- **积分与签到**：`ccb credits`、`ccb checkin`，签到默认只查不领，必须 `--yes` 才真写。
- **Codex 插件**：一条命令装进 Codex，带一个排障 Skill。
- **自检**：`ccb doctor --online` 十项检查，红哪项给哪项修法。

## 快速开始

要求：Windows 10/11、Node.js 20+、WorkBuddy 桌面端已登录。

```powershell
git clone https://github.com/6qfjfhcz/codex-connect-workbuddy.git
cd codex-connect-workbuddy

node src/install.mjs --apply     # 写 Codex 配置、模型目录、导入账号
node src/doctor.mjs --online     # 十项自检
node src/server.mjs              # 前台启动桥，看到 listening 即成功
```

另开一个终端：

```powershell
codex exec --profile workbuddy --trust "用一句话介绍你自己"
```

`--trust` 不能省：Codex 默认把 MCP 子进程关进沙箱，读不到 `%LOCALAPPDATA%` 下的登录态。

装成 Codex 插件（可选，装完有 `/workbuddy-setup` 这个 Skill）：

```powershell
codex plugin marketplace add <REPO>
codex plugin add codex-connect-workbuddy@codex-connect-workbuddy
```

## 常用命令

```powershell
ccb start                 # 启动桥
ccb install               # 写 Codex 配置（同 install.mjs --apply）
ccb doctor --online       # 自检
ccb credits               # 当前账号余额
ccb credits --all         # 所有账号余额
ccb checkin               # 只看签到状态
ccb checkin --yes         # 真领取（写操作）
ccb accounts list         # 账号池
ccb settings              # 打开账号管理页（自动拉起桥）
ccb catalog --apply       # 重新生成模型目录
ccb mcp                   # 以 stdio 方式跑 MCP 服务器
```

`ccb` 是 `src/cli.mjs` 的别名；没做全局安装时用 `node src/cli.mjs <命令>`。

### 账号管理页

`ccb settings` 会在浏览器里打开 `http://localhost:8799/settings`，包含：

- 账号池：昵称、UID、来源、令牌到期、冷却状态、当前使用标记、余额，支持单个测试、测试全部、删除桥内副本。
- 从桌面端导入：读取 WorkBuddy 桌面端登录态，复制到桥自己的账号目录。
- 导出清单：`/accounts/export`，只导出账号元信息，不含 `accessToken` / `refreshToken`。
- 模型、签到、诊断三个子页。

> Codex 目前不允许第三方插件往它自己的「设置」导航里加自定义页面（`plugin.json` 没有对应字段），所以这个页面由本地桥提供，是独立页面，不是 Codex 内置设置页。扫码登录仍需在 WorkBuddy 桌面端完成。

## HTTP 接口

桥默认 `http://localhost:8799`。所有接口只绑本机。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 桥状态、当前账号、账号池概况 |
| GET | `/v1/models` | 模型列表（读模型目录，取不到退 3 条兜底） |
| POST | `/v1/responses` | Codex 用的 Responses 接口，流式 SSE |
| GET | `/accounts` | 账号池列表，含 `activeUid` |
| POST | `/accounts/import` | 从桌面端重新导入账号 |
| GET | `/accounts/export` | 导出账号清单（不含令牌） |
| POST | `/accounts/:uid/test` | 测试指定账号并返回余额 |
| DELETE | `/accounts/:uid?confirm=1` | 删除桥内账号副本 |
| GET | `/settings` | 账号管理页 |
| GET | `/credits` | 当前账号余额 |
| GET | `/credits?all=1` | 所有账号余额 |
| GET | `/checkin` | 签到状态 |
| POST | `/checkin` | 领取签到，body 必须 `{"confirm":true}` |
| GET | `/models` | 模型与倍率原始数据 |
| POST | `/refresh` | 手动续期当前账号令牌 |

## 账号池怎么选号

候选顺序（`src/pool.mjs`）：

1. 跳过冷却期内的账号。
2. 有余额的优先。
3. 令牌最早到期的优先（先用会作废的）。
4. 余额少的优先（把小额度先用掉）。
5. 最久没用的优先。

失败处理：

- `401/403`：先续期，再重试同一个号。
- `429/6004/usage exceeds/frequency limit/排队`：进冷却；能解析出恢复时间就按恢复时间，否则 5 分钟。
- `5xx`：冷却 30 秒。
- `400/404/422`，或已经吐出部分内容：**停止换号**，直接把错误交给 Codex，避免重复计费或半截回答。

令牌续期只写桥自己的副本 `~/.codex/ccb-accounts/<region>/<uid>.json`（0600，原子写），**绝不改写桌面端的 auth 文件**。桌面端重新登录后，副本按 `lastRefreshAt` 取更新的一份，自动跟上。

## 模型与倍率

`src/catalog.mjs --apply` 拉上游 `https://copilot.tencent.com/v3/config`，把 58 个上游模型 + 1 个直连账号模型写成 Codex 的 `model_catalog_json`。Codex 的选择器是扁平列表，官方目录没有分组字段，所以用「账号后缀 + 连续排序」来区分来源：

```
Auto
DeepSeek-V4.1-Flash                     ← 直连账号，不带后缀
WorkBuddy 快速            · 扣积分 x0.15
WorkBuddy 均衡            · 扣积分 x0.50
DeepSeek-V4.1-Flash       · 扣积分 x0.11   ← 同一个模型，WorkBuddy 账号
DeepSeek-V4-Pro           · 扣积分 x0.51
混元 Hy4 Preview [ctrl]   · 扣积分 x0.29
混元 Hy4 Preview [exp]    · 扣积分 x0.29
混元 Hy4 Preview [x]      · 扣积分 x0.29
智谱 GLM-5.4              · 扣积分 x0.69
月之暗面 Kimi-K3          · 扣积分 x1.62
MiniMax M2.5              · 扣积分 x0.18
阶跃星辰 Step-5           · 扣积分 x0.33
小米 MiMo-V2.6-Pro        · 扣积分 x0.13
```

规则：

- **账号分组靠后缀**：WorkBuddy 的条目统一带 `· 扣积分`，直连账号（`deepseek` provider）的条目标 `（直连）`；直连条目排在 `Auto` 之后，WorkBuddy 整块紧随其后。
- Codex 目录以 `slug` 为唯一键，同一个模型 ID 无法同时挂两个账号；所以「DeepSeek 账号的 V4.1-Flash」和「WorkBuddy 的 V4.1-Flash」只能有一个 slug，靠后缀区分计费来源。
- WorkBuddy 块内按厂家聚成连续段：DeepSeek → 混元 → 智谱 → 月之暗面 → MiniMax → 阶跃星辰 → 小米 → 可灵 → Anthropic。
- 上游三个 `hy4-preview-*` 同名同价，用 slug 尾段加 `[ctrl]` / `[exp]` / `[x]` 区分。
- 大小写统一：`deepseek-r1` → `R1`、`v3` → `V3`、`3b` → `3B`；补全类模型（codewise / completion / wb-lite）标成 `visibility: hide`，不占选择器。
- 倍率仍然是相对基准价的倍数，不是折扣。`auto` 是 Codex profile 里的默认模型，由 WorkBuddy 侧路由。

### 换模型不等于换通道

Codex 的 `model_provider` 是全局配置，模型下拉里换模型不会自动换 provider。`deepseek-v4.1-flash` 是 WorkBuddy 通道的模型，直连 DeepSeek 只认 `deepseek-flash` 和 `deepseek-v4-pro`，发错会报：

```
The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed deepseek-v4.1-flash.
```

**旧会话的坑**：Codex 会把 `model_provider_id` 写进会话设置，旧会话即使重启也继续用它，覆盖 `config.toml`。所以本项目把 `[model_providers.custom]` 保留成兼容入口，直接指向本地桥：

```toml
[model_providers.custom]
name = "WorkBuddy（旧会话兼容）"
base_url = "http://localhost:8799/v1"
wire_api = "responses"
requires_openai_auth = false
```

默认会话走 `workbuddy`，旧会话走 `custom`，两者最终都到桥。直连单独用 `deepseek` provider，并放在 Codex 0.173+ 的 profile 文件 `~/.codex/deepseek.config.toml`：

```toml
model_provider = "deepseek"
model = "deepseek-v4-pro"
model_reasoning_effort = "max"
```

之后 `codex --profile deepseek` 走直连，默认会话走 WorkBuddy。桥已实测 `deepseek-v4.1-flash` 返回 200，不需要改模型名。

## Codex 里的 MCP：为什么只有资源、没有工具

Codex（实测 0.171.0-alpha.13.2）把每个 MCP 服务器打包成一个 `type: "namespace"` 的嵌套工具下发，模型调用时走「命名空间索引 + 子工具名」的内部结构。第三方桥通过 chat 协议只能回传一个扁平函数名，Codex 解析不了，会回 `unsupported call`。

所以本服务器在检测到客户端是 Codex 时：

- **不暴露 tools**，避免模型去调一个必然失败的命名空间；
- **暴露 resources**，用 Codex 自带的 `read_mcp_resource` 读取：
  - `workbuddy://status`
  - `workbuddy://credits`
  - `workbuddy://checkin`
  - `workbuddy://models`

其他 MCP 客户端（Claude Desktop、Cursor 等能正确展开工具的）仍然能看到 6 个工具：`workbuddy_status`、`workbuddy_credits`、`workbuddy_checkin_status`、`workbuddy_checkin_claim`、`workbuddy_accounts`、`workbuddy_models`。

## 目录结构

```
.codex-plugin/plugin.json        Codex 插件清单
.agents/plugins/marketplace.json 插件市场清单（仓库根即市场根）
skills/workbuddy-setup/          安装与排障 Skill
src/server.mjs                   本地桥：路由、SSE、账号池、签到
src/translate.mjs                Responses ⇄ chat 翻译（含 namespace 展开）
src/upstream.mjs                 上游请求与身份头
src/pool.mjs                     账号池：选号、冷却、续期、失败分类
src/checkin.mjs                  签到查询与领取
src/credits.mjs                  余额查询与格式化
src/catalog.mjs                  模型目录生成
src/install.mjs                  一键写 Codex 配置
src/config-write.mjs             config.toml 安全改写（备份、去重、保留注释）
src/doctor.mjs                   自检
src/mcp.mjs                      MCP stdio 服务器（薄客户端，全部转发给桥）
src/settings.mjs                 打开账号管理页（必要时拉起桥）
src/settings.html                账号管理页前端
src/cli.mjs                      命令行入口
test/                            单测（translate / pool / config-write）
```

## 已知限制

- **Windows only**（实测环境）。macOS 的路径、凭据存储、启动项都没适配。
- **依赖桌面端登录态**。WorkBuddy 改加密方式或接口路径，桥就要跟着改。
- **Codex 的 MCP 工具在会话里不可直接调用**，只能读资源（原因见上）。签到领取请用 `ccb checkin --yes`。
- **Codex 设置页不能由插件扩展**。账号管理页是本地桥提供的独立页面（`ccb settings` / 桌面快捷方式），不是 Codex 内置设置的一张子页。
- **模型目录会被接管**。`model_catalog_json` 指向本项目的 `ccb-model-catalog.json`；如果你用 cc-switch 之类的工具刷新目录，会覆盖它，重跑 `ccb catalog --apply` 即可。
- **不处理图片输入、reasoning 细节**。Codex 的图片会转成文本占位；上游不返回的 reasoning 不会伪造。
- **单账号串行**。同一个账号的请求是一个接一个发的，没有做并发池。

## 安全边界

- 桥只监听 `localhost`，没有鉴权——本机任何进程都能调。介意的话改 `PORT` 并自己加防火墙规则。
- 登录态只在内存和 `~/.codex/ccb-accounts` 里，不上传任何地方。
- 日志默认不打印 token、不打印对话正文；`CCB_LOG_TOOLS=1` 只打印工具名。
- 签到是唯一会写上游状态的接口，默认关闭，必须显式确认。

## 开发

```powershell
node --test test/          # 18 项单测
node src/doctor.mjs --online
PORT=8800 node src/server.mjs
```

调试环境变量：

- `PORT`：桥端口，默认 8799。
- `CCB_BRIDGE`：MCP 子进程连的桥地址。
- `CCB_LOG_TOOLS=1`：打印每次请求的工具名；`=2` 额外打印第一个 MCP 工具定义。
- `WORKBUDDY_CLIENT_VERSION`：伪装的上游客户端版本，默认 `37.10.3-43`。

## License

MIT，见 [LICENSE](LICENSE)。再次提醒：非官方、风险自负。
