import type { ChatMessage } from "@shared/types";
import { chatMessagesStorage } from "../storage-service/chat-messages-storage";

class ChatMessagesService {
	async getMessagesByThreadId(threadId: string): Promise<ChatMessage[]> {
		if (typeof threadId !== "string" || threadId.trim() === "") return [];
		return chatMessagesStorage.getMessagesByThreadId(threadId);
	}
}

export const chatMessagesService = new ChatMessagesService();
