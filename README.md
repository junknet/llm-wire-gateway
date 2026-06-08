# llm-wire-gateway

> One canonical IR, many LLM backends. A wire-protocol gateway that speaks the
> **Anthropic Messages**, **OpenAI Chat Completions**, and **OpenAI Responses** APIs on
> the front, and routes every request to a **GPT** (Codex / OpenAI-compatible) or
> **Gemini** backend on the back — translating each vendor's streaming wire format both
> ways, losslessly, including tool calls, reasoning/thinking, and images.

一个网关，前面同时讲三种主流 LLM API 协议，后面把请求路由到 GPT 或 Gemini 后端，双向翻译流式
报文（含工具调用、思考、图片）。前端协议随便用，后端只走 GPT / Gemini。

---

## 它解决什么

不同 agent 工具（Claude Code、Codex CLP、各类 OpenAI 兼容客户端）各说各的协议；不同 LLM 后端
（ChatGPT/Codex、Gemini）又各有各的 wire 格式。本网关用 **Anthropic Messages 格式作为统一中间
表示（canonical IR）**：

```
  ┌── 入口协议 (ingress) ──┐        ┌─ 统一 IR ─┐        ┌── 出口后端 (egress) ──┐
  │  POST /v1/messages     │        │           │        │  Codex (ChatGPT)       │
  │  POST /v1/chat/...     │ ─────► │ Anthropic │ ─────► │  OpenAI / 兼容端点     │
  │  POST /v1/responses    │ decode │ canonical │ encode │  Gemini (Antigravity)  │
  └────────────────────────┘        └───────────┘        │  Gemini (OpenAI 兼容)  │
                                                          └────────────────────────┘
```

- **入口**：三种协议都支持，客户端用哪种都行。
- **出口**：只有 GPT 和 Gemini。**没有 Anthropic/Claude 出口** —— 即使客户端用 Anthropic 协议
  发请求，也会被翻译并路由到 GPT 或 Gemini。

类比 LLVM：Anthropic 格式 = IR，各后端 provider = codegen target，`buildRequest` = lower，
`parseStream` = lift 回 IR。

---

## 快速开始

