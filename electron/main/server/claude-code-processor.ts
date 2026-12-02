/**
 * 302.AI Claude Code SSE Response Processor
 *
 * This processor transforms 302.AI Claude Code's SSE format to AI SDK UIMessageStream format.
 *
 * Input format (302.AI Claude Code - Anthropic format):
 * - {"type":"alias_info","session_alias":"..."} - Skip
 * - {"type":"system","subtype":"init",...} - Skip
 * - {"type":"stream_event","event":{"type":"message_start",...}} - Extract message info
 * - {"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text",...}}} - text-start
 * - {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"..."}}} - text-delta
 * - {"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use",...}}} - tool-input-start
 * - {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta",...}}} - tool-input-delta
 * - {"type":"stream_event","event":{"type":"content_block_stop",...}} - text-end or tool-input-available
 * - {"type":"user","message":{"content":[{"type":"tool_result",...}]}} - tool-result
 *
 * Output format (AI SDK UIMessageStream SSE):
 * - {"type":"start","messageId":"..."}
 * - {"type":"text-start","id":"..."}
 * - {"type":"text-delta","id":"...","delta":"..."}
 * - {"type":"text-end","id":"..."}
 * - {"type":"reasoning-start","id":"..."}
 * - {"type":"reasoning-delta","id":"...","delta":"..."}
 * - {"type":"reasoning-end","id":"..."}
 * - {"type":"tool-input-start","toolCallId":"...","toolName":"..."}
 * - {"type":"tool-input-delta","toolCallId":"...","inputTextDelta":"..."}
 * - {"type":"tool-input-available","toolCallId":"...","toolName":"...","input":{...}}
 * - {"type":"tool-output-available","toolCallId":"...","output":{...}} - Tool execution result
 * - {"type":"finish"} - Final message completion (only sent at end_turn)
 *
 * Note: No finish-step/start-step events are sent for tool calls.
 * The stream continues naturally after tool-input-available and tool-output-available.
 */

import { createLogger } from "@shared/logger";
import { isJSON } from "es-toolkit";

const logger = createLogger("server");

interface ClaudeCodeEvent {
	type: string;
	subtype?: string;
	session_alias?: string;
	event?: AnthropicEvent;
	message?: {
		id?: string;
		role?: string;
		model?: string;
		content: Array<{
			type: string;
			text?: string;
			// For tool_result
			tool_use_id?: string;
			content?: string | Array<{ type: string; text?: string }>;
			is_error?: boolean;
			// For tool_use (sub-agent tool calls)
			id?: string;
			name?: string;
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			input?: any;
		}>;
	};
	// Parent tool use ID for sub-agent events
	parent_tool_use_id?: string | null;
	// Result event fields (302.AI specific)
	is_error?: boolean;
	duration_ms?: number;
	duration_api_ms?: number;
	num_turns?: number;
	choices?: Array<{
		index: number;
		delta: { content?: string };
		finish_reason?: string | null;
	}>;
	session_id?: string;
	total_cost_usd?: number;
	uuid?: string;
	// pre_deploy_check fields
	success?: boolean;
	find_file?: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	[key: string]: any;
}

interface AnthropicEvent {
	type: string;
	index?: number;
	message?: {
		id: string;
		role: string;
		model: string;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		[key: string]: any;
	};
	content_block?: {
		type: string;
		text?: string;
		id?: string;
		name?: string;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		input?: any;
	};
	delta?: {
		type: string;
		text?: string;
		partial_json?: string;
		stop_reason?: string;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		[key: string]: any;
	};
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	[key: string]: any;
}

interface ContentBlockState {
	type: "text" | "tool_use" | "thinking";
	id: string;
	toolName?: string;
	toolCallId?: string;
	inputJsonParts: string[];
	isThinking?: boolean;
}

/**
 * OpenAI compatible streaming format (used by /deploy command)
 */
interface OpenAIStreamChunk {
	id: string;
	object: "chat.completion.chunk";
	created: number;
	model: string;
	choices: Array<{
		index: number;
		delta: {
			role?: string;
			content?: string;
		};
		finish_reason: string | null;
	}>;
}

/**
 * Error payload from upstream (e.g., sandbox deployment failures)
 */
interface OpenAIErrorPayload {
	error: {
		message: string;
		type: string;
		code: string;
		param: string | null;
	};
}

