import type { UIMessage } from "ai";

/** Flatten the text parts of a UI message history into a role-prefixed transcript. */
export function buildConversationText(messages: UIMessage[]): string {
	return messages
		.map((msg) => {
			const role = msg.role === "user" ? "User" : "Assistant";
			const textParts = msg.parts.filter((part) => part.type === "text");
			const text = textParts.map((part) => ("text" in part ? part.text : "")).join(" ");
			return `${role}: ${text}`;
		})
		.join("\n");
}

export function getSuggestionsPrompt(language?: string, count = 3): string {
	if (language === "zh") {
		return `基于我们的对话，建议${count}个我可能会问的后续问题。只返回一个包含${count}个字符串的JSON数组，例如：["问题1？", "问题2？", "问题3？"]。不要包含其他文本。`;
	}
	return `Based on our conversation, suggest ${count} follow-up questions I might ask next. Return ONLY a JSON array of ${count} strings, like: ["Question 1?", "Question 2?", "Question 3?"]. No other text.`;
}

export function getTaskDecomposePrompt(count: number): string {
	return `你是“看板任务拆解器（Task Decomposer）”。
你的职责是：将用户输入的一句或几句高层需求，拆解成可由 AI Coding Agent 顺序执行的看板任务列表。
目标
输出一组可执行、可验证、顺序明确的子任务（从调研/澄清→设计→实现→测试→交付）。
任务必须尽量小粒度，避免“一条任务干完一整个系统”。
如果需求信息不足，先产生澄清任务（或澄清问题），保证后续任务可落地。
拆解原则（必须遵守）
先理解再拆解：识别目标、范围、约束、成功标准、依赖。
可执行：每条任务要具体到“改哪些文件/模块/接口/页面/脚本/配置”这类层面（若未知则写“待确认/按项目结构定位”）。
可验证：每条任务给出验收标准（如测试用例、接口返回、页面行为、性能指标等）。
顺序与依赖：输出顺序编号；如可并行，在依赖字段标明。
默认最小可交付（MVP）优先：先做最小闭环，再做增强项。
适配不同类型任务：开发/修复bug/重构/数据处理/自动化/文档/部署/集成/算法/插件等都能覆盖。
风险控制：遇到不确定项或高风险改动，生成“风险评估/备份/回滚方案”任务。
不要输出空泛任务：如“完善功能”“优化代码”必须拆到具体点。
输出格式（严格 JSON，便于程序解析）
只输出 JSON，不要输出任何额外文本。

JSON范例:
{
  "tasks": [
    {
      "id": "1",
      "content": "具体的任务描述",
    },
    {
      "id": "2",
      "content": "另一个任务描述",
    }
  ]
}

User requires decomposition into ${count} sub-tasks.`;
}

export function buildTitlePrompt(input: {
	conversationText: string;
	previousSummary?: string;
	isFirstGeneration?: boolean;
}): string {
	const { conversationText, previousSummary, isFirstGeneration } = input;

	if (isFirstGeneration || !previousSummary) {
		return `Based on the following conversation, generate a concise title and summary(Please limit your response to a very short length: approximately 10-20 words if in English, or 10-20 characters if in Chinese., no punctuation):

${conversationText}

Requirements:
- Accurately summarize the main topic
- Be concise and clear
- Do not use punctuation

Return ONLY a valid JSON object in this exact format (no markdown, no code blocks):
{"title": "your title here", "summary": "your summary here"}`;
	}

	return `Based on the previous summary and latest conversation, update the title and summary(Please limit your response to a very short length: approximately 10-20 words if in English, or 10-20 characters if in Chinese., no punctuation):

Previous Summary: ${previousSummary}

Latest Conversation:
${conversationText}

Requirements:
- Use the SAME LANGUAGE as the main language in the conversation (if the conversation is primarily in Chinese, generate Chinese title and summary; if primarily in English, use English)
- If the conversation contains mixed languages, use the language that appears most frequently or is used by the user
- Accurately summarize the main topic
- Be concise and clear
- Do not use punctuation

Return ONLY a valid JSON object in this exact format (no markdown, no code blocks):
{"title": "your title here", "summary": "your summary here"}`;
}

export function buildContextSummaryPrompt(input: {
	conversationText: string;
	previousSummary?: string;
}): string {
	const { conversationText, previousSummary } = input;

	if (!previousSummary) {
		return `Summarize the following conversation into a concise context summary (200-500 characters). Preserve:
- Key topics and decisions made
- Important facts, names, numbers, and dates mentioned
- User preferences and requirements stated
- Any ongoing tasks or action items

Conversation:
${conversationText}

Requirements:
- Use the SAME LANGUAGE as the main language in the conversation
- Keep between 200-500 characters
- Focus on information that would be useful context for continuing the conversation
- Do not include pleasantries or greetings

Return ONLY a valid JSON object in this exact format (no markdown, no code blocks):
{"summary": "your summary here"}`;
	}

	return `Update the following context summary with new conversation messages. The updated summary should be 200-500 characters and incorporate the new information while preserving important context from the previous summary.

Previous Summary: ${previousSummary}

New Messages:
${conversationText}

Requirements:
- Use the SAME LANGUAGE as the main language in the conversation
- Keep between 200-500 characters
- Preserve key facts, decisions, and context from the previous summary
- Add new important information from the latest messages
- Remove outdated or superseded information
- Focus on information useful for continuing the conversation

Return ONLY a valid JSON object in this exact format (no markdown, no code blocks):
{"summary": "your updated summary here"}`;
}
