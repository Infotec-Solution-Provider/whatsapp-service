import { Prisma, type WppChat, type WppContact, type WppMessage } from "@prisma/client";
import {
	CHAT_REASSIGN_ON_INBOUND,
	parseChatReassignOnInbound,
	type ChatReassignOnInboundPolicy
} from "../parameters/chat-reassign-on-inbound";
import { InstanceQueryUnavailableError } from "../sdk-local/instance.client";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { readChatChannelOrigins } from "./chat-channel-scope";
import chatReassignDestinations, { walletMembershipFingerprint } from "./chat-reassign-destinations.service";
import chatUserPreferencesService from "./chat-user-preferences.service";
import { pauseAdmissionFailure } from "./operator-pause-admission";
import prisma from "./prisma.service";
import { lockReceivingSector } from "./sectors.service";
import transferHistoryService from "./transfer-history.service";

interface ActivePolicy {
	value: string;
	policy: ChatReassignOnInboundPolicy;
}

type Assignment =
	| { userId: number; walletId: null; isAdmin: boolean }
	| { userId: null; walletId: number; isAdmin: false; membershipFingerprint: string };

export type ChatReassignmentOutcome =
	| { status: "skipped" }
	| { status: "no-sector" }
	| { status: "changed"; linkedMessage: WppMessage | null }
	| { status: "transferred"; chat: WppChat; message: WppMessage; usedFallback: boolean };

const supervision: Assignment = { userId: -1, walletId: null, isAdmin: true };

class SourceChanged extends Error {}
class DestinationChanged extends Error {}
class SectorUnavailable extends Error {}

async function configuredValue(db: Pick<Prisma.TransactionClient, "parameter">, instance: string, userId: number) {
	const row = await db.parameter.findFirst({
		where: { scope: "USER", instance, sectorId: null, userId, key: CHAT_REASSIGN_ON_INBOUND },
		orderBy: { id: "desc" },
		select: { value: true }
	});
	return row?.value ?? null;
}

class ChatReassignmentService {
	public async activePolicy(chat: WppChat, message: WppMessage): Promise<ActivePolicy | null> {
		if (chat.isFinished || chat.isSchedule || !chat.startedAt || chat.botId !== null || chat.agentId !== null ||
			chat.userId === null || chat.userId <= 0) return null;
		const userId = chat.userId;
		const value = await withDatabaseTenant(chat.instance, () => configuredValue(prisma, chat.instance, userId));
		const policy = parseChatReassignOnInbound(value);
		return value && policy && message.sentAt >= policy.effectiveFrom ? { value, policy } : null;
	}

	private async chooseDestination(chat: WppChat, contact: WppContact, policy: ChatReassignOnInboundPolicy): Promise<Assignment> {
		if (policy.type === "user") {
			const user = await chatReassignDestinations.user(chat.instance, chat.userId!, policy.userId);
			return user && (!contact.isOnlyAdmin || user.isAdmin)
				? { userId: user.id, walletId: null, isAdmin: user.isAdmin }
				: supervision;
		}
		if (policy.type === "wallet" && !contact.isOnlyAdmin) {
			const wallet = await chatReassignDestinations.wallet(chat.instance, chat.userId!, policy.walletId);
			if (wallet) return { userId: null, walletId: wallet.id, isAdmin: false, membershipFingerprint: wallet.membershipFingerprint };
		}
		return supervision;
	}

