# codex-connect-workbuddy

把本机已登录的 **WorkBuddy** 模型接入 **Codex**（OpenAI Codex CLI / 桌面端）。

> **非官方项目。** 用的是 WorkBuddy 桌面客户端自己的接口，不是它对外发布的 API。
> 上游随时可能收紧限制导致本工具失效，账号风险由使用者自行承担。
> 本项目不提供账号、不共享凭据、不绕过计费——每次调用消耗的是**你自己账号**的额度。

## 现在能做什么

- 在 Codex 里用 WorkBuddy 的模型对话，流式输出、工具调用都通
- 只读读取桌面端的登录态，桌面端 auth 文件永不被改写
- 支持新版桌面端的 AES-256-GCM 加密凭据（字段密钥向 App 自身索取，不内置任何密钥）
- 生成 Codex 的模型目录：58 个模型连同积分倍率、上下文窗口、图片能力一起进选择器
- 查积分余额（只读，7 个套餐明细 + 总余额 + 最近到期时间）

## 还没做（路线图）

| 能力 | 状态 |
|---|---|
| 模型目录 + 积分倍率（写 `model_catalog_json`） | ✅ 已完成 |
| 积分余额查询 | ✅ 已完成 |
| 多账号池 / 失败自动换号 | 计划中 |
| 每日签到（写操作，需显式开关） | 计划中 |
| Codex 插件壳（`.codex-plugin` + 市场条目） | 骨架中 |

## 原理

```
Codex  ──POST /v1/responses──▶  本地桥（127.0.0.1，仅回环）
                                    │  1. 读并解密 WorkBuddy 登录态
                                    │  2. Responses 请求 → chat 请求
                                    ▼
                              WorkBuddy /v2/chat/completions（SSE）
                                    │
                                    ▼
                              chat 增量 → Responses 事件序列
```

Codex 只说 Responses 协议，而且**严格按事件名推进状态机**：少发一个
`response.completed`，它会认为流断了并重试五次。桥接层做的就是把这套事件序列补齐。

## 跑起来

需要 Node 22.19+。

```powershell
# 1. 起桥
$env:PORT = 8799
node src/server.mjs

# 2. 让 Codex 认这个 provider（写进 ~/.codex/config.toml）
#    base_url 一定用 localhost，不要用 127.0.0.1
```

```toml
[model_providers.workbuddy]
name = "workbuddy"
base_url = "http://localhost:8799/v1"
wire_api = "responses"
requires_openai_auth = false
```

```powershell
# 3. 用 profile 调用（新版 Codex 要求 profile 单独成文件）
#    ~/.codex/workbuddy.config.toml:
#      model = "auto"
#      model_provider = "workbuddy"
codex exec --profile workbuddy "你好"
```

自检：

```powershell
curl http://localhost:8799/health
```

## 模型目录（倍率进选择器）

Codex 的模型选择器**不读** provider 的 `/v1/models`（实测它只发 `POST /v1/responses`），
它读 `config.toml` 里 `model_catalog_json` 指向的那份文件。所以倍率要出现在选择器里，
只能自己生成目录：

```powershell
node src/catalog.mjs          # 预览：列出上游模型和倍率
node src/catalog.mjs --write  # 只落盘到 ~/.codex/ccb-model-catalog.json
node src/catalog.mjs --apply  # 落盘并改 config.toml（自动备份）
```

生成后的显示名形如 `GLM-5.4 x0.69`、`快速 x0.15`，同时把 `context_window`、
`max_context_window`、`input_modalities`（有图能力才开 image）按上游声明写对。

切换时会**保留原目录里其它 provider 的条目**（例如你另一个 DeepSeek 配置），
不会因为这一次切换把它顶掉。想还原就改回备份的 `config.toml.bak-*`。

## 积分余额

```powershell
node src/credits.mjs          # 命令行直接看
curl http://localhost:8799/credits   # 服务在跑时走接口
```

输出各套餐的剩余/总量与周期结束时间，外加一行总览（如 `剩余 1967 · 最近到期 2026-12-27`）。

注意上游这条接口是 **POST**，路径同名但用 GET 会返回 404，别被路径迷惑。

## 两个必须知道的坑

1. **地址写 `localhost`，不要写 `127.0.0.1`。**
   Windows 开着系统代理时，Codex 的 HTTP 客户端会把 `127.0.0.1` 的请求也交给代理，
   代理回 `502 Bad Gateway`，表现是"连不上模型"，而桥接日志里一条请求都没有。
   `localhost` 命中代理例外列表，可以正常直连。

2. **凭据是加密的，解密要问 App 自己。**
   新版桌面端把 token 存成 `{"$wbEncrypted":1,"envelope":...}`，AES-256-GCM，
   密钥是 App 构建期内置的。所以这里不存任何密钥副本，而是用
   `ELECTRON_RUN_AS_NODE=1` 起一次已安装的 App，调它的原生绑定取回 32 字节 secret，
   再 SHA-256 派生。密钥只在内存里，不落盘、不写日志。

## 兼容性

- Windows：已验证（WorkBuddy 5.11.3 + Codex 26.1120）
- macOS / Linux：未验证。凭据路径与 App 可执行文件位置不同，需要自行适配。

## 许可证

MIT。见 [LICENSE](LICENSE)。
