import axios from "axios";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Logger } from "@in.pulse-crm/utils";
import type { SessionData } from "../sdk-local";
import { remoteControlBase } from "../utils/remote-control-host";
import database, { type DatabaseClient } from "./prisma.service";
import { callOwnerToken, callRecordingConfigured, callRecordingId, claimCallRecording, observeCallRecording } from "./whatsapp-call-recordings";
import { attendanceChatAudience } from "./wallet-membership";
import walletsService from "./wallets.service";
import { normalizeDatabaseTenant, withDatabaseTenant } from "../utils/database-tenant-context";

export class WhatsAppControlError extends Error {
	constructor(public readonly status: number, message: string) { super(message); }
}

const unavailable = { available: false, ready: false, canVideo: false, calls: [], media: [], cursor: 0 };
const retryRecordingObservationAt = new Map<string, number>();
const tokenFor = (name: string) => {
	const value = process.env[name]?.trim();
	return value && Buffer.byteLength(value) >= 32 ? value : null;
};

async function requestHost(
	base: string, path: string, method: "get" | "post" | "put", headers: Record<string, string>,
	params: Record<string, string | number>, body?: unknown, timeout = method === "get" ? 6500 : 35_000
) {
	try {
		const result = await axios.request<unknown>({
			url: base + path, method, params, headers, data: body, maxRedirects: 0,
			timeout, maxContentLength: 2 * 1024 * 1024
		});
		return result.data;
	} catch (error) {
		const status = axios.isAxiosError(error) ? error.response?.status : undefined;
		if (status && status >= 400 && status < 500 && status !== 401) {
			const data = (error as { response?: { data?: { message?: unknown; error?: unknown } } }).response?.data;
			const detail = data?.message ?? data?.error;
			throw new WhatsAppControlError(status, typeof detail === "string" ? detail.slice(0, 250) : "O host recusou a operação.");
		}
		throw new WhatsAppControlError(503, "O host das sessões não confirmou a operação.");
	}
}

export type RemoteChannelScope = Pick<SessionData, "instance" | "sectorId" | "userId">;

export function managementScope(session: SessionData): RemoteChannelScope {
	return { instance: session.instance, userId: session.userId, sectorId: session.role === "ADMIN" ? 0 : session.sectorId };
}

export async function resolveManagedRemoteChannel(session: RemoteChannelScope, clientId: number,
	db: Pick<DatabaseClient, "wppClient"> = database) {
	const client = await db.wppClient.findFirst({
		where: { id: clientId, instance: session.instance, type: "REMOTE", isActive: true,
			...(session.sectorId ? { sectors: { some: { id: session.sectorId } } } : {}) },
		select: { remoteClientUrl: true, phone: true,
			sectors: { where: { instance: session.instance }, select: { id: true } } }
	});
	if (!client) throw new WhatsAppControlError(404, "Canal remoto não encontrado.");
	if (session.sectorId && !client.sectors.some((sector) => sector.id === session.sectorId)) {
		throw new WhatsAppControlError(404, "Canal remoto não encontrado.");
	}
	const base = remoteControlBase(client.remoteClientUrl);
	const token = tokenFor("WWEBJS_SESSION_MANAGEMENT_TOKEN");
	if (!base || !token) throw new WhatsAppControlError(503, "Gestão de sessões não habilitada para este host.");
	return { ...client, base, token };
}

export function requestManagedChannelHost(channel: { base: string; token: string }, session: RemoteChannelScope,
	clientId: number, method: "get" | "put" | "post", suffix: string, body?: unknown,
	params: Record<string, string | number> = {}) {
	return requestHost(channel.base, `/api/session-management/channels/${clientId}${suffix}`, method,
		{ Authorization: `Bearer ${channel.token}`, "x-whatsapp-actor-id": String(session.userId) }, { ...params, instance: session.instance }, body);
}