	private async commit(
		chat: WppChat,
		contact: WppContact,
		message: WppMessage,
		channelId: number,
		sectorId: number,
		value: string,
		assignment: Assignment,
		usedFallback: boolean
	) {
		const { received, ...assignedChat } = await chatUserPreferencesService.withUnreadAssignment(async tx => {
			const { instance } = chat;
			if (await configuredValue(tx, instance, chat.userId!) !== value) throw new SourceChanged();

			const peer = await tx.wppContact.findFirst({
				where: { instance, id: contact.id },
				select: { isOnlyAdmin: true }
			});
			if (!peer) throw new SourceChanged();
			if (peer.isOnlyAdmin && !assignment.isAdmin) throw new DestinationChanged();
			if (assignment.userId !== null && assignment.userId > 0 &&
				parseChatReassignOnInbound(await configuredValue(tx, instance, assignment.userId))) throw new DestinationChanged();
			if (assignment.walletId !== null) {
				const locked = await tx.$queryRawUnsafe<{ id: number }[]>(
					"SELECT id FROM wallets WHERE id=? AND instance=? FOR UPDATE", assignment.walletId, instance
				);
				if (!locked.length) throw new DestinationChanged();
				const wallet = await tx.wppWallet.findFirst({
					where: { id: assignment.walletId, instance },
					select: { memberRules: true, WppWalletUser: { select: { userId: true } } }
				});
				if (!wallet || walletMembershipFingerprint(wallet) !== assignment.membershipFingerprint) throw new DestinationChanged();
			}
			if (!await lockReceivingSector(tx, instance, channelId, sectorId, chat.sectorId === null)) throw new SectorUnavailable();

			const moved = await tx.wppChat.updateMany({
				where: {
					instance, id: chat.id, contactId: contact.id, isFinished: false, isSchedule: false,
					sectorId: chat.sectorId, userId: chat.userId, walletId: chat.walletId, botId: null, agentId: null,
					startedAt: chat.startedAt
				},
				data: { userId: assignment.userId, walletId: assignment.walletId, sectorId }
			});
			if (moved.count !== 1) throw new SourceChanged();
			const channel = (await readChatChannelOrigins(tx, instance, [chat.id], { inTransaction: true })).get(chat.id);
			if (channel !== channelId && (channel !== null || chat.sectorId === null)) throw new SourceChanged();

			const linked = await tx.wppMessage.updateMany({
				where: {
					instance, id: message.id, clientId: channelId, chatId: null, contactId: message.contactId,
					from: message.from, isEdited: false, status: { not: "REVOKED" }
				},
				data: { chatId: chat.id, contactId: contact.id, status: "RECEIVED" }
			});
			if (linked.count !== 1) throw new SourceChanged();

			const assigned = await tx.wppChat.findFirstOrThrow({ where: { instance, id: chat.id } });
			const received = await tx.wppMessage.findFirstOrThrow({ where: { instance, id: message.id } });
			const reason = assignment.walletId !== null ? `Nova mensagem de cliente · Carteira #${assignment.walletId}`
				: usedFallback ? "Nova mensagem de cliente · Destino indisponível, encaminhado à supervisão"
				: "Nova mensagem de cliente";
			await transferHistoryService.recordTransferInTransaction(tx, {
				previousChat: chat, nextChat: assigned, source: "auto-inbound-reassignment", reason
			});
			return { ...assigned, received };
		}, { instance: chat.instance, chatId: chat.id, recipientId: assignment.userId }, Prisma.TransactionIsolationLevel.Serializable);
		return { status: "transferred" as const, chat: assignedChat, message: received, usedFallback };
	}

	public async tryReassign(
		chat: WppChat,
		contact: WppContact,
		message: WppMessage,
		channelId: number,
		sectorId: number | null,
		prechecked?: ActivePolicy
	): Promise<ChatReassignmentOutcome> {
		if (contact.id !== chat.contactId || chat.instance !== contact.instance || message.instance !== chat.instance ||
			message.clientId !== channelId || message.chatId !== null) return { status: "skipped" };
		return withDatabaseTenant(chat.instance, async () => {
			const configured = prechecked ?? await this.activePolicy(chat, message);
			if (!configured) return { status: "skipped" };
			if (sectorId === null) return { status: "no-sector" };
			const { policy, value } = configured;
			const assignment = await this.chooseDestination(chat, contact, policy).catch(error => {
				if (error instanceof InstanceQueryUnavailableError && error.instance === chat.instance) return supervision;
				throw error;
			});
			try {
				try {
					return await this.commit(chat, contact, message, channelId, sectorId, value, assignment,
						assignment === supervision && policy.type !== "supervision");
				} catch (error) {
					if (assignment === supervision || !(error instanceof DestinationChanged || pauseAdmissionFailure(error))) throw error;
					return await this.commit(chat, contact, message, channelId, sectorId, value, supervision, true);
				}
			} catch (error) {
				if (error instanceof SectorUnavailable) return { status: "no-sector" };
				if (!(error instanceof SourceChanged)) throw error;
				const linkedMessage = await prisma.wppMessage.findFirst({
					where: { instance: chat.instance, id: message.id, clientId: channelId, from: message.from, chatId: { not: null } }
				});
				return { status: "changed", linkedMessage };
			}
		});
	}

	public async linkRetryToExistingChat(chat: WppChat, message: WppMessage) {
		const { instance, contactId } = chat;
		const channelId = message.clientId;
		if (message.instance !== instance || channelId === null || contactId === null ||
			(message.contactId !== null && message.contactId !== contactId)) return null;
		return withDatabaseTenant(instance, () => prisma.$transaction(async tx => {
			const chatExists = await tx.wppChat.findFirst({
				where: { instance, id: chat.id, contactId, isFinished: false, botId: null, agentId: null },
				select: { id: true }
			});
			if (!chatExists) return null;
			const channel = (await readChatChannelOrigins(tx, instance, [chat.id], { inTransaction: true })).get(chat.id);
			if (channel !== channelId && (channel !== null || chat.sectorId === null)) return null;
			const identity = { instance, id: message.id, from: message.from, clientId: channelId };
			const linked = await tx.wppMessage.updateMany({
				where: { ...identity, chatId: null, contactId: message.contactId, isEdited: false, status: { not: "REVOKED" } },
				data: { chatId: chat.id, contactId, status: "RECEIVED" }
			});
			const saved = await tx.wppMessage.findFirst({ where: { ...identity, chatId: { not: null } } });
			return saved ? { linked: linked.count === 1, message: saved } : null;
		}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
	}
}

export default new ChatReassignmentService();
