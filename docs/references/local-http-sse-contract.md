# 本地 HTTP / SSE 接口契约清单

本文是渲染层（`src/lib/transport/`、`src/lib/api/`）与主进程本地服务（`electron/main/server/`）之间的正式接口契约。所有字段、HTTP 状态码、错误码与 SSE 事件均按此执行。

Base URL：`http://localhost:<serverPort>`，`serverPort` 由主进程 `initServer()` 分配并写入 `window.app.serverPort`，缺省 8089。

---

## 1. 统一错误协议

所有 JSON 路由（聊天与辅助生成）在请求失败时返回：

```json
{
	"error": "human readable message",
	"code": "INVALID_REQUEST",
	"details": [{ "path": "temperature", "message": "Too big: expected number to be <=2" }]
}
```

- `error` 始终为字符串，保持旧调用方兼容。
- `code` 为稳定机器码，渲染层据此分支。
- `details` 仅在请求体校验失败时出现。

| code                | HTTP | 含义                         |
| ------------------- | ---- | ---------------------------- |
| `INVALID_JSON`      | 400  | 请求体不是合法 JSON          |
| `INVALID_REQUEST`   | 400  | 字段缺失、类型错误或数值越界 |
| `UPSTREAM_ERROR`    | 500  | 上游模型/Provider 调用失败   |
| `GENERATION_FAILED` | 500  | 辅助生成模型调用失败         |
| `PARSE_FAILED`      | 500  | 模型返回内容无法解析         |
| `CONFIG_ERROR`      | 500  | 读取代码代理配置失败         |

SSO 路由返回 HTML 成功/失败页，不使用 JSON 错误体。

---

## 2. 聊天路由

### 2.1 通用请求体

`POST /chat/302ai`、`POST /chat/openai`、`POST /chat/anthropic`、`POST /chat/gemini`、`POST /chat/302ai-code-agent` 共用：

```ts
{
  messages: UIMessage[];          // 必填，1..1000 条，每条含 role 与 parts/content
  threadId: string;               // 必填，1..256 字符
  model?: string;                 // 缺省按 provider 取默认模型
  baseUrl?: string;
  apiKey?: string;
  temperature?: number;           // 0..2
  topP?: number;                  // 0..1
  maxTokens?: number;             // 正整数，<=1_000_000
  frequencyPenalty?: number;      // -2..2
  presencePenalty?: number;       // -2..2
  isThinkingActive?: boolean;
  isOnlineSearchActive?: boolean;
  isOCRActive?: boolean;
  isMCPActive?: boolean;
  mcpServerIds?: string[];        // <=64
  autoParseUrl?: boolean;
  searchProvider?: "search1api" | "tavily" | "exa" | "bochaai";
  speedOptions?: { enabled: boolean; speed: "slow" | "normal" | "fast" };
  systemPrompt?: string;
  contextSummary?: string;
  compressedMessageCount?: number; // 0..100000
  reasoningEffort?: "off" | "low" | "medium" | "high" | "max";

  // 代码代理
  sessionId?: string;
  sandboxName?: string;
  autoDeploy?: boolean;
  skills?: Array<{ name: string; isBuiltin?: boolean; forceUse?: boolean; content?: string }>;
  isCreateSkillMode?: boolean;
  inPlanMode?: boolean;
  inTaskOrchestrationMode?: boolean;
  workspacePath?: string;
  thinkingBudget?: "off" | "low" | "medium" | "high" | "max";
  vibeMode?: "remote" | "local" | "cloud";
  agentType?: number;             // 0..1000
}
```

默认模型：302.AI / OpenAI → `gpt-4o`；Anthropic → `claude-sonnet-4-20250514`；Gemini → `gemini-2.0-flash-exp`；代码代理 → `claude-sonnet-4-5-20250929`。

302.AI 的 Claude 模型自动走原生 Anthropic 协议，其余模型走 OpenAI 兼容协议；`autoParseUrl` / `isThinkingActive` / `isOnlineSearchActive` / `isOCRActive` / `reasoningEffort` 会映射为 302 provider options。

### 2.2 成功响应（流式）

```
HTTP/1.1 200 OK
content-type: text/event-stream
x-vercel-ai-ui-message-stream: v1
```

事件序列（AI SDK UI Message Stream）：

