import { createHash } from "node:crypto";
import { Logger } from "@in.pulse-crm/utils";
import type { WppContact } from "@prisma/client";
import type { SessionData } from "../sdk-local";
import RemoteWhatsappClient from "../whatsapp-client/remote-whatsapp-client";
import WWEBJSWhatsappClient from "../whatsapp-client/wwebjs-whatsapp-client";
import { avatarAccountPhone, resolveAvatarJid } from "./contact-avatar-identity";
import { ContactAvatarToken } from "./contact-avatar-token";
import { originalAvatarStorageEnabled, readOriginalAvatarFile } from "./contact-avatars/contact-avatar-files";
import {
	ContactAvatarService, contactAvatarKey, type ContactAvatarTarget,
} from "./contact-avatars/contact-avatar.service";
import prismaService from "./prisma.service";
import whatsappService from "./whatsapp.service";

type AvatarContact = Pick<WppContact, "id" | "instance" | "phone" | "whatsappId" | "isOnlyAdmin" | "isDeleted" | "avatarUrl">;
type AvatarChat = {
	id: number;
	instance: string;
	type: unknown;
	sectorId: number | null;
	isFinished: boolean;
	avatarUrl: string | null;
	contact: AvatarContact | null;
};

function configuredToken(): ContactAvatarToken | null {
	const secret = process.env["CONTACT_AVATAR_URL_KEY"] ?? "";
	const value = process.env["CONTACT_AVATAR_PUBLIC_BASE_URL"];
	if (!/^[a-f0-9]{64}$/i.test(secret) || !value) return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
		return new ContactAvatarToken(Buffer.from(secret, "hex"), url.href.replace(/\/+$/, ""));
	} catch {
		return null;
	}
}

const token = configuredToken();
const enabledInstances = token ? (process.env["CONTACT_AVATAR_INSTANCES"] ?? "")
	.split(",").map(value => value.trim()).filter(Boolean) : [];
const enabled = new Set(enabledInstances);
const providerHosts = new Set((process.env["CONTACT_AVATAR_REMOTE_HOSTS"] ?? "")
	.split(",").map(value => value.trim().replace(/\/+$/, "")).filter(Boolean));
const directLookups = new WeakSet<WWEBJSWhatsappClient>();

export const contactAvatarsEnabled = (instance: string) => enabled.has(instance);

function channel(instance: string, clientId: number) {
	const client = whatsappService.getClient(clientId);
	if (!client || client.instance !== instance) return null;
	let origin: string | null = null;
	let account: string | null = null;
	if (client instanceof RemoteWhatsappClient && client.profilePictureHost && providerHosts.has(client.profilePictureHost)) {
		origin = client.profilePictureHost;
		account = avatarAccountPhone(client.phone);
	} else if (client instanceof WWEBJSWhatsappClient && client.isReady) {
		origin = "wwebjs:" + client.name;
		account = avatarAccountPhone(client.wwebjs.info?.wid?.user);
	}
	if (!origin || !account) return null;
	const sessionKey = createHash("sha256").update(origin).update("\0").update(account).digest("hex");
	return { client, sessionKey, account };
}

const avatars = new ContactAvatarService({
	instances: enabledInstances,
	logMetrics: values => Logger.info("[contact-avatars] " + JSON.stringify(values)),
	async readProfile(target, signal, variant) {
		const scope = channel(target.instance, target.clientId);
		if (!scope || scope.sessionKey !== target.sessionKey) return { status: "unavailable" };
		const { client, account } = scope;
		if (client instanceof RemoteWhatsappClient) {
			const result = await client.readContactProfile(target.jid, account, signal, variant);
			return result.status === "unsupported" ? { status: "unavailable" } : result;
		}
		if (variant === "preview" && client instanceof WWEBJSWhatsappClient) {
			// WWEBJS returns an empty result for several failures. Keep any valid
			// cached image until it can be revalidated or reaches its retention limit.
			const jid = target.jid.replace(/@s\.whatsapp\.net$/, "@c.us");
			if (directLookups.has(client)) return { status: "unavailable" };
			directLookups.add(client);
			try {
				const url = await client.wwebjs.getProfilePicUrl(jid);
				if (!signal.aborted && url && channel(target.instance, target.clientId)?.sessionKey === target.sessionKey) {
					return { status: "photo", url };
				}
			} finally {
				directLookups.delete(client);
			}
		}
		return { status: "unavailable" };
	},
});