需要 [Bun](https://bun.sh)。

```bash
bun install
cp .env.example .env      # 按需填后端凭据（见下）
bun start                 # 默认监听 :8085
```

冒烟测试：

```bash
# 列出后端聚合的真实模型目录
curl localhost:8085/v1/models

# Anthropic 协议入站 → Gemini 出站
curl localhost:8085/v1/messages -H 'content-type: application/json' -d '{
  "model": "gemini-3-flash",
  "max_tokens": 64,
  "messages": [{"role":"user","content":"hello"}]
}'
```

---

## 端点 (ingress)

| 端点 | 协议 | 出站流 |
|---|---|---|
| `POST /v1/messages` | Anthropic Messages | Anthropic SSE |
| `POST /v1/chat/completions` | OpenAI Chat Completions | OpenAI SSE（或非流式 JSON） |
| `POST /v1/responses` | OpenAI Responses | Responses SSE |
| `GET /v1/models` | — | 聚合各后端的真实模型目录 |

---

## 后端 (egress) 与凭据

后端按「请求里的 model id + 本地检测到的凭据 + `CLAUDE_CODE_USE_*` 开关」自动选择。

| 后端 | 怎么启用 | 凭据来源 |
|---|---|---|
| **Codex（ChatGPT 订阅）** | 用 Codex CLI 登录 | `~/.codex/auth.json`（OAuth，自动刷新） |
| **OpenAI / 兼容端点** | `model` 含 `gpt-`/`o1-`/`o3-`，或设 `CLAUDE_CODE_USE_OPENAI=1` | `OPENAI_API_KEY`（+ 可选 `OPENAI_BASE_URL`） |
| **Gemini（直连 OpenAI 兼容）** | `CLAUDE_CODE_USE_GEMINI=1` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| **Gemini（Antigravity / CloudCode）** | `model` 含 `gemini`，或 `CLAUDE_CODE_USE_ANTIGRAVITY=1` | `~/.gemini/oauth_creds.json` + 见下「Antigravity」 |

全部环境变量见 [`.env.example`](./.env.example)。

### Antigravity 出口的额外条件

Antigravity 后端刷新 token 时，需要当初签发 `~/.gemini/oauth_creds.json` 的 **OAuth 客户端身份**
（`client_id` + `client_secret`）。这是 Antigravity 产品的客户端身份、不是你的密钥，本仓库**不内置**。
要启用该出口，需自行提供：

```bash
export ANTIGRAVITY_CLIENT_ID=...
export ANTIGRAVITY_CLIENT_SECRET=...
```

未提供时，仅 Antigravity 出口在被调用时 Fail Fast，**codex / openai-compat / 直连 gemini 不受影响**。

---

## 接入 Claude Code

Claude Code 认 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` 两个环境变量。把它指向本网关即可——
请求会以 Anthropic 协议入站，被翻译并路由到 GPT 或 Gemini 出口。

```bash
export ANTHROPIC_BASE_URL=http://localhost:8085
export ANTHROPIC_API_KEY=sk-noop        # 网关不校验，占位即可
claude
```

**条件**（必须满足其一，否则因无可用出口返回 `No provider found`）：

- 走 **GPT**：本机已用 Codex CLI 登录（存在 `~/.codex/auth.json`），或设了 `OPENAI_API_KEY`。
  Claude Code 默认发的 `claude-*` 模型会被自动路由到 Codex 出口。
- 走 **Gemini**：设 `CLAUDE_CODE_USE_ANTIGRAVITY=1`（配 Antigravity 凭据）或 `CLAUDE_CODE_USE_GEMINI=1`
  （配 `GEMINI_API_KEY`）。也可用 `GATEWAY_MODEL_OVERRIDE=gemini-3-flash` 把所有请求钉到某个后端模型。

> Claude Code 发的 `claude-*` 模型 id 只是个标签；没有 Claude 出口，它只决定「翻译成什么」，
> 实际后端由上面的凭据/开关决定。

---

## 接入 Codex / OpenAI 兼容客户端

- **Codex CLI**（Responses 协议）：把客户端的 base_url 指向 `http://localhost:8085`，命中 `/v1/responses`。
- **任意 OpenAI 兼容客户端**（Chat Completions）：base_url 指向 `http://localhost:8085/v1`，命中
  `/v1/chat/completions`。

---

## 配置速查

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_GATEWAY_PORT` | `8085` | 监听端口 |
| `GATEWAY_MODEL_OVERRIDE` | — | 把每个请求钉到某个后端模型，忽略客户端传的 model |
| `CLAUDE_CODE_USE_ANTIGRAVITY` | — | 强制走 Antigravity/Gemini |
| `CLAUDE_CODE_USE_GEMINI` | — | 强制走直连 Gemini（OpenAI 兼容） |
| `CLAUDE_CODE_USE_OPENAI` / `_OPENAI_COMPAT` | — | 强制走 OpenAI / 兼容端点 |
| `AGENT_GATEWAY_DEVLOG` | `off` | 设为 `1` 落全量流量 NDJSON（默认关闭） |
| `AGENT_GATEWAY_LOG_DIR` | `<tmpdir>/llm-wire-gateway-logs` | devlog 输出目录 |

完整列表见 [`.env.example`](./.env.example)。

---

## 开发

```bash
bun test            # 单元（wire 契约）+ E2E（有凭据才跑对应后端，否则跳过）
bun run dev         # --watch 热重载
```

可选：入站图片会在转发前自动压缩（≤2048px，JPEG q80，仅当更小才采用）。需要 `magick`
(ImageMagick) 在 PATH 上；没有则原图透传，绝不因此报错。

## License

MIT
