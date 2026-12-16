import { normalizeDatabaseTenant } from "../../utils/database-tenant-context";

export interface ContactAvatarTarget {
	instance: string;
	clientId: number;
	sessionKey: string;
	contactId: number;
	jid: string;
}

export type ContactAvatarProviderResult = { status: "photo"; url: string } | { status: "absent" | "unavailable" };
export type ContactAvatarVariant = "preview" | "image";
export type ContactAvatarOriginalContentType = "image/jpeg" | "image/png" | "image/webp";
export type ContactAvatarOriginal = { key: string };
export type ContactAvatarRefreshCause = "due" | "conversation-start";
const DAY_MS = 24 * 60 * 60 * 1000;
export const CONTACT_AVATAR_REFRESH_MS = 7 * DAY_MS;
export const CONTACT_AVATAR_MAX_AGE_MS = 8 * DAY_MS;
export const CONTACT_AVATAR_PROVIDER_INTERVAL_MS = 3000;
export type ContactAvatarState = {
	state: "available" | "pending" | "unavailable";
	version?: string;
	hasOriginal?: boolean;
	retryAfterMs?: number;
};

export function canonicalContactAvatarJid(jid: string): string | null {
	const match = /^(\d{5,30})(?::\d{1,6})?@(s\.whatsapp\.net|c\.us|lid)$/i.exec(jid.trim());
	const user = match?.[1], domain = match?.[2]?.toLowerCase();
	if (!user || !domain) return null;
	return `${user}@${domain === "c.us" ? "s.whatsapp.net" : domain}`;
}

export function normalizeContactAvatarTarget(target: ContactAvatarTarget): ContactAvatarTarget | null {
	const jid = canonicalContactAvatarJid(target.jid);
	const validId = (value: number) => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
	if (!jid || !normalizeDatabaseTenant(target.instance) || !validId(target.clientId) || !validId(target.contactId) ||
		!/^[a-f0-9]{64}$/.test(target.sessionKey)) return null;
	return { ...target, jid };
}

export function contactAvatarKey(target: Pick<ContactAvatarTarget, "clientId" | "sessionKey" | "jid">): string {
	return `${target.clientId}/${target.sessionKey}/${canonicalContactAvatarJid(target.jid) ?? target.jid}`;
}
