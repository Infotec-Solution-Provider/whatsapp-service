import type { WppChat } from "@prisma/client";
import { ConflictError } from "@rgranatodutra/http-errors";

export function chatMutationState(chat: WppChat) {
	return {
		id: chat.id, instance: chat.instance, contactId: chat.contactId, userId: chat.userId,
		walletId: chat.walletId, sectorId: chat.sectorId, botId: chat.botId, agentId: chat.agentId,
		resultId: chat.resultId, isFinished: chat.isFinished
	};
}

export type ChatMutationState = ReturnType<typeof chatMutationState>;

export function requireChatMutationState(current: WppChat, expected: ChatMutationState | undefined) {
	if (expected && JSON.stringify(chatMutationState(current)) !== JSON.stringify(expected)) {
		throw new ConflictError("O atendimento mudou. Consulte-o novamente.");
	}
}