export const startContactAvatarWorker = () => avatars.start();
export const stopContactAvatarWorker = () => avatars.stop();

function makeTarget(instance: string, clientId: number, contact: AvatarContact, address?: string) {
	if (contact.instance !== instance || contact.isDeleted) return null;
	const jid = resolveAvatarJid(contact, address);
	const scope = jid && channel(instance, clientId);
	if (!jid || !scope) return null;
	return { instance, clientId, sessionKey: scope.sessionKey, contactId: contact.id, jid };
}

export function scheduleContactAvatar(instance: string, clientId: number | null, contact: AvatarContact, address?: string) {
	if (!contactAvatarsEnabled(instance) || !clientId) return;
	const target = makeTarget(instance, clientId, contact, address);
	if (target) void avatars.requestRefresh([target], "conversation-start").catch(() => {
		Logger.info("[contact-avatars] Falha ao agendar atualização de foto de contato");
	});
}

export function messageAvatarAddress(message: { from: string; to: string }) {
	return message.from.startsWith("me:") ? message.to : message.from;
}

async function resolveTargets(session: SessionData, chats: readonly AvatarChat[]) {
	const eligible = chats.filter(chat =>
		chat.instance === session.instance && chat.contact?.instance === session.instance &&
		!chat.contact.isDeleted && (session.role === "ADMIN" || !chat.contact.isOnlyAdmin)
	);
	if (!eligible.length) return new Map<number, ContactAvatarTarget>();

	const groups = await prismaService.wppMessage.groupBy({
		by: ["chatId"],
		where: {
			instance: session.instance,
			chatId: { in: eligible.map(chat => chat.id) },
			clientId: { not: null },
		},
		_max: { id: true },
	});
	const messageIds = groups.flatMap(group => group._max.id === null ? [] : [group._max.id]);
	const latest = messageIds.length ? await prismaService.wppMessage.findMany({
		where: { instance: session.instance, id: { in: messageIds } },
		select: { id: true, chatId: true, clientId: true, from: true, to: true },
	}) : [];
	const messageByChat = new Map(latest.map(message => [message.chatId, message]));
	const sectors = [...new Set(eligible.flatMap(chat =>
		chat.type === "ACTIVE" && !chat.isFinished && chat.sectorId && !messageByChat.has(chat.id) ? [chat.sectorId] : []
	))];
	const defaults = sectors.length ? await prismaService.wppSector.findMany({
		where: { instance: session.instance, id: { in: sectors } },
		select: { id: true, defaultClientId: true },
	}) : [];
	const clientBySector = new Map(defaults.map(sector => [sector.id, sector.defaultClientId]));

	const targets = new Map<number, ContactAvatarTarget>();
	for (const chat of eligible) {
		const message = messageByChat.get(chat.id);
		const clientId = message?.clientId ?? clientBySector.get(chat.sectorId ?? 0);
		if (!clientId || !chat.contact) continue;
		const target = makeTarget(session.instance, clientId, chat.contact, message && messageAvatarAddress(message));
		if (target) targets.set(chat.id, target);
	}
	return targets;
}

export async function presentContactAvatars<T extends AvatarChat>(session: SessionData, chats: readonly T[]) {
	if (!token || !contactAvatarsEnabled(session.instance) || !chats.length) return chats;
	const signer = token;
	const clean = (chat: T) => ({
		...chat, avatarUrl: null, avatarEligible: false, avatarOriginalAvailable: false,
		contact: chat.contact ? { ...chat.contact, avatarUrl: null } : null,
	});
	try {
		const targets = await resolveTargets(session, chats);
		const cache = await avatars.listCached(session.instance, [...targets.values()]);
		const originalsConfigured = originalAvatarStorageEnabled();
		return chats.map(chat => {
			const target = targets.get(chat.id);
			if (!target) return clean(chat);
			const avatar = cache.get(contactAvatarKey(target));
			const avatarUrl = avatar?.version ? signer.url(target, avatar.version) : null;
			return { ...clean(chat), avatarEligible: !chat.isFinished, avatarUrl,
				avatarOriginalAvailable: originalsConfigured && avatar?.hasOriginal === true };
		});
	} catch {
		Logger.info("[contact-avatars] Cache de fotos indisponível para a lista de conversas");
		return chats.map(clean);
	}
}