export async function manageChannel(session: SessionData, clientId: number, method: "get" | "put" | "post", suffix: string, body?: unknown) {
	const client = await resolveManagedRemoteChannel(managementScope(session), clientId);
	if ((suffix === "/primary" || suffix === "/group") && client.phone) {
		const expected = (body as { expectedPhone?: unknown })?.expectedPhone;
		if (typeof expected !== "string" || expected.replace(/\D/g, "") !== client.phone.replace(/\D/g, "")) {
			throw new WhatsAppControlError(409, "O número esperado difere do número cadastrado no canal.");
		}
	}
	return requestManagedChannelHost(client, session, clientId, method, suffix, body);
}

/** Accept a phone number from the CRM or a private WhatsApp JID. Never dial a group, LID as a phone, or a browser-supplied address. */
export function callPeer(phone: string | null, whatsappId: string | null): string | null {
	if (whatsappId?.includes("@") && !/^\d+@(lid|c\.us|s\.whatsapp\.net)$/.test(whatsappId)) return null;
	if (!phone?.trim() && /^\d{1,18}@lid$/.test(whatsappId ?? "")) return whatsappId;
	// Legacy numeric whatsappId may be a LID with the suffix stripped. Dial only a known phone or an explicitly typed JID.
	const raw = phone?.trim() || whatsappId?.match(/^(\d+)@(?:s\.whatsapp\.net|c\.us)$/)?.[1];
	if (!raw || !/^[+\d() .-]+$/.test(raw)) return null;
	const digits = raw.replace(/\D/g, "");
	return /^[1-9]\d{5,14}$/.test(digits) ? `${digits}@s.whatsapp.net` : null;
}

export type CallAction = "snapshot" | "start" | "accept" | "reject" | "end" | "media";
export interface IncomingCallRoute { clientId: number; id: string }
interface IncomingOffer extends IncomingCallRoute { video: boolean; startedAt: string; peers: string[] }

const callHostPath = "/api/internal/whatsapp-calls/%40primary";
const incomingCache = new Map<string, { expiresAt: number; offers: Promise<IncomingOffer[]> }>();

function callHostHeaders(instance: string, clientId: number, token: string) {
	return {
		"x-whatsapp-calls-key": token,
		"x-whatsapp-calls-instance": instance,
		"x-whatsapp-calls-client-id": String(clientId)
	};
}

function callablePeer(contact: {
	instance: string; phone: string | null; whatsappId: string | null;
	isBlocked: boolean; isDeleted: boolean; isOnlyAdmin: boolean;
} | null, session: SessionData) {
	return contact && contact.instance === session.instance && !contact.isBlocked && !contact.isDeleted &&
		(!contact.isOnlyAdmin || session.role === "ADMIN") ? callPeer(contact.phone, contact.whatsappId) : null;
}

async function readChannelOffers(instance: string, clientId: number, base: string, token: string) {
	const result = await requestHost(base, callHostPath + "/incoming", "get",
		callHostHeaders(instance, clientId, token), {}, undefined, 1500) as { offers?: Record<string, unknown>[] } | null;
	const offers: IncomingOffer[] = [];
	if (!Array.isArray(result?.offers)) return offers;
	for (const offer of result.offers) {
		if (!offer || !callRecordingId(offer["id"]) || typeof offer["video"] !== "boolean" ||
			typeof offer["startedAt"] !== "string" || !Number.isFinite(Date.parse(offer["startedAt"])) ||
			!Array.isArray(offer["peers"])) continue;
		const peers = offer["peers"].filter((peer): peer is string =>
			typeof peer === "string" && /^\d{1,18}@(lid|s\.whatsapp\.net)$/.test(peer));
		if (peers.length) offers.push({ id: offer["id"], clientId, startedAt: offer["startedAt"], video: offer["video"], peers });
	}
	return offers;
}

