# 本地 AI 路由服务架构与离线测试说明

本文说明主进程内置 Hono 服务（`electron/main/server/`）在模块化重构后的目录职责、请求/流式数据流、协议兼容约束、已修复缺陷，以及完全离线的 Vitest 测试体系。

## 1. 目录职责

```
electron/main/server/
├── router.ts                     # 服务装配入口：createApp() / app / initServer()
├── types.ts                      # 对外请求体与辅助路由请求类型（RouterRequestBody 等）
├── constant.ts                   # 模型端点、占位 API Key、UI Message Stream 响应头
├── validation.ts                 # 严格运行时 Schema、参数规范化、统一错误协议
├── redact.ts                     # 兼容门面：再导出 electron/main/utils/redact.ts
├── utils.ts                      # 消息转换、上下文压缩、附件上传、流式工具再导出
├── citations-processor.ts        # 302.AI 引用（citations）拦截与 SSE 改写
├── claude-code-processor.ts      # 302.AI Claude Code SSE → AI SDK UIMessageStream
├── providers/
│   ├── model-factory.ts          # Provider 客户端创建、302.AI Claude/通用协议分流、采样参数映射
│   └── base-url.ts               # 302.AI 配置化 Base URL 解析
├── streaming/
│   ├── sse.ts                    # sendStreamError / 安全 enqueue-close / 非流式 UI 流生成器
│   ├── continuation.ts           # dedupeOverlap / generateTextWithContinuation
│   └── chunking.ts               # smoothStream 分片与速度延迟
├── chat/
│   ├── shared.ts                 # 聊天共享流水线：模板解析→压缩→转换→MCP→流式/非流式响应
│   └── routes.ts                 # 5 条聊天路由（含 302ai-code-agent）
├── auxiliary/
│   ├── prompts.ts                # 标题/摘要/建议/任务拆解 Prompt
│   ├── parsers.ts                # 思考标签、Markdown 代码块、JSON 容错解析
│   └── routes.ts                 # 4 条辅助生成路由
├── sso/
│   └── routes.ts                 # /sso/callback/:lang 与历史 /sso/callback
└── __tests__/                    # 完全离线的单元测试与 Hono 路由级集成测试
```

`router.ts` 只负责注册三组路由并导出 `createApp`、`app` 与 `initServer`。所有原 HTTP 路径、请求体字段、JSON 响应与 SSE 事件协议保持不变。

## 2. 核心数据流

### 2.1 聊天路由（`/chat/302ai|openai|anthropic|gemini`）

1. `handleStandardChat` 解析并校验 JSON 请求体（`messages` 必须是非空对象数组）。
2. `resolveProviderBaseUrl` 解析端点；302.AI 未显式传 `baseUrl` 时读取用户配置。
3. `createChatLanguageModel` 创建 Provider 模型：
    - `302ai` + Claude 模型 → `createAnthropic` 原生 `/v1/messages`；
    - `302ai` + 其他模型 → `createAI302` + `createCitationsFetch`（注入 provider options 并追加引用）；
    - `openai` / `anthropic` / `gemini` → 对应官方 SDK。
4. `wrapWithReasoningMiddleware` 统一提取 `think` / `thinking` 标签。
5. `prepareChatRequest` 执行共享消息流水线：
   模板变量解析 → 上下文压缩注入 → 反馈注解 → `convertToModelMessages` → 空消息过滤；MCP 工具并行加载且失败不阻塞聊天。
6. `applySamplingParams` 将 `temperature` / `topP` / `maxTokens`（→ `maxOutputTokens`）/ `frequencyPenalty` / `presencePenalty` 映射到 AI SDK 配置。
7. 流式模型使用 `ToolLoopAgent` + `toUIMessageStream`；非流式模型（图片生成等）使用 `generateText` 并包装为 UI Message Stream。

    302.AI 的 `providerOptions` 映射在 `buildProvider302Options`：

