import { canonicalContactAvatarJid } from "./contact-avatars/contact-avatar-types";

export function avatarAccountPhone(value: unknown): string | null {
	const phone = typeof value === "string" ? value.trim().replace(/^\+/, "") : "";
	return /^\d{6,15}$/.test(phone) ? phone : null;
}

export function resolveAvatarJid(
	contact: { phone: unknown; whatsappId?: unknown },
	messageAddress?: string | null,
): string | null {
	const stored = typeof contact.whatsappId === "string" ? contact.whatsappId.trim() : "";
	if (stored.includes("@")) return canonicalContactAvatarJid(stored);
	const phone = avatarAccountPhone(contact.phone);
	if (phone) return phone + "@s.whatsapp.net";
	const messageJid = messageAddress ? canonicalContactAvatarJid(messageAddress) : null;
	return messageJid?.split("@")[0] === stored ? messageJid : null;
}
