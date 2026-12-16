import { Formatter, PhoneUtils } from "@in.pulse-crm/utils";

export interface ResolvedContactIdentity {
	name: string;
	phone: string | null;
	whatsappId: string;
}

export function normalizeContactPhone(phone?: string | null): string | null {
	if (!phone) return null;
	const digits = phone.replace(/\D/g, "");
	if (!digits) return null;
	return !phone.trim().startsWith("+") && /^[1-9]\d{9,10}$/.test(digits) ? `55${digits}` : digits;
}

export function contactPhoneAlternatives(phone: string): string[] {
	if (/^55[1-9]\d9[6-9]\d{7}$/.test(phone)) return [phone, phone.slice(0, 4) + phone.slice(5)];
	if (/^55[1-9]\d[6-9]\d{7}$/.test(phone)) return [phone, phone.slice(0, 4) + "9" + phone.slice(4)];
	return [phone];
}

export function registeredContactPhoneAlternatives(phone: string): string[] {
	const phones = /^55\d{10,11}$/.test(phone) ? contactPhoneAlternatives(phone) : [phone];
	// Older CRM registrations with DDD 55 could omit the country prefix.
	return /^5555\d{8,9}$/.test(phone) ? [...phones, ...phones.map((candidate) => candidate.slice(2))] : phones;
}

export default function resolveContactIdentity(
	identifier: string,
	contactName?: string | null
): ResolvedContactIdentity {
	const whatsappId = identifier.trim().replace(/^me:/, "");
	const digits = whatsappId.replace(/\D/g, "");
	const isPhoneIdentity = !whatsappId.includes("@") || /@(?:c\.us|s\.whatsapp\.net)$/i.test(whatsappId);
	const phone = isPhoneIdentity && PhoneUtils.isValid(digits) ? digits : null;
	const name = contactName?.trim() || (phone ? Formatter.phone(phone) : whatsappId);

	return { name, phone, whatsappId };
}
