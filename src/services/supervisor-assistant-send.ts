import type { Prisma } from "@prisma/client";
import { BadRequestError, ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import { readChatChannelOrigins } from "./chat-channel-scope";
import { chatMutationState } from "./chat-mutation-state";
import contactsService from "./contacts.service";
import operatorOutboundService from "./operator-outbound.service";
import operatorSendService, { operatorMessageText } from "./operator-send.service";
import { admitHumanSend } from "./operator-pause-admission.runtime";
import { hashOperatorSendRequest, normalizeOperatorSendRequest } from "../utils/operator-send-request";
import prismaService from "./prisma.service";
import type { AssistantReceipt, AssistantReceiptSeed } from "./supervisor-assistant-receipts";
import walletsService from "./wallets.service";
import whatsappService from "./whatsapp.service";

type TextInput = { chatId: number; text: string };
type ScopeReader = Pick<Prisma.TransactionClient, "wppChat" | "wppContact" | "wppSector" | "wppClient" | "wppWallet" | "wppWalletUser" | "$queryRawUnsafe">;

async function readTextDestination(db: ScopeReader, session: SessionData, chatId: number, lock = false) {
	const { instance, userId } = session;
	if (lock) {
		await db.$queryRawUnsafe("SELECT id FROM chats WHERE instance=? AND id=? FOR UPDATE", instance, chatId);
	}
	const chat = await db.wppChat.findFirst({ where: { instance, id: chatId, isFinished: false, isSchedule: false } });
	if (!chat?.contactId || !chat.sectorId || !chat.startedAt || chat.botId !== null || chat.agentId !== null) {
		throw new NotFoundError("Atendimento atribuído e ativo indisponível para envio.");
	}

	// A wallet delegation qualifies only while the explicit relationship is live.
	// Dynamic filters alone do not delegate sending on someone else's attendance.
	if (chat.userId !== userId) {
		if (!chat.walletId) throw new NotFoundError("Atendimento atribuído indisponível para envio.");
		if (lock) {
			await db.$queryRawUnsafe("SELECT id FROM wallets WHERE instance=? AND id=? FOR UPDATE", instance, chat.walletId);
			await db.$queryRawUnsafe("SELECT wallet_id FROM wallets_users WHERE wallet_id=? AND user_id=? FOR UPDATE", chat.walletId, userId);
		}
		const link = await db.wppWalletUser.findFirst({ where: { walletId: chat.walletId, userId } });
		if (!link || !await walletsService.hasMember(instance, chat.walletId, userId, db)) {
			throw new NotFoundError("Atendimento atribuído indisponível para envio.");
		}
	}

	if (lock) {
		await db.$queryRawUnsafe("SELECT id FROM contacts WHERE instance=? AND id=? FOR UPDATE", instance, chat.contactId);
		await db.$queryRawUnsafe("SELECT id FROM sectors WHERE instance=? AND id=? FOR UPDATE", instance, chat.sectorId);
	}
	const [contact, sector, origins] = await Promise.all([
		db.wppContact.findFirst({ where: { instance, id: chat.contactId, isDeleted: false, isBlocked: false,
			...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }) } }),
		db.wppSector.findFirst({ where: { instance, id: chat.sectorId }, select: { defaultClientId: true } }),
		readChatChannelOrigins(db, instance, [chatId], { inTransaction: lock })
	]);
	if (!contact) throw new NotFoundError("Contato ativo indisponível para envio.");
	const address = contactsService.resolveContactAddress(contact);
	if (!address || !/^\d{5,20}$/.test(address) || /@(?:g\.us|broadcast|newsletter)\b/i.test(contact.whatsappId ?? "")) {
		throw new BadRequestError("O assistente envia texto somente para um destinatário individual válido.");
	}
	if (!origins.has(chatId) || !sector) throw new NotFoundError("Canal do atendimento indisponível.");
	const clientId = origins.get(chatId) ?? sector.defaultClientId;
	if (!clientId) throw new NotFoundError("Canal do atendimento indisponível.");
	if (lock) {
		await db.$queryRawUnsafe("SELECT id FROM clients WHERE instance=? AND id=? FOR UPDATE", instance, clientId);
		await db.$queryRawUnsafe("SELECT A FROM _sector_clients WHERE A=? AND B=? FOR UPDATE", clientId, chat.sectorId);
	}
	const channel = await db.wppClient.findFirst({
		where: { id: clientId, instance, isActive: true, sectors: { some: { instance, id: chat.sectorId } } },
		select: { id: true, name: true, type: true }
	});
	if (!channel || whatsappService.getClient(clientId)?.instance !== instance) {
		throw new NotFoundError("Canal autorizado do atendimento indisponível.");
	}
	return {
		chat: chatMutationState(chat),
		contact: { id: contact.id, name: contact.name, phone: contact.phone, address },
		channel
	};
}

