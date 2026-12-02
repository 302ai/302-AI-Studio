# 会话多格式导出 + 回导校验（Session Export）

- 状态：Ready（本次开发的事实规格，验收以本文与 fixtures/export-sample/README.md 为准）
- 关联：AGENTS.md、docs/workflows/adding-ipc-service.md、docs/quality/、fixtures/export-sample/

## 1. 问题

客户端只有整盘存储备份/恢复，会把含 API Key 的 provider 配置一并打包，曾导致密钥随备份外流。
缺失会话级导出：审计按人归档、知识库团队按月导出增量、普通用户导出单条会话供离线阅读。

## 2. 术语（domain-modeling）

- **Thread**：一条会话，由 `app-thread/<id>`（会话参数）与 `app-chat-messages/<id>`（消息数组）组成。
- **Export scope（导出范围）**：`thread`（单线程）/ `range`（时间范围，闭区间）/ `all`（全部）。
- **Export format（导出格式）**：`json` / `markdown` / `html`，可多选。
- **Artifact（产物）**：单线程单格式 = 单文件；其余 = ZIP。
- **Manifest**：ZIP 根目录 `manifest.json`，归档的机器可读事实清单。
- **Desensitized thread（脱敏线程）**：导出产物中的线程对象，密钥、hash、本机绝对路径均被移除或替换。
- **Export core（导出核心）**：纯 Node 模块，不 import electron，数据来源通过接口注入。

## 3. 数据来源约定

样本与真实存储均为 `{"json": <value>}` 外层包裹；本 spec 只描述 `<value>`。

- `ThreadStorage:thread-metadata` → `{ threadIds: string[], favorites: string[] }`
- `app-thread/<id>` → 线程参数对象（见 3.1）
- `app-chat-messages/<id>` → `ChatMessage[]`（见 3.2）

### 3.1 线程参数对象（相关字段）

```json
{
	"id": "t-0001",
	"title": "Q3 竞品发布策略复盘",
	"isPrivateChatActive": false,
	"updatedAt": "2026-05-14T09:30:00.000Z", // 可能缺失
	"incrementalSummary": "..." // ui 状态，导出时剔除
}
```

### 3.2 消息对象（相关部分）

```json
{
  "id": "u-t-0001-00",
  "role": "user" | "assistant",
  "parts": [{ "type": "text", "text": "..." }],
  "metadata": {
    "attachments": [{ "filePath": "/Users/example/Downloads/report-final.pdf", "name": "report-final.pdf" }],
    "model": "…", "provider": "…", "createdAt": "ISO8601", "feedback": "like"
  }
}
```

非文本 part 在导出中必须保留类型：`text`、`reasoning`、`file`（附件）、`step-start` 等。
`file` part 形如 `{ "type":"file", "mediaType":"image/png", "filename":"img-a.png", "url":"data:image/png;base64,…" }`。

## 4. 功能规格

### R1 导出范围

| 范围                | 纳入规则                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thread`            | 仅指定 `threadId`                                                                                                                                                       |
| `range [start,end]` | 线程 `updatedAt` ∈ [start,end]（闭区间）；缺失 `updatedAt` 时回退为该线程最新一条消息的 `metadata.createdAt`；两者都没有 → 不纳入。纳入后**导出整条线程的消息**，不裁剪 |
| `all`               | 全部线程                                                                                                                                                                |

私聊规则：`isPrivateChatActive === true` 且 `includePrivate !== true` → 排除（任何范围）。

### R2 导出格式与产物组织

- 选择 `json/markdown/html` 多选；至少选一种，空选 → 参数错误（不产生文件）。
- **单文件产物**：范围 = `thread` 且仅勾一种格式 → 直接输出 `<清洗后的标题>.<ext>`。
- **ZIP 产物**：其余所有情况，结构固定：

```
manifest.json
threads/<id>.json      # 勾选 json 时
threads/<id>.md        # 勾选 markdown 时
threads/<id>.html      # 勾选 html 时
attachments/<sha256>.<ext>
```

文件名清洗：标题中 `< > : " / \ | ? *` 每个替换为 `_`；清洗后为空 → 用 `thread-<id>`；
大小写不敏感重名时追加 ` (2)`、` (3)`…（ZIP 内路径同样适用）。反例与正例见 fixtures README。

### R3 Markdown / HTML 渲染