export async function cachedMonitorAvatars(session: SessionData, ids: number[]) {
	if (!contactAvatarsEnabled(session.instance) || !ids.length) return null;
	try {
		const chats = await prismaService.wppChat.findMany({
			where: { instance: session.instance, id: { in: ids } },
			include: { contact: true },
		});
		const presented = await presentContactAvatars(session, chats);
		return new Map(presented.map(chat => [chat.id, chat.avatarUrl]));
	} catch {
		return new Map<number, string | null>();
	}
}

export async function cachedDirectoryAvatars(session: SessionData, ids: number[]) {
	if (!token || !contactAvatarsEnabled(session.instance)) return null;
	const pictures = new Map<number, string>();
	if (!ids.length) return pictures;
	try {
		const sector = await prismaService.wppSector.findFirst({
			where: { instance: session.instance, id: session.sectorId },
			select: { defaultClientId: true },
		});
		const clientId = sector?.defaultClientId;
		if (!clientId || !channel(session.instance, clientId)) return pictures;
		const contacts = await prismaService.wppContact.findMany({
			where: {
				instance: session.instance,
				id: { in: ids },
				isDeleted: false,
				...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }),
			},
			select: { id: true, instance: true, phone: true, whatsappId: true, isDeleted: true, isOnlyAdmin: true, avatarUrl: true },
		});
		const targets = contacts.flatMap(contact => {
			const target = makeTarget(session.instance, clientId, contact);
			return target ? [target] : [];
		});
		const cache = await avatars.listCached(session.instance, targets);
		for (const target of targets) {
			const avatar = cache.get(contactAvatarKey(target));
			if (avatar?.version) pictures.set(target.contactId, token.url(target, avatar.version));
		}
	} catch {
		// Directory results remain available while the photo cache is offline.
	}
	return pictures;
}

export async function refreshContactAvatar(session: SessionData, chat: AvatarChat) {
	const unsupported = { status: "unsupported", avatarUrl: null } as const;
	if (!token || !contactAvatarsEnabled(session.instance) || chat.isFinished) return unsupported;
	try {
		const target = (await resolveTargets(session, [chat])).get(chat.id);
		if (!target) return unsupported;
		await avatars.requestRefresh([target]);
		const { state, version, hasOriginal, retryAfterMs } = await avatars.getState(target);
		return { status: state, avatarUrl: version ? token.url(target, version) : null,
			avatarOriginalAvailable: originalAvatarStorageEnabled() && hasOriginal === true, retryAfterMs };
	} catch {
		Logger.info("[contact-avatars] Cache de fotos indisponível para atualizar a conversa");
		return { status: "pending", avatarUrl: null, retryAfterMs: 4_000 } as const;
	}
}

export async function readContactAvatar(value: string) {
	const claim = token?.read(value);
	if (!claim || !contactAvatarsEnabled(claim.target.instance)) return null;
	const scope = channel(claim.target.instance, claim.target.clientId);
	if (!scope || scope.sessionKey !== claim.target.sessionKey) return null;
	try {
		const image = await avatars.readImage(claim.target, claim.version);
		return image ? { ...image, version: claim.version } : null;
	} catch {
		return null;
	}
}

export async function readOriginalContactAvatar(session: SessionData, chat: AvatarChat, signal: AbortSignal) {
	if (!contactAvatarsEnabled(session.instance) || !originalAvatarStorageEnabled()) return null;
	try {
		const target = (await resolveTargets(session, [chat])).get(chat.id);
		const original = target ? await avatars.readOriginal(target) : null;
		return original ? await readOriginalAvatarFile(session.instance, original.key, signal) : null;
	} catch {
		if (!signal.aborted) Logger.info("[contact-avatars] A foto original está indisponível no serviço de arquivos");
		return null;
	}
}