export type AssistantSendStatus = "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "UNKNOWN";

export function assistantSendStatus(messageStatus: string): AssistantSendStatus {
	switch (messageStatus) {
		case "PENDING": return "QUEUED";
		case "SENT": return "SENT";
		case "RECEIVED": return "DELIVERED";
		case "READ":
		case "DOWNLOADED": return "READ";
		case "ERROR": return "FAILED";
		default: return "UNKNOWN";
	}
}

export async function prepareAssistantText(session: SessionData, input: TextInput) {
	const destination = await readTextDestination(prismaService, session, input.chatId);
	const text = operatorMessageText(session.name, input.text);
	if (text.length > 4000) throw new BadRequestError("Reduza o texto para caber junto da identificação do operador.");
	await admitHumanSend(session, input.chatId, destination.contact.id, destination.contact.address);
	const scope = { destination, text };
	const request = { chatId: input.chatId, contactId: destination.contact.id, text: input.text };
	const receiptSeed: AssistantReceiptSeed = {
		kind: "whatsapp-text", chatId: input.chatId,
		payloadHash: hashOperatorSendRequest(normalizeOperatorSendRequest(destination.channel.id, destination.contact.address, request))
	};
	return {
		scope,
		receiptSeed,
		preview: {
			title: "Enviar mensagem WhatsApp",
			details: [
				{ label: "Contato", value: destination.contact.name || `#${destination.contact.id}` },
				{ label: "Destinatário", value: destination.contact.phone || destination.contact.address },
				{ label: "Canal", value: destination.channel.name },
				{ label: "Mensagem a enviar", value: text }
			],
			target: { kind: "whatsapp-chat", id: input.chatId }
		},
		run: async (operationId: string) => {
			const attempt = await operatorSendService.submit(session, destination.channel.id, destination.contact.address,
				request, operationId, undefined, undefined,
				async tx => {
					const current = await readTextDestination(tx, session, input.chatId, true);
					if (JSON.stringify(current) !== JSON.stringify(destination)) {
						throw new ConflictError("O destinatário ou o canal mudou. Revise a mensagem.");
					}
				});
			return { chatId: input.chatId, clientId: destination.channel.id, attemptKey: operationId, messageId: attempt.message.id,
				sendStatus: attempt.created ? "QUEUED" : assistantSendStatus(attempt.message.status) };
		}
	};
}

export async function refreshAssistantSendReceipt(
	session: SessionData, operationId: string, receipt: AssistantReceipt, stored: string | null = null
): Promise<AssistantReceipt> {
	try {
		if (receipt.status === "EXECUTED") {
			const result = receipt.result;
			if (!result || typeof result["clientId"] !== "number" || result["attemptKey"] !== operationId ||
				typeof result["messageId"] !== "number") return receipt;
			const attempt = await operatorSendService.lookup(session, result["clientId"], operationId);
			if (!attempt || attempt.id !== result["messageId"] || attempt.chatId !== result["chatId"]) return receipt;
			return { ...receipt, result: { ...result, sendStatus: assistantSendStatus(attempt.status) } };
		}
		if (!stored) return receipt;
		const seed = JSON.parse(stored) as Partial<AssistantReceiptSeed> | null;
		if (seed?.kind !== "whatsapp-text" || typeof seed.chatId !== "number" || !seed.payloadHash) return receipt;
		const attempt = await operatorOutboundService.lookup({ instance: session.instance, userId: session.userId }, operationId);
		if (!attempt || attempt.job.payloadHash !== seed.payloadHash || attempt.message.chatId !== seed.chatId) return receipt;
		return { status: "EXECUTED", result: {
			chatId: seed.chatId, clientId: attempt.job.clientId, attemptKey: operationId, messageId: attempt.message.id,
			sendStatus: assistantSendStatus(attempt.message.status)
		} };
	} catch {
		return receipt;
	}
}