| 请求字段                    | 上游 provider option                  |
| --------------------------- | ------------------------------------- |
| `autoParseUrl`              | `file-parse: true`                    |
| `isThinkingActive`          | `fusion: true`                        |
| `isOnlineSearchActive`      | `web-search: true` + `search-service` |
| `isOCRActive`               | `ocr_model: "gpt-4o-mini"`            |
| `reasoningEffort !== "off"` | `reasoning_effort`                    |

### 2.2 `/chat/302ai-code-agent`

1. 立即向客户端写入 `start` 事件（含 `messageId` 与 metadata），实现乐观 UI。
2. 上传附件（失败返回 SSE 错误并安全关闭）。
3. 通过 `createClaudeCodeFetch` 请求 302.AI `/chat/completions`，由 `ClaudeCodeProcessor` 将 Anthropic SSE / OpenAI chunk 转为 UI Message Stream。
4. 客户端断开时 `ReadableStream.cancel()` 会 `abort()` 上游请求并取消 reader。

### 2.3 辅助路由

`/generate-title`、`/generate-context-summary`、`/generate-suggestions`、`/decompose-tasks` 共享：

- `createAuxiliaryLanguageModel`（302.AI 非 Claude 使用 OpenAI-compatible 客户端）；
- `generateTextWithContinuation`（`max_tokens` 截断自动续写并去除重叠）；
- 容错解析：剥离思考标签与 Markdown 代码块，非法 JSON 分别返回既有 500 错误或按历史行为使用原文兜底。

### 2.4 SSE 协议

聊天响应头固定包含：

```
x-vercel-ai-ui-message-stream: v1
content-type: text/event-stream
```

事件序列保持 AI SDK 约定：`start` → `text-start` / `text-delta` / `text-end` / `finish`，必要时包含 `reasoning-*`、`tool-input-*`、`tool-output-available`，结尾最多一个 `data: [DONE]`。

## 3. 运行时校验与统一错误协议

`electron/main/server/validation.ts` 使用仓库已有的 `zod` 为所有 JSON 路由定义严格 Schema：

- 聊天：`messages` 非空、`threadId` 必填、采样参数范围（`temperature 0..2`、`topP 0..1`、`maxTokens` 正整数）、MCP/Skill/枚举字段类型。
- 辅助生成：`providerType`、`model`、`requirement` 必填，`count` 限制在 `1..20`。
- SSO：查询参数长度限制与安全降级。
- 统一失败响应：

```json
{
	"error": "Invalid request body",
	"code": "INVALID_REQUEST",
	"details": [{ "path": "temperature", "message": "Too big..." }]
}
```

错误码：`INVALID_JSON`、`INVALID_REQUEST`、`UPSTREAM_ERROR`、`GENERATION_FAILED`、`PARSE_FAILED`、`CONFIG_ERROR`。完整契约见
[`local-http-sse-contract.md`](./local-http-sse-contract.md)。

## 4. 已修复的关键缺陷