export async function receiveIncomingCallOffer(clientId: number, payload: { instance?: unknown; clientId?: unknown; callId?: unknown },
	signature: string | undefined, onOffer: (instance: string, offer: IncomingOffer) => Promise<void>) {
	const token = tokenFor("WHATSAPP_CALLS_INTERNAL_KEY");
	const instance = normalizeDatabaseTenant(payload.instance);
	const callId = payload.callId;
	if (!Number.isSafeInteger(clientId) || clientId < 1 || !instance || payload.clientId !== clientId || !callRecordingId(callId))
		throw new WhatsAppControlError(400, "Oferta de chamada inválida.");
	if (!token) throw new WhatsAppControlError(401, "Oferta de chamada não autenticada.");
	const expected = createHmac("sha256", token)
		.update(JSON.stringify(["incoming-call-offered", instance, clientId, callId])).digest();
	if (!signature || !/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(expected, Buffer.from(signature, "hex")))
		throw new WhatsAppControlError(401, "Oferta de chamada não autenticada.");
	await withDatabaseTenant(instance, async () => {
		const channel = await database.wppClient.findFirst({
			where: { id: clientId, instance, type: "REMOTE", isActive: true }, select: { remoteClientUrl: true }
		});
		const base = remoteControlBase(channel?.remoteClientUrl ?? null);
		if (!base) throw new WhatsAppControlError(404, "Canal de chamada indisponível.");
		const offers = await readChannelOffers(instance, clientId, base, token);
		const offer = offers.find(candidate => candidate.id === callId);
		if (!offer) return;
		await onOffer(instance, offer);
	});
}

async function loadIncomingOffers(instance: string, token: string) {
	const channels = await database.wppClient.findMany({
		where: { instance, isActive: true, type: "REMOTE" }, select: { id: true, remoteClientUrl: true }
	});
	const offers: IncomingOffer[] = [];
	for (let start = 0; start < channels.length; start += 8) {
		await Promise.all(channels.slice(start, start + 8).map(async ({ id, remoteClientUrl }) => {
			const base = remoteControlBase(remoteClientUrl);
			if (!base) return;
			offers.push(...await readChannelOffers(instance, id, base, token).catch(() => []));
		}));
	}
	return offers.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.clientId - b.clientId || a.id.localeCompare(b.id));
}

function incomingOffers(instance: string, token: string) {
	const now = Date.now();
	const cached = incomingCache.get(instance);
	if (cached && cached.expiresAt > now) return cached.offers;
	const entry = { expiresAt: Infinity, offers: loadIncomingOffers(instance, token) };
	incomingCache.set(instance, entry);
	void entry.offers.then(() => {
		entry.expiresAt = Date.now() + 750;
	}, () => { if (incomingCache.get(instance) === entry) incomingCache.delete(instance); });
	return entry.offers;
}

export async function listIncomingChatCalls(session: SessionData) {
	const token = tokenFor("WHATSAPP_CALLS_INTERNAL_KEY");
	if (!token || !Number.isSafeInteger(session.userId) || session.userId <= 0) return [];
	const offers = await incomingOffers(session.instance, token);
	if (!offers.length) return [];
	const walletIds = (await walletsService.getUserWallets(session)).map(wallet => wallet.id);
	const chats = await database.wppChat.findMany({
		where: { instance: session.instance, isFinished: false, ...attendanceChatAudience(session, walletIds) },
		select: { id: true, contact: {
			select: { instance: true, name: true, phone: true, whatsappId: true, isBlocked: true, isDeleted: true, isOnlyAdmin: true }
		} }, orderBy: { id: "desc" }
	});
	const byPeer = new Map<string, { chatId: number; name: string }>();
	for (const chat of chats) {
		const peer = callablePeer(chat.contact, session);
		if (peer && chat.contact && !byPeer.has(peer)) byPeer.set(peer, { chatId: chat.id, name: chat.contact.name });
	}
	return offers.flatMap(({ peers, ...offer }) => {
		const chat = peers.map(peer => byPeer.get(peer)).find(candidate => candidate !== undefined);
		return chat ? [{ ...offer, ...chat }] : [];
	});
}

function scopeIncomingSnapshot(value: object, id: string) {
	const result = value as { calls?: unknown; media?: unknown };
	const calls = Array.isArray(result.calls) ? result.calls.filter(call => call?.id === id && call.direction === "INCOMING") : [];
	const media = calls.some(call => call.isOwner) && Array.isArray(result.media)
		? result.media.filter(event => event?.callId === id) : [];
	return { ...value, calls, media };
}