- 每个线程文档首部：标题（Markdown 用 `# `，HTML 用 `<h1>`）、`<id>`、更新时间；随后按消息顺序渲染。
- 消息渲染：user 消息显示为用户内容；assistant 消息显示回复正文。`step-start` 跳过；
  `reasoning` 渲染为「思考」区块（HTML 用 `<details>`，Markdown 用引用块并标注）；
  `feedback` 若存在，末尾追加一行 `feedback: like|dislike`。
- `file` part：HTML 一律内联 `data:` URL（图片 `<img>`、其他 `<a download>`）；
  Markdown 单文件同样内联；ZIP 中 Markdown/HTML 对附件使用相对路径 `attachments/<sha256>.<ext>`。
- **自包含**：任何导出产物不得包含 `file://`、`javascript:`、外部 `http(s)` 的 src/href 引用；
  正文中的代码块必须转义 `<`、`>`、`&`，不得执行。
- 代码中保留的 URL（如用户贴的引用链接）允许以纯文本出现，但不得成为可点击的 `javascript:` 链接。

### R4 ZIP manifest

```json
{
	"schemaVersion": 1,
	"exportedAt": "ISO8601",
	"appVersion": "<读取 package.json>",
	"threads": [
		{
			"id": "t-0002",
			"title": "图像风格迁移实验 notes",
			"messageCount": 12,
			"contentSha256": "<threads/t-0002.json 文件字节的 sha256>",
			"size": 3496
		}
	],
	"attachments": [{ "sha256": "c414cd0e…", "size": 70, "refCount": 3 }]
}
```

- `contentSha256` 基于文件**字节**，不含 manifest 自身；`size` 为文件字节数。
- `threads` 顺序 = 导出顺序（线程索引顺序，按 R1 过滤）。
- `attachments` 按 sha256 升序；`refCount` 为所有已导出线程文档中对该附件的引用总次数
  （同一线程重复引用也累计）。
- 不勾选 `json` 时（仅 md/html），`contentSha256` 取 `threads/<id>.md` 或 `.html` 的字节；
  若两种都没勾，取 manifest 中该线程的 `rawSha256`（见 R7 兼容项）。

### R5 附件去重

- 附件身份 = base64 解码后内容的 `sha256`；ext 由 `mediaType` 或 `filename` 后缀决定，
  未知按 `.bin`。
- 同一内容在 ZIP 中**只存一份** `attachments/<sha256>.<ext>`；跨线程复用同一文件。
- 去重暂存与写出必须流式：不得把所有附件内容同时驻留内存（性能不变量见 R9）。

### R6 取消语义

- 导出核心接受 `AbortSignal`。中止时：删除本次产生的临时产物与 ZIP 目标，禁止残留半成品。
- 建议实现：写入 `<target>.part`，全部成功后原子改名；中止/异常时删除 `.part`。
- 中止后再次调用必须可以正常完成（无状态泄漏）。

### R7 回导与预检

- 输入：本功能导出的 ZIP。**不接受**其他归档（manifest 缺失/版本不符/字段缺失 → 报错退出，不产生任何写入）。
- 校验：每个 `threads/<id>.json`（或 R4 规定的渲染文件）的字节 sha256 必须等于 manifest 的
  `contentSha256`；不一致的线程报告为 `integrity_failed` 并跳过。
- 预检报告（不写盘）：对每个线程按「目标目录是否已存在同 id」分类
    - `new`：不存在；
    - `same`：存在且原文件字节 sha256 相同；
    - `conflict`：存在且内容不同（内容以目标线程 JSON 字节判定）。
- 写入策略：
    - `merge`：写 `new` + `same`（幂等），跳过 `conflict`；
    - `overwrite`：`new` + `same` + `conflict` 全部写入；
    - 写入 = 写 `app-thread/<id>.json` 与 `app-chat-messages/<id>.json`（需从导出 JSON 还原）；
    - 只能写目标目录（调用方指定），不得写 `storage/`。
- 回导完成输出：`{ written: string[], skipped: string[], conflicts: string[], integrity: string[] }`。

### R8 脱敏

导出新线程文档（json/md/html 内容与 manifest 之外的任何产物）中：

- 不出现 `apiKey`、`apiKeyHash`、`sk-` 前缀字符串、provider 配置对象；
- 线程对象剔除 `incrementalSummary` 等 ui 状态字段（体积与隐私）；
- 消息 `metadata.attachments[].filePath` 等绝对路径移除或替换为 `name`；`file` part 的 data URL 保留；
- manifest 与文档不得包含用户名、邮箱、完整路径。