| 位置                                         | 问题                                                                                                | 修复                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `src/lib/stores/chat-state.svelte.ts`        | 未知/空 Provider 默认返回 `/chat/302`，服务端无此路由，必然 404                                     | 默认回退到 `/chat/302ai`                                        |
| 原 `router.ts`（现 `chat/routes.ts`）        | `Router request params` 直接打印 `apiKey`；code-agent 打印请求体、响应头与错误体                    | 统一经 `redact.ts` 脱敏，仅保留 provider/model/掩码/存在性      |
| `streaming/sse.ts`                           | `sendStreamError` 与生成器可能重复 `enqueue`/`close`，客户端断连时抛 `Controller is already closed` | WeakMap 记录关闭状态，`safeEnqueue`/`safeClose` 幂等            |
| `streaming/sse.ts`                           | 客户端取消后生成器仍继续写入                                                                        | `cancel()` 设置标记，所有写入前检查 aborted/cancelled           |
| `chat/routes.ts`                             | code-agent 手工管理 `streamClosed`，异常路径可能双关闭，且没有取消上游                              | `createStreamWriter` + `cancel()` 中止 `AbortController`/reader |
| `citations-processor.ts`                     | 拦截流未处理 `cancel`，pump Promise 异常可能未捕获，引用只取首个 chunk                              | 完整错误/关闭保护；引用聚合去重后按 `- [n] url` 追加            |
| `claude-code-processor.ts`                   | 上游 `[DONE]` 与本地 finish 各发一次 `[DONE]`                                                       | 抑制上游标记，流结束时恰好发送一次                              |
| `claude-code-processor.ts`                   | `choices[0]`、`data.type`、`result` 非字符串等异常 payload 会抛错                                   | null/类型/边界守卫                                              |
| `claude-code-processor.ts`                   | CRLF SSE 帧与跨 chunk `\r\n` 无法正确切分                                                           | 分帧前统一换行                                                  |
| `claude-code-processor.ts`                   | 客户端断开后 `controller.error/close` 抛错                                                          | cancelled/closed 状态保护并取消 reader                          |
| `streaming/continuation.ts`                  | 最后一轮截断文本未去重，可能产生重复后缀                                                            | 最后一轮同样执行 `dedupeOverlap`                                |
| `providers/model-factory.ts` + `base-url.ts` | 302.AI 辅助路由缺省端点回退到 `api.openai.com`                                                      | 统一回退到用户配置的 302.AI Base URL                            |
| `chat/shared.ts`                             | 模板变量解析失败直接导致整次聊天 500                                                                | 记录告警并回退原始消息                                          |
| `auxiliary/routes.ts`                        | 非法 JSON / 缺少 model / 缺少 requirement 时行为不明确                                              | 返回 400，并保持既有 500 错误语义                               |
| `sso/routes.ts`                              | 畸形 `?lang=zh?apikey=xxx` 与 SSO 服务异常可能中断回调                                              | 统一 `extractLangAndApiKey`，回调服务异常只记录日志             |
| `chat/shared.ts`                             | 上游可能拒绝的空 assistant/user 消息                                                                | 转换后过滤 null/空内容（tool 消息保留 `tool_call_id`）          |

## 5. 全链路通信治理（渲染层 → 主进程 → 本地服务）

- `electron/main/utils/redact.ts` 成为主进程共享脱敏实现；本地服务、代理、MCP、SSO、上游 API 客户端共用。
- `src/lib/api/request.ts` 统一渲染层请求：合并 `AbortSignal` + 超时、解析 `{error, code}`、可中止重试/退避。
- `DynamicChatTransport`：
    - 结果元数据按 `threadId` 隔离并通过 `consumePendingResultMetadata(threadId)` 消费，避免并发流竞争；
    - abort 监听在流结束时移除，关闭/enqueue 均幂等；
    - 上游 `error` 事件转为 `deployError` 元数据后不再进入聊天正文。
- `FChatTransport`：支持 HF 与 HF 工厂两种形式，请求前检查中止信号，校验 handler 返回 ReadableStream。
- 主进程 `proxy-helper`：无效代理配置降级直连、复用缓存 ProxyAgent、日志 URL 脱敏。
- `McpService`：连接/工具发现 30s 超时、失败关闭并移除客户端、单 Server 失败不影响其他 Server。
- `SsoService`：重复等待会结算旧 Promise、取消会结算等待者、空 Key 忽略、超时清理完整。
- 主进程 API 客户端：`code-agent`、`ai-applications`、`cloud-mode` 增加可选 `AbortSignal`，并脱敏响应/错误日志。

## 6. 离线测试体系

### 6.1 运行方式

```bash
pnpm test          # vitest run
pnpm test:unit     # watch 模式
```

测试使用独立的 `vitest.config.ts`（Node 环境 + `@shared`/`@electron`/`$lib` 别名），不加载 SvelteKit 插件。

### 6.2 隔离策略（零真实外网请求）

- Provider SDK 模块（`@ai-sdk/openai`、`@ai-sdk/anthropic`、`@ai-sdk/google`、`@ai-sdk/openai-compatible`、`@302ai/ai-sdk`）被替换为记录调用的假实现。
- `ai` 模块仅替换 `generateText` 与 `ToolLoopAgent`，保留真实的 `convertToModelMessages`、`createUIMessageStreamResponse` 等协议实现。
- 主进程依赖通过 `vi.mock` 注入：`storageService`、`mcpService`、`chatParametersService`、`codeAgentService`、`providerStorage`、`ssoService`、`createProxyFetch`、`batchUploadFile`。
- `@shared/logger` 在集成测试中被替换为内存捕获器，用于断言日志不包含明文凭据。
- 所有上游 HTTP 均为内存 `Response` / `ReadableStream`，不会访问网络。