class ClaudeCodeProcessor {
	private messageId: string = "";
	private buffer: string = "";
	private contentBlocks: Map<number, ContentBlockState> = new Map();
	private hasStarted: boolean = false;
	private textBlockCounter: number = 0;
	// Store pending finish event to send after message-metadata
	private pendingFinishEvent: string | null = null;
	// Track if we're in OpenAI streaming mode (for /deploy command)
	private openaiTextId: string | null = null;
	// Track the last skill tool call ID to associate synthetic messages with it
	private lastSkillToolCallId: string | null = null;
	// Store result metadata to merge with pre_deploy_check
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private resultMetadata: any = null;
	// Track the current SSE event type for handling non-JSON error payloads
	private currentSSEEventType: string | null = null;
	// Ensure the AI SDK stream receives exactly one [DONE] marker.
	private hasEmittedDone = false;
	private upstreamDoneSeen = false;

	/**
	 * Parse a raw SSE event block into its event type and concatenated data.
	 * Handles multi-line payloads where continuation lines lack a "data:" prefix.
	 */
	private parseSSEEvent(raw: string): { eventType: string | null; data: string | null } {
		let eventType: string | null = null;
		const dataLines: string[] = [];
		let hasData = false;

		for (const line of raw.split("\n")) {
			const normalizedLine = line.endsWith("\r") ? line.slice(0, -1) : line;
			if (normalizedLine.startsWith("event:")) {
				eventType = normalizedLine.substring(6).trim();
			} else if (normalizedLine.startsWith("data: ")) {
				dataLines.push(normalizedLine.substring(6));
				hasData = true;
			} else if (normalizedLine.startsWith("data:")) {
				dataLines.push(normalizedLine.substring(5));
				hasData = true;
			} else if (hasData && normalizedLine.trim()) {
				dataLines.push(normalizedLine);
			}
		}

		return {
			eventType,
			data: dataLines.length > 0 ? dataLines.join("\n") : null,
		};
	}