export async function operateChatCall(session: SessionData, chatId: number, tab: string, action: CallAction,
	callId: string, after: number, body?: { video: boolean } | { event: string }, incoming?: IncomingCallRoute) {
	const token = tokenFor("WHATSAPP_CALLS_INTERNAL_KEY");
	const disabled = () => {
		if (action === "snapshot") return unavailable;
		throw new WhatsAppControlError(409, "Chamadas indisponíveis para este atendimento.");
	};
	if (!token) return disabled();
	if (!Number.isSafeInteger(session.userId) || session.userId <= 0) {
		throw new WhatsAppControlError(404, "Atendimento ativo indisponível.");
	}
	// Check the current attendance audience on each operation, including media polls after a transfer.
	const chat = await database.wppChat.findFirst({
		where: { id: chatId, instance: session.instance, isFinished: false,
			OR: [attendanceChatAudience(session, []), { walletId: { not: null } }] },
		select: { userId: true, walletId: true,
			contact: { select: { instance: true, phone: true, whatsappId: true, isBlocked: true, isDeleted: true, isOnlyAdmin: true } },
			sector: { select: { defaultClientId: true } } }
	});
	if (!chat || (chat.walletId !== null && chat.userId !== session.userId &&
		!(await walletsService.hasMember(session.instance, chat.walletId, session.userId)))) {
		throw new WhatsAppControlError(404, "Atendimento ativo indisponível.");
	}
	const peerJid = callablePeer(chat.contact, session);
	if (!peerJid) return disabled();
	const last = incoming ? null : await database.wppMessage.findFirst({
		where: { chatId, instance: session.instance, clientId: { not: null } },
		select: { clientId: true }, orderBy: { id: "desc" }
	});
	const clientId = incoming?.clientId ?? last?.clientId ?? chat.sector?.defaultClientId;
	if (!clientId) return disabled();
	const client = await database.wppClient.findFirst({
		where: { id: clientId, instance: session.instance, isActive: true, type: "REMOTE" }, select: { remoteClientUrl: true }
	});
	const base = remoteControlBase(client?.remoteClientUrl ?? null);
	if (!base) return disabled();
	const owner = callOwnerToken(session, chatId, tab);
	const headers = { ...callHostHeaders(session.instance, clientId, token), "x-whatsapp-calls-owner": owner };
	const response = action === "snapshot" ? await requestHost(base, callHostPath, "get", headers, { peerJid, after })
		: action === "start" ? await requestHost(base, callHostPath + "/start", "post", headers, { peerJid }, { ...body, peerJid })
		: await requestHost(base, `${callHostPath}/${encodeURIComponent(callId)}/${action}`, "post", headers, { peerJid }, body);
	if (!response || typeof response !== "object" || Array.isArray(response) || action === "media" || action === "reject") return response;
	const result = incoming && action === "snapshot" ? scopeIncomingSnapshot(response, incoming.id) : response;

	const state = result as { call?: unknown; calls?: unknown };
	const scope = { instance: session.instance, chatId, clientId, userId: session.userId, ownerHash: owner };
	let recordingEnabled = callRecordingConfigured();
	if (recordingEnabled) {
		try {
			if (action === "start" || action === "accept") recordingEnabled = await claimCallRecording(scope, state.call);
			else if (action === "end") await observeCallRecording(scope, state.call);
			else if (Array.isArray(state.calls) && Date.now() >= (retryRecordingObservationAt.get(session.instance) ?? 0)) {
				for (const call of state.calls) await observeCallRecording(scope, call);
				retryRecordingObservationAt.delete(session.instance);
			}
		} catch {
			const now = Date.now();
			if (now >= (retryRecordingObservationAt.get(session.instance) ?? 0)) {
				Logger.warning("Não foi possível atualizar o histórico de gravação do WhatsApp.");
				retryRecordingObservationAt.set(session.instance, now + 5_000);
			}
			if (action === "start" || action === "accept") recordingEnabled = false;
		}
	}
	return { ...result, recordingEnabled };
}