### 6.3 测试覆盖

| 文件                                               | 覆盖范围                                                                                                                                                                      |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `__tests__/routes.test.ts`                         | 5 条聊天路由的参数映射、302.AI Claude/通用分流、MCP 容错、非流式分支、流错误、code-agent 转发与错误流；4 条辅助路由的解析与兜底；SSO 路径/畸形查询/失败页；日志脱敏；SSE 协议 |
| `__tests__/continuation.test.ts`                   | `dedupeOverlap` 无重叠/部分重叠/空文本；续写轮次、空输出、最大轮次、最后一轮去重                                                                                              |
| `__tests__/utils.test.ts`                          | 消息转换（文本/图片/文件/ZIP/工具调用/工具结果）、Prompt 注入、上下文压缩、SSE 关闭幂等与取消                                                                                 |
| `__tests__/processors.test.ts`                     | `ClaudeCodeProcessor` 跨 chunk 文本/思考/工具调用、OpenAI 兼容流、异常 payload、`[DONE]` 唯一性；`CitationsProcessor` 去重追加、错误 payload                                  |
| `__tests__/redact.test.ts`                         | 对象/数组/循环引用/Error/Headers/URL 查询参数的凭据脱敏                                                                                                                       |
| `__tests__/cross-process-contract.test.ts`         | 渲染层 Transport/生成 API → Hono `app.request` → Mock 上游/MCP：请求头体、SSE、工具注入、错误码、流中断、日志脱敏                                                             |
| `src/lib/api/request.test.ts`                      | 统一错误解析、超时/中止信号合并、重试与中止穿透                                                                                                                               |
| `src/lib/api/generation-fallback.test.ts`          | 降级模型选择、同模型放弃、400 不降级、中止优先、延迟期间中止                                                                                                                  |
| `src/lib/api/generation-clients.test.ts`           | 标题/摘要/建议/任务拆解请求体、降级、中止、非法响应兜底、POST 重试                                                                                                            |
| `src/lib/api/models.test.ts`                       | 模型端点/鉴权头、Gemini URL 编码、脏数据过滤、部分失败聚合、中止                                                                                                              |
| `src/lib/api/302-mcp-servers.test.ts`              | MCP 列表解析、`code !== 0`、畸形 payload、中止、URL 构建                                                                                                                      |
| `src/lib/transport/dynamic-chat-transport.test.ts` | SSE 透传、metadata/error 捕获、按 thread 隔离、abort 清理                                                                                                                     |
| `src/lib/transport/f-chat-transport.test.ts`       | handler/工厂解析、headers/body 合并、预中止、非法流返回                                                                                                                       |
| `electron/main/utils/proxy-helper.test.ts`         | 无效代理降级、缓存、localhost 绕过、代理转发、日志脱敏                                                                                                                        |
| `electron/main/services/mcp-service/index.test.ts` | 连接/工具超时、工具 Schema 序列化、单 Server 隔离、关闭清理、日志脱敏                                                                                                         |
| `electron/main/services/sso-service/index.test.ts` | 登录 URL、回调、空 Key、重复等待、取消、超时                                                                                                                                  |
| `electron/main/apis/code-agent.test.ts`            | 上传请求超时/中止、响应校验                                                                                                                                                   |
| `electron/main/apis/ai-applications.test.ts`       | 用户信息/工具列表/详情校验、中止、凭据日志脱敏                                                                                                                                |
| `electron/main/apis/cloud-mode.test.ts`            | 请求校验、中止透传、健康检查响应校验                                                                                                                                          |
| `__tests__/test-helpers.ts`                        | 测试用 UI 消息、SSE 流、SSE 解析工具（非测试文件）                                                                                                                            |