	constructor(preGeneratedMessageId?: string) {
		if (preGeneratedMessageId) {
			// Use pre-generated messageId and skip sending start event
			// (start event was already sent immediately for optimistic UI)
			this.messageId = preGeneratedMessageId;
			this.hasStarted = true; // Mark as started to skip generating start event
		} else {
			this.messageId = `msg-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
		}
	}

	processSSEChunk(chunk: string): string {
		// Normalize CRLF (including a split \r\n across chunks) before framing.
		this.buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

		// SSE events are separated by double newlines
		const events = this.buffer.split("\n\n");
		const processedEvents: string[] = [];

		// Keep the last potentially incomplete event in the buffer
		this.buffer = events.pop() ?? "";

		for (const event of events) {
			const { eventType, data } = this.parseSSEEvent(event);

			// Set event type context for processLine
			if (eventType) {
				this.currentSSEEventType = eventType;
			}

			// Process concatenated data as a single line
			if (data) {
				const fullData = "data: " + data;
				const processed = this.processLine(fullData);
				if (processed) {
					processedEvents.push(processed);
				}
			}
		}

		return processedEvents.length > 0 ? processedEvents.join("\n\n") + "\n\n" : "";
	}

	private processLine(line: string): string | null {
		// Skip empty lines
		if (!line.trim()) {
			return null;
		}

		// Track SSE event type for handling non-JSON payloads
		if (line.startsWith("event:")) {
			this.currentSSEEventType = line.substring(6).trim();
			return null;
		}

		// Handle data: lines
		if (!line.startsWith("data: ")) {
			return null;
		}

		const jsonStr = line.substring(6).trim();

		// Handle [DONE] marker. The processor owns the final marker so the
		// message-metadata/finish ordering stays valid; remember that upstream
		// finished and flush exactly one marker at the end.
		if (jsonStr === "[DONE]") {
			this.currentSSEEventType = null;
			this.upstreamDoneSeen = true;
			return null;
		}

		try {
			const data = JSON.parse(jsonStr) as ClaudeCodeEvent;
			this.currentSSEEventType = null;
			return this.transformEvent(data);
		} catch (e) {
			// If JSON parsing fails and this is an SSE error event, treat as plain-text error
			if (this.currentSSEEventType === "error" && jsonStr) {
				logger.info(
					"[ClaudeCodeProcessor] Handling plain-text SSE error:",
					jsonStr.slice(0, 200),
				);
				this.currentSSEEventType = null;
				return this.handleErrorPayload({
					error: {
						message: jsonStr,
						type: "deploy_error",
						code: "deploy_failed",
						param: null,
					},
				});
			}
			// Otherwise log and skip
			logger.info("[ClaudeCodeProcessor] JSON parse failed for:", jsonStr, "Error:", e);
			this.currentSSEEventType = null;
			return null;
		}
	}

	private transformEvent(data: ClaudeCodeEvent | null): string | null {
		// `JSON.parse("null")` and primitive payloads are valid JSON but invalid
		// SSE events; ignore them instead of throwing.
		if (!data || typeof data !== "object") {
			return null;
		}

		// Skip 302.AI Claude Code specific metadata events
		if (data.type === "alias_info" || data.type === "system") {
			return null;
		}

		// Open Claw Compatible with Cloud Code mode
		if (data.model === "openclaw") {
			data = this.handleOpenClawModelEvent(data) ?? data;
		}

		// Handle pre_deploy_check event
		if (data.type === "pre_deploy_check") {
			return this.handlePreDeployCheck(data);
		}

		// Handle deploy events
		if (
			data.type === "deploy_task_created" ||
			data.type === "deploy_progress" ||
			data.type === "deploy_success"
		) {
			return this.handleLocaldeployMessage(data);
		}

		// Handle error payload from upstream (e.g., sandbox deployment failures)
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		if ((data as any).error) {
			return this.handleErrorPayload(data as unknown as OpenAIErrorPayload);
		}

		// Handle OpenAI compatible streaming format (used by /deploy command)
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		if ((data as any).object === "chat.completion.chunk") {
			return this.handleOpenAIStreamChunk(data as unknown as OpenAIStreamChunk);
		}

		// Handle result event - extract metadata for storage
		if (data.type === "result") {
			return this.handleResultEvent(data);
		}

		// Handle assistant messages (sub-agent tool calls)
		// These contain tool_use content that needs tool-input-start and tool-input-available
		if (data.type === "assistant" && data.message?.content) {
			return this.handleAssistantMessage(data);
		}

		// Handle synthetic user messages (used for skill content)
		if (data.type === "user" && data.isSynthetic && data.message?.content) {
			return this.handleSyntheticMessage(data);
		}

		// Handle tool result events from user messages
		if (data.type === "user" && data.message?.content) {
			return this.handleToolResultMessage(data);
		}

		// Handle stream_event wrapper
		if (data.type === "stream_event" && data.event) {
			return this.transformAnthropicEvent(data.event);
		}

		logger.info(
			"[ClaudeCodeProcessor] Unhandled event type:",
			data.type,
			"data:",
			JSON.stringify(data).slice(0, 200),
		);
		return null;
	}

	private handleOpenClawModelEvent(data: ClaudeCodeEvent): ClaudeCodeEvent | null {
		const choices = data.choices;
		if (!choices || choices.length === 0) return null;

		const contentJson = choices[0]?.delta?.content ?? "";
		if (!contentJson || !isJSON(contentJson)) return null;

		try {
			const contentObj = JSON.parse(contentJson) as ClaudeCodeEvent;
			if (
				contentObj &&
				typeof contentObj === "object" &&
				(contentObj.type === "result" || contentObj.type === "pre_deploy_check")
			) {
				return contentObj;
			}
		} catch {
			return null;
		}

		return data;
	}

	/**
	 * Handle OpenAI compatible streaming format (used by /deploy command)
	 * Converts OpenAI chat.completion.chunk to AI SDK text events
	 */
	private handleOpenAIStreamChunk(data: OpenAIStreamChunk): string | null {
		const results: string[] = [];
		const choice = data.choices[0];

		if (!choice) return null;

		// First chunk with role - send start and text-start
		if (choice.delta.role === "assistant" && !this.openaiTextId) {
			this.openaiTextId = `text-${this.textBlockCounter++}`;

			// Send start event if not already started
			if (!this.hasStarted) {
				this.hasStarted = true;
				this.messageId = data.id;
				const startEvent = {
					type: "start",
					messageId: this.messageId,
				};
				results.push(`data: ${JSON.stringify(startEvent)}`);
			}

			// Send text-start
			const textStartEvent = {
				type: "text-start",
				id: this.openaiTextId,
			};
			results.push(`data: ${JSON.stringify(textStartEvent)}`);
		}

		// Content delta
		if (choice.delta.content && this.openaiTextId) {
			const textDeltaEvent = {
				type: "text-delta",
				id: this.openaiTextId,
				delta: choice.delta.content,
			};
			results.push(`data: ${JSON.stringify(textDeltaEvent)}`);
		}

		// Finish reason - send text-end and finish
		if (choice.finish_reason === "stop" && this.openaiTextId) {
			// Send text-end
			const textEndEvent = {
				type: "text-end",
				id: this.openaiTextId,
			};
			results.push(`data: ${JSON.stringify(textEndEvent)}`);

			// Send finish (UIMessageStream schema only accepts {type: "finish"} with optional messageMetadata)
			const finishEvent = {
				type: "finish",
			};
			results.push(`data: ${JSON.stringify(finishEvent)}`);

			// Reset openai text id
			this.openaiTextId = null;
		}

		// Error finish reason - close text block but wait for error payload
		if (choice.finish_reason === "error" && this.openaiTextId) {
			// Send text-end to properly close the text block
			const textEndEvent = {
				type: "text-end",
				id: this.openaiTextId,
			};
			results.push(`data: ${JSON.stringify(textEndEvent)}`);

			// Reset openai text id - error payload will come separately
			this.openaiTextId = null;
		}

		return results.length > 0 ? results.join("\n\n") : null;
	}

	/**
	 * Handle error payload from upstream (e.g., sandbox deployment failures)
	 * Converts error payload to AI SDK error event
	 */
	private handleErrorPayload(data: OpenAIErrorPayload): string | null {
		const results: string[] = [];

		// Ensure start event is sent before error (required by AI SDK)
		if (!this.hasStarted) {
			this.hasStarted = true;
			const startEvent = {
				type: "start",
				messageId: this.messageId,
			};
			results.push(`data: ${JSON.stringify(startEvent)}`);
		}

		// Send error event with message from upstream
		const errorEvent = {
			type: "error",
			errorText:
				typeof data?.error?.message === "string"
					? data.error.message
					: "Unknown upstream error",
		};
		results.push(`data: ${JSON.stringify(errorEvent)}`);

		// Send finish event to properly close the stream
		const finishEvent = {
			type: "finish",
		};
		results.push(`data: ${JSON.stringify(finishEvent)}`);

		return results.join("\n\n");
	}

	private handleResultEvent(data: ClaudeCodeEvent): string | null {
		const rawContent = data.choices?.[0]?.delta?.content ?? data.result ?? data.content ?? "";
		const contentStr = typeof rawContent === "string" ? rawContent : "";

		// Extract result files from content
		// Matches various markers: -, *, +, or just the path at the start of a line
		const resultFiles: string[] = [];
		// Improved regex:
		// 1. ^\s*[-*+•]?\s* : Matches optional list markers with optional indentation
		// 2. `? : Matches optional leading backtick
		// 3. (\/[^\s`（():]+) : Captures the path, stopping at whitespace, backticks, or common delimiters (including Chinese brackets and colons)
		const fileRegex = /^\s*[-*+•]?\s*`?(\/[^\s`（():]+)`?/gm;
		let match;
		while ((match = fileRegex.exec(contentStr)) !== null) {
			resultFiles.push(match[1]);
		}

		// Extract relevant fields from result event
		const resultMetadata = {
			type: data.type,
			subtype: data.subtype,
			is_error: data.is_error,
			duration_ms: data.duration_ms,
			duration_api_ms: data.duration_api_ms,
			num_turns: data.num_turns,
			content: contentStr,
			result_files: resultFiles.length > 0 ? resultFiles : undefined,
			session_id: data.session_id,
			total_cost_usd: data.total_cost_usd,
			uuid: data.uuid,
		};

		// Store result metadata for later merging with pre_deploy_check
		this.resultMetadata = resultMetadata;

		// Send as message-metadata event for frontend to process
		const metadataEvent = {
			type: "message-metadata",
			metadata: resultMetadata,
		};

		return `data: ${JSON.stringify(metadataEvent)}`;
	}

	/**
	 * Handle pre_deploy_check event from 302.AI Claude Code
	 * This event typically follows the result event in deployment scenarios.
	 */
	private handlePreDeployCheck(data: ClaudeCodeEvent): string | null {
		// Merge with stored result metadata if available
		const metadata = this.resultMetadata ? { ...this.resultMetadata } : {};

		// Add preDeploy field
		metadata.preDeploy = {
			type: "pre_deploy_check",
			success: data.success,
			find_file: data.find_file,
		};

		const metadataEvent = {
			type: "message-metadata",
			metadata: metadata,
		};

		const metadataStr = `data: ${JSON.stringify(metadataEvent)}`;

		// Flush pending finish event if present
		if (this.pendingFinishEvent) {
			const result = `${metadataStr}\n\n${this.pendingFinishEvent}`;
			this.pendingFinishEvent = null;
			return result;
		}

		return metadataStr;
	}

	/**
	 * Handle local deployment related messages from backend
	 */
	private handleLocaldeployMessage(data: ClaudeCodeEvent): string | null {
		const results: string[] = [];

		// 1. Send metadata event (for programmatic handling)
		const metadataEvent = {
			type: "message-metadata",
			metadata: {
				deploy: data,
			},
		};
		results.push(`data: ${JSON.stringify(metadataEvent)}`);

		// 2. Synthesize text events so user can see progress in chat
		if (data.type === "deploy_task_created") {
			// Ensure start event is sent if not already
			if (!this.hasStarted) {
				this.hasStarted = true;
				results.push(
					`data: ${JSON.stringify({ type: "start", messageId: this.messageId })}`,
				);
			}

			const textId = `deploy-text-${Date.now()}`;
			this.openaiTextId = textId;
			results.push(`data: ${JSON.stringify({ type: "text-start", id: textId })}`);
			results.push(
				`data: ${JSON.stringify({
					type: "text-delta",
					id: textId,
					delta: "🚀 Deployment task created, waiting for completion...\n",
				})}`,
			);
		} else if (data.type === "deploy_progress") {
			if (this.openaiTextId) {
				results.push(
					`data: ${JSON.stringify({ type: "text-delta", id: this.openaiTextId, delta: "." })}`,
				);
			}
		} else if (data.type === "deploy_success") {
			if (this.openaiTextId) {
				// Inject legacy format text so existing frontend logic can parse it
				// Regex expects: {'success': True, 'status': '...', 'id': '...', 'url': '...', 'cover': '...'}
				const legacyFormat = `{'success': True, 'status': 'success', 'id': '${data.id}', 'url': '${data.url}', 'cover': ''}`;
				const magicText = `\n\n**deploy sandbox successfully**\n${legacyFormat}`;

				results.push(
					`data: ${JSON.stringify({
						type: "text-delta",
						id: this.openaiTextId,
						delta: `\n\n✅ **Deployment successful!**\nURL: ${data.url}${magicText}`,
					})}`,
				);
				results.push(
					`data: ${JSON.stringify({ type: "text-end", id: this.openaiTextId })}`,
				);
				this.openaiTextId = null;
			}
			results.push(`data: ${JSON.stringify({ type: "finish" })}`);
		}

		return results.join("\n\n");
	}

	/**
	 * Handle assistant messages from sub-agents.
	 * These contain tool_use content blocks that need to be converted to
	 * tool-input-start and tool-input-available events.
	 */
	private handleAssistantMessage(data: ClaudeCodeEvent): string | null {
		const results: string[] = [];

		for (const content of data.message?.content || []) {
			if (content.type === "tool_use" && content.id && content.name) {
				const toolCallId = content.id;
				const toolName = content.name;
				const input = content.input || {};

				// Generate tool-input-start event
				const toolStartEvent = {
					type: "tool-input-start",
					toolCallId: toolCallId,
					toolName: toolName,
				};
				results.push(`data: ${JSON.stringify(toolStartEvent)}`);

				// Generate tool-input-available event with full input
				const toolInputAvailableEvent = {
					type: "tool-input-available",
					toolCallId: toolCallId,
					toolName: toolName,
					input: input,
				};
				results.push(`data: ${JSON.stringify(toolInputAvailableEvent)}`);
			}
		}

		return results.length > 0 ? results.join("\n\n") : null;
	}

	private handleToolResultMessage(data: ClaudeCodeEvent): string | null {
		const results: string[] = [];

		for (const content of data.message?.content || []) {
			if (content.type === "tool_result" && content.tool_use_id) {
				// Extract the result content
				let resultContent: unknown;

				if (typeof content.content === "string") {
					// Try to parse as JSON, otherwise use as string
					try {
						resultContent = JSON.parse(content.content);
					} catch {
						resultContent = content.content;
					}
				} else if (Array.isArray(content.content)) {
					// Extract text from content array
					const textParts = content.content
						.filter((c) => c.type === "text" && c.text)
						.map((c) => c.text)
						.join("\n");
					try {
						resultContent = JSON.parse(textParts);
					} catch {
						resultContent = textParts;
					}
				} else {
					resultContent = content.content;
				}

				// AI SDK 5.0 uses tool-output-available instead of tool-result
				const toolOutputEvent = {
					type: "tool-output-available",
					toolCallId: content.tool_use_id,
					output: resultContent,
				};

				// If this is a skill tool, track it to associate with synthetic messages
				if (
					typeof resultContent === "string" &&
					resultContent.startsWith("Launching skill:")
				) {
					this.lastSkillToolCallId = content.tool_use_id;
				} else if (
					typeof resultContent === "object" &&
					resultContent !== null &&
					"commandName" in resultContent
				) {
					// 302.AI might return an object for skill result
					this.lastSkillToolCallId = content.tool_use_id;
				} else {
					this.lastSkillToolCallId = null;
				}

				results.push(`data: ${JSON.stringify(toolOutputEvent)}`);
			}
		}

		return results.length > 0 ? results.join("\n\n") : null;
	}

	/**
	 * Handle synthetic user messages that contain skill content.
	 * Associate the content with the last skill tool call.
	 */
	private handleSyntheticMessage(data: ClaudeCodeEvent): string | null {
		if (!this.lastSkillToolCallId || !data.message?.content) {
			return null;
		}

		const textParts = data.message.content
			.filter((c) => c.type === "text" && c.text)
			.map((c) => c.text)
			.join("\n");

		if (!textParts) return null;

		// Emit an updated tool-output-available event with the full content
		const toolOutputEvent = {
			type: "tool-output-available",
			toolCallId: this.lastSkillToolCallId,
			output: textParts,
		};

		// Reset last skill tool call ID after association
		this.lastSkillToolCallId = null;

		return `data: ${JSON.stringify(toolOutputEvent)}`;
	}

	private transformAnthropicEvent(event: AnthropicEvent): string | null {
		switch (event.type) {
			case "message_start":
				return this.handleMessageStart(event);
			case "content_block_start":
				return this.handleContentBlockStart(event);
			case "content_block_delta":
				return this.handleContentBlockDelta(event);
			case "content_block_stop":
				return this.handleContentBlockStop(event);
			case "message_delta":
				return this.handleMessageDelta(event);
			case "message_stop":
				// Don't send [DONE] here, let finish handle it
				return null;
			case "ping":
				return null;
			default:
				return null;
		}
	}

	private handleMessageStart(event: AnthropicEvent): string | null {
		if (event.message) {
			this.messageId = event.message.id || this.messageId;

			if (!this.hasStarted) {
				this.hasStarted = true;
				const startEvent = {
					type: "start",
					messageId: this.messageId,
				};
				return `data: ${JSON.stringify(startEvent)}`;
			}
			// For subsequent message_start events (after tool execution),
			// we don't send a new start event - the start-step was already sent
			// in handleToolResultMessage
		}
		return null;
	}

	private handleContentBlockStart(event: AnthropicEvent): string | null {
		const contentBlock = event.content_block;
		const index = event.index ?? 0;

		if (!contentBlock) return null;

		if (contentBlock.type === "text") {
			const textId = `text-${this.textBlockCounter++}`;
			this.contentBlocks.set(index, {
				type: "text",
				id: textId,
				inputJsonParts: [],
			});

			const textStartEvent = {
				type: "text-start",
				id: textId,
			};

			// If there's initial text content, include it
			if (contentBlock.text) {
				const textDeltaEvent = {
					type: "text-delta",
					id: textId,
					delta: contentBlock.text,
				};
				return `data: ${JSON.stringify(textStartEvent)}\n\ndata: ${JSON.stringify(textDeltaEvent)}`;
			}

			return `data: ${JSON.stringify(textStartEvent)}`;
		}

		if (contentBlock.type === "thinking") {
			const thinkingId = `reasoning-${this.textBlockCounter++}`;
			this.contentBlocks.set(index, {
				type: "thinking",
				id: thinkingId,
				inputJsonParts: [],
			});

			const reasoningStartEvent = {
				type: "reasoning-start",
				id: thinkingId,
			};

			// If there's initial thinking content
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			if ((contentBlock as any).thinking) {
				const reasoningDeltaEvent = {
					type: "reasoning-delta",
					id: thinkingId,
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					delta: (contentBlock as any).thinking,
				};
				return `data: ${JSON.stringify(reasoningStartEvent)}\n\ndata: ${JSON.stringify(reasoningDeltaEvent)}`;
			}

			return `data: ${JSON.stringify(reasoningStartEvent)}`;
		}

		if (contentBlock.type === "tool_use") {
			const toolCallId = contentBlock.id || `call_${Date.now()}`;
			const toolName = contentBlock.name || "unknown";

			this.contentBlocks.set(index, {
				type: "tool_use",
				id: toolCallId,
				toolName: toolName,
				toolCallId: toolCallId,
				inputJsonParts: [],
			});

			// AI SDK 5.0 uses tool-input-start instead of tool-call-streaming-start
			const toolStartEvent = {
				type: "tool-input-start",
				toolCallId: toolCallId,
				toolName: toolName,
			};

			return `data: ${JSON.stringify(toolStartEvent)}`;
		}

		return null;
	}

	private handleContentBlockDelta(event: AnthropicEvent): string | null {
		const delta = event.delta;
		const index = event.index ?? 0;

		if (!delta) return null;

		const blockState = this.contentBlocks.get(index);

		if (delta.type === "text_delta" && delta.text) {
			const textId = blockState?.id || `text-${index}`;
			const textDeltaEvent = {
				type: "text-delta",
				id: textId,
				delta: delta.text,
			};
			return `data: ${JSON.stringify(textDeltaEvent)}`;
		}

		if (delta.type === "thinking_delta" && delta.thinking) {
			const textId = blockState?.id || `reasoning-${index}`;
			const reasoningDeltaEvent = {
				type: "reasoning-delta",
				id: textId,
				delta: delta.thinking,
			};
			return `data: ${JSON.stringify(reasoningDeltaEvent)}`;
		}

		if (delta.type === "input_json_delta" && delta.partial_json) {
			if (blockState && blockState.type === "tool_use") {
				// Accumulate JSON parts for later
				blockState.inputJsonParts.push(delta.partial_json);

				const toolInputDeltaEvent = {
					type: "tool-input-delta",
					toolCallId: blockState.toolCallId,
					inputTextDelta: delta.partial_json,
				};
				return `data: ${JSON.stringify(toolInputDeltaEvent)}`;
			}
		}

		return null;
	}

	private handleContentBlockStop(event: AnthropicEvent): string | null {
		const index = event.index ?? 0;
		const blockState = this.contentBlocks.get(index);

		if (!blockState) return null;

		if (blockState.type === "text") {
			const textEndEvent = {
				type: "text-end",
				id: blockState.id,
			};
			this.contentBlocks.delete(index);
			return `data: ${JSON.stringify(textEndEvent)}`;
		}

		if (blockState.type === "thinking") {
			const reasoningEndEvent = {
				type: "reasoning-end",
				id: blockState.id,
			};
			this.contentBlocks.delete(index);
			return `data: ${JSON.stringify(reasoningEndEvent)}`;
		}

		if (blockState.type === "tool_use") {
			// Parse accumulated JSON input
			const fullJson = blockState.inputJsonParts.join("");
			let input: unknown = {};
			try {
				if (fullJson) {
					input = JSON.parse(fullJson);
				}
			} catch {
				input = { raw: fullJson };
			}

			// AI SDK 5.0 uses tool-input-available instead of tool-call
			const toolInputAvailableEvent = {
				type: "tool-input-available",
				toolCallId: blockState.toolCallId,
				toolName: blockState.toolName,
				input: input,
			};

			this.contentBlocks.delete(index);
			return `data: ${JSON.stringify(toolInputAvailableEvent)}`;
		}

		return null;
	}

	private handleMessageDelta(event: AnthropicEvent): string | null {
		const delta = event.delta;
		if (!delta) return null;

		if (delta.stop_reason) {
			let finishReason: string;
			switch (delta.stop_reason) {
				case "end_turn":
					finishReason = "stop";
					break;
				case "tool_use":
					finishReason = "tool-calls";
					break;
				case "max_tokens":
					finishReason = "length";
					break;
				case "stop_sequence":
					finishReason = "stop";
					break;
				default:
					finishReason = delta.stop_reason;
			}

			// For tool-calls, DO NOT send any finish event
			// The stream will continue with tool results and more content
			// AI SDK's Chat class will trigger onFinish if we send finish-step
			if (finishReason === "tool-calls") {
				// Don't send anything - let the stream continue naturally
				return null;
			}

			// For final completion, store finish event to send after message-metadata
			// This ensures onFinish callback receives the metadata from result event
			// Note: UIMessageStream schema only accepts {type: "finish"} with optional messageMetadata
			// finishReason is passed through message-metadata event instead
			const finishEvent = {
				type: "finish",
			};

			// Store the finish event to send later
			this.pendingFinishEvent = `data: ${JSON.stringify(finishEvent)}`;

			// Don't send it yet - wait for result event to send metadata first
			return null;
		}

		return null;
	}

	private takeDoneMarker(): string {
		if (this.hasEmittedDone) {
			return "";
		}
		this.hasEmittedDone = true;
		return "data: [DONE]";
	}

	flushBuffer(): string {
		if (this.buffer.trim() === "") {
			// If the buffer is empty but we still owe the client a finish
			// event, send it now (followed by exactly one [DONE] marker).
			if (this.pendingFinishEvent) {
				const finishEvent = this.pendingFinishEvent;
				this.pendingFinishEvent = null;
				const doneMarker = this.takeDoneMarker();
				logger.info(
					"[ClaudeCodeProcessor] Stream completed, sent finish event and [DONE] marker",
				);
				return [finishEvent, doneMarker].filter(Boolean).join("\n\n") + "\n\n";
			}

			if (this.upstreamDoneSeen) {
				const doneMarker = this.takeDoneMarker();
				return doneMarker ? `${doneMarker}\n\n` : "";
			}

			return "";
		}

		// Process remaining buffer as a single event
		const { eventType, data } = this.parseSSEEvent(this.buffer);
		this.buffer = "";

		if (eventType) {
			this.currentSSEEventType = eventType;
		}

		let result = "";
		if (data) {
			const fullData = "data: " + data;
			const finalLine = this.processLine(fullData);
			result = finalLine ? `${finalLine}\n\n` : "";
		}

		if (this.pendingFinishEvent) {
			result += this.pendingFinishEvent + "\n\n";
			this.pendingFinishEvent = null;
			const doneMarker = this.takeDoneMarker();
			if (doneMarker) {
				result += `${doneMarker}\n\n`;
			}
			logger.info(
				"[ClaudeCodeProcessor] Stream completed, sent finish event and [DONE] marker",
			);
		} else if (this.upstreamDoneSeen) {
			const doneMarker = this.takeDoneMarker();
			if (doneMarker) {
				result += `${doneMarker}\n\n`;
			}
		}

		return result;
	}
}

/**
 * Creates a custom fetch function that transforms 302.AI Claude Code SSE responses
 * to AI SDK UIMessageStream format.
 * @param preGeneratedMessageId - Optional pre-generated messageId for optimistic UI updates.
 *                                 When provided, the processor will skip generating the start event
 *                                 (assuming it was already sent immediately for optimistic UI).
 * @param customFetch - Optional custom fetch function (e.g., proxy-enabled fetch).
 */
export function createClaudeCodeFetch(
	preGeneratedMessageId?: string,
	customFetch: typeof fetch = fetch,
): typeof fetch {
	return async (url, options) => {
		const response = await customFetch(url, options);
		const processor = new ClaudeCodeProcessor(preGeneratedMessageId);
		return interceptSSEResponse(response, processor);
	};
}

function interceptSSEResponse(response: Response, processor: ClaudeCodeProcessor): Response {
	const contentType = response.headers.get("content-type");

	if (!contentType?.includes("text/event-stream")) {
		return response;
	}

	const originalStream = response.body;
	if (!originalStream) {
		return response;
	}

	const reader = originalStream.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let cancelled = false;
	let closed = false;

	const transformedStream = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				while (!cancelled) {
					const { done, value } = await reader.read();

					if (done) {
						const finalChunk = processor.flushBuffer();
						if (finalChunk && !cancelled) {
							try {
								controller.enqueue(encoder.encode(finalChunk));
							} catch {
								cancelled = true;
							}
						}
						break;
					}

					const chunk = decoder.decode(value, { stream: true });

					// Debug: Log raw SSE chunk
					logger.debug("[ClaudeCodeProcessor] Raw SSE chunk:", chunk);

					const processedChunk = processor.processSSEChunk(chunk);

					if (processedChunk && !cancelled) {
						// Debug: Log processed SSE chunk
						logger.debug("[ClaudeCodeProcessor] Processed SSE chunk:", processedChunk);
						try {
							controller.enqueue(encoder.encode(processedChunk));
						} catch (error) {
							// Client disconnected or controller closed
							logger.debug(
								"[ClaudeCodeProcessor] Controller closed, stopping stream",
								error,
							);
							cancelled = true;
							await reader.cancel().catch(() => undefined);
							break;
						}
					}
				}
			} catch (error) {
				if (!cancelled) {
					logger.error("[ClaudeCodeProcessor] Error processing chunk:", error);
					closed = true;
					try {
						controller.error(error);
					} catch {
						// Controller already closed.
					}
					await reader.cancel().catch(() => undefined);
				}
			} finally {
				if (!cancelled && !closed) {
					closed = true;
					try {
						controller.close();
					} catch {
						// Already closed by the runtime.
					}
				}
			}
		},
		cancel() {
			cancelled = true;
			void reader.cancel().catch(() => undefined);
		},
	});

	// Create new headers with UI message stream marker
	const newHeaders = new Headers(response.headers);
	newHeaders.set("x-vercel-ai-ui-message-stream", "v1");

	return new Response(transformedStream, {
		status: response.status,
		statusText: response.statusText,
		headers: newHeaders,
	});
}

export { ClaudeCodeProcessor };