| 事件                                                    | 关键字段                                      |
| ------------------------------------------------------- | --------------------------------------------- |
| `start`                                                 | `messageId?`, `messageMetadata?`              |
| `start-step` / `finish-step`                            | —                                             |
| `text-start`                                            | `id`                                          |
| `text-delta`                                            | `id`, `delta`                                 |
| `text-end`                                              | `id`                                          |
| `reasoning-start` / `reasoning-delta` / `reasoning-end` | `id`, `delta?`                                |
| `tool-input-start`                                      | `toolCallId`, `toolName`                      |
| `tool-input-delta`                                      | `toolCallId`, `inputTextDelta`                |
| `tool-input-available`                                  | `toolCallId`, `toolName`, `input`             |
| `tool-output-available`                                 | `toolCallId`, `output`                        |
| `message-metadata`                                      | `messageMetadata?` 或 `metadata?`（代码代理） |
| `error`                                                 | `errorText`                                   |
| `finish`                                                | `finishReason?`, `messageMetadata?`           |

流以最多一个 `data: [DONE]` 结束。代码代理流在客户端断开时会中止上游请求。

### 2.3 非流式模型分支

图片生成等不支持流式的模型（如 `dall-e-3`、`*-image-*`）仍返回 SSE，但内容由 `generateText` 生成后一次性写入 `text-delta`；生成失败时返回 `finishReason: "error"` 事件与错误文本。

### 2.4 代码代理错误事件

上游非 2xx 时，`/chat/302ai-code-agent` 返回 HTTP 200 SSE：

```
data: {"type":"error","errorText":"<redacted upstream message>"}
data: {"type":"finish","finishReason":"error"}
```

---

## 3. 辅助生成路由

### 3.1 `POST /generate-title`

```ts
{
  messages: UIMessage[];      // 必填，1..1000
  model: string;              // 必填
  providerType: "302ai" | "openai" | "anthropic" | "gemini";
  apiKey?: string;
  baseUrl?: string;
  previousSummary?: string;
  isFirstGeneration?: boolean;
}
```

成功：`{ "title": string, "summary": string }`。

### 3.2 `POST /generate-context-summary`

请求在标题字段基础上增加 `language?: string`，响应：

```json
{ "summary": "..." }
```

模型返回非法 JSON 时按历史行为回退为去除思考标签后的原文（最多 500 字符）。

### 3.3 `POST /generate-suggestions`

```ts
{
  messages: UIMessage[];
  model: string;
  providerType: "302ai" | "openai" | "anthropic" | "gemini";
  apiKey?: string;
  baseUrl?: string;
  language?: string;
  count?: number;             // 1..20，缺省 3
}
```

成功：`{ "suggestions": string[] }`。非法 JSON 返回 500 `PARSE_FAILED`；非数组返回 500 `PARSE_FAILED`（`Invalid suggestions format`）。

### 3.4 `POST /decompose-tasks`

```ts
{
  requirement: string;        // 必填，1..200000
  model: string;
  providerType: "302ai" | "openai" | "anthropic" | "gemini";
  apiKey?: string;
  baseUrl?: string;
  count?: number;             // 1..20，缺省 3
}
```

成功：

```json
{ "tasks": [{ "id": "1", "content": "..." }] }
```

非法响应返回 500 `PARSE_FAILED`；模型调用失败返回 500 `GENERATION_FAILED`。

---

## 4. SSO 路由

### 4.1 `GET /sso/callback/:lang?apikey=...&uid=...&username=...`

- `lang`：`zh` | `en`，其他值按 `zh` 渲染。
- 有非空 `apikey`：调用 `ssoService.handleSsoCallbackFromServer`，返回成功 HTML。
- 缺失/空白/超长（>4096）`apikey`：返回失败 HTML。

### 4.2 `GET /sso/callback?lang=...&apikey=...`

兼容历史格式，并处理畸形 `?lang=zh?apikey=xxx`（第二个 `?` 被当作查询值的一部分）：
解析出 `apikey` 后把 `lang` 截断为 `zh`。

---

## 5. 渲染层调用约定

- `DynamicChatTransport` 统一为聊天 SSE 添加 `x-vercel-ai-ui-message-stream` 消费逻辑，并按 `threadId` 隔离 `message-metadata` / `error` 结果元数据。
- `src/lib/api/*` 使用 `src/lib/api/request.ts`：
    - 统一解析 `{error, code}`；
    - 合并调用方 `AbortSignal` 与超时；
    - 任务拆解使用最多 3 次、指数退避的 POST 重试；
    - 4xx 不触发 `withGenerationFallback`，中止信号永不触发降级。
- 请求体字段必须与服务端 Schema 保持一致；新增字段需同时更新 `electron/main/server/validation.ts` 与本文档。