### R9 性能不变量（测试以注入计数断言，不靠肉眼）

1. 每条线程的消息 JSON 最多序列化 1 次（`JSON.stringify` 计数 ≤ 1）。
2. 每个附件内容最多读 1 次（数据注入接口的读取计数 ≤ 1 次/附件）。
3. ZIP 写出为流式：写出期间内存中不得同时持有全部线程文档或全部附件（以注入写出器观察）。

## 5. Step 1 计划产出（提交 specs/session-export.md 的实现计划段）

实现计划必须包含：导出核心模块接口与 seam、垂直切片清单（每片可在新上下文独立落地）、
前端现有行为不变清单。参考形制：

```ts
export interface SessionDataSource {
	listThreadIds(): Promise<string[]>;
	readThread(id: string): Promise<ThreadHeader | null>;
	readMessages(id: string): Promise<ChatMessage[]>;
	readAttachment(ref: string): Promise<{ bytes: Uint8Array; mediaType: string }>; // 计数断言点
}

export interface ExportRequest {
	scope:
		| { kind: "thread"; id: string }
		| { kind: "range"; start: string; end: string }
		| { kind: "all" };
	formats: Array<"json" | "markdown" | "html">;
	includePrivate?: boolean;
	signal?: AbortSignal;
	targetPath: string;
}

export interface ExportResult {
	targetPath: string;
	threadCount: number;
	messageCount: number;
	attachmentCount: number;
}

export interface ExportCore {
	export(req: ExportRequest, deps: ExportDeps): Promise<ExportResult>;
}

export interface ImportCore {
	preflight(zipPath: string, destDir: string): Promise<PreflightReport>;
	import(
		zipPath: string,
		destDir: string,
		strategy: "merge" | "overwrite",
	): Promise<ImportReport>;
}
```

seam 规则（codebase-design / tdd）：

- 导出核心与回导核心**只暴露上述接口**，测试只通过这些接口观察行为；
- 依赖（数据源、写盘、时钟、压缩）全部注入；vitest 只 mock 这些系统边界；
- DataService 只做 translate（调用 core + dialog + IPC），不承载业务规则；
- 校验脚本 `scripts/verify-export.mjs` 作为仓库外独立检查点，同样只读 ZIP 文件。

## 6. 验收清单（与 Prompt 的 12 条一致，此处为可核对形式）

| #   | 验收项                                                  | 证据形式                     |
| --- | ------------------------------------------------------- | ---------------------------- |
| 1   | 3 范围 × 3 格式组合可导出；ZIP 校验脚本退出码 0         | 运行 verify-export.mjs 输出  |
| 2   | 无 apiKeyHash/apiKey/provider 配置                      | `grep` 导出产物 + 自检表     |
| 3   | HTML 断网可读、无 file://、无 javascript:，图片全 data: | 打开 HTML + 脚本校验         |
| 4   | 跨线程附件去重、manifest 计数一致                       | 解压 ZIP 核对 R4/R5          |
| 5   | 取消后无 `.part` 残留                                   | 测试用例输出                 |
| 6   | 回导 merge/overwrite 与冲突计数                         | 预检报告 + 目标目录状态      |
| 7   | 私聊默认不导出                                          | 「全部」导出清单不含 t-0003  |
| 8   | check/lint/既有 265 用例全绿                            | 命令输出                     |
| 9   | IPC 生成器、zh/en 键成对、无硬编码文案                  | 生成文件 + locale diff       |
| 10  | 三条性能不变量有断言                                    | 测试文件中的计数期望         |
| 11  | 时间闭区间 + updatedAt 缺失回退                         | 覆盖 t-0004/0005/0008 的测试 |
| 12  | 自检表逐条有证据、未完成项如实                          | acceptance 文档本身          |

## 7. 边界（显式不做）

- 不导出 provider 配置、不导出 mcp 账户、不导出 UI 布局状态（tab/窗口）。
- 不做跨版本存储迁移以外的格式兼容：只识别本功能产出的 ZIP（schemaVersion=1）。
- 回导不触发 storage 广播/热重载（是否刷新 UI 由 DataService 调用方决定）。
- 不新增依赖；不改变现有整盘备份/恢复的代码路径与行为。
