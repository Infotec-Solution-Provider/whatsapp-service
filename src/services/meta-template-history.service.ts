import axios from "axios";
import type { WppMessage } from "@prisma/client";
import type { SessionData } from "../sdk-local/types/auth.types";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { metaTable } from "./meta-template-replies.service";
import type { Snapshot, StoredTarget } from "./meta-template-delivery.service";
import database from "./prisma.service";

type Interaction = { snapshot: Snapshot | string; target: StoredTarget | string | null; userId: number | null };
type Message = Pick<WppMessage, "id" | "contactId" | "chatId" | "clientId" | "instance" | "type">;

// Call only after the normal message/portfolio access check. Each request, including media,
// is re-scoped to the original channel and the contact on the readable message.
export async function templateHistory(session: SessionData, message: Message, mediaIndex?: number) {
	const { instance, userId, role } = session;
	const { id, contactId, clientId, chatId, type } = message;
	if (!contactId || !clientId || instance !== message.instance || !["template", "button", "interactive"].includes(type)) return null;
	const delivery = metaTable(instance, "deliveries");
	const reply = metaTable(instance, "replies");
	return withDatabaseTenant(instance, async () => {
		const outgoing = type === "template";
		const [row] = await database.$queryRawUnsafe<Interaction[]>(
			`SELECT d.snapshot, r.target, d.user_id AS userId
			FROM ${delivery} d ${outgoing ? "LEFT" : "INNER"} JOIN ${reply} r
			ON d.message_id=r.message_id AND d.instance=r.instance AND d.client_id=r.client_id
			${outgoing ? "AND JSON_EXTRACT(r.target,'$.cardIndex') IS NOT NULL" : ""}
			WHERE d.instance=? AND d.client_id=? AND d.contact_id=? AND ${outgoing ? "d.message_id" : "r.incoming_id"}=?
			ORDER BY r.incoming_id DESC LIMIT 1`, instance, clientId, contactId, id
		);
		if (!row) return null;
		if (role !== "ADMIN") {
			if (chatId) {
				const chat = await database.wppChat.findFirst({ where: { instance, id: chatId, contactId, userId }, select: { id: true } });
				if (!chat) return null;
			} else if (!outgoing || row.userId !== userId) return null;
		}
		const snapshot: Snapshot = typeof row.snapshot === "string" ? JSON.parse(row.snapshot) : row.snapshot;
		const target: StoredTarget | null = typeof row.target === "string" ? JSON.parse(row.target) : row.target;
		if (mediaIndex != null) {
			const card = snapshot.cards?.[mediaIndex];
			if (!card?.mediaId || !/^[1-9]\d{0,31}$/.test(card.mediaId)) return null;
			const channel = await database.wppClient.findFirst({
				where: { id: clientId, instance, type: "WABA", isActive: true }, select: { WABAPhoneId: true, WABAToken: true }
			});
			if (!channel?.WABAToken || !channel.WABAPhoneId) return null;
			return readMedia(card.mediaId, card.format, channel.WABAPhoneId, channel.WABAToken);
		}
		const cards = snapshot.cards?.map(({ body, format, buttons, mediaId }) => ({ body, format, buttons, hasMedia: !!mediaId })) ?? [];
		const review = !outgoing && type === "interactive" ? target?.review ?? [] : [];
		if (!cards.length && !review.length) return null;
		const [contact] = review.some(f => f.crm) ? await database.$queryRawUnsafe<{ customerId: number | null }[]>(
			"SELECT customer_id AS customerId FROM contacts WHERE instance=? AND id=? AND is_deleted=0 LIMIT 1",
			instance, contactId
		) : [];
		return { cards, selectedIndex: target?.cardIndex, review, customerId: contact?.customerId ?? null };
	});
}

async function readMedia(id: string, format: string, phone: string, token: string) {
	const options = { headers: { Authorization: "Bearer " + token }, timeout: 12_000, maxRedirects: 0 };
	try {
		const { data } = await axios.get("https://graph.facebook.com/v26.0/" + id, {
			...options, maxContentLength: 16_384, params: { phone_number_id: phone }
		});
		if (data?.id !== id || !(format === "VIDEO" ? ["video/mp4"] : ["image/jpeg", "image/png"]).includes(data.mime_type)) return null;
		const url = new URL(data.url);
		if (url.protocol !== "https:" || url.port || url.username || url.password ||
			!(url.hostname === "lookaside.fbsbx.com" || url.hostname.endsWith(".fbcdn.net"))) return null;
		const result = await axios.get<Buffer>(url.href, { ...options, responseType: "arraybuffer", maxContentLength: 16 * 1024 * 1024 });
		if (result.headers["content-type"]?.split(";")[0] !== data.mime_type) return null;
		return { bytes: result.data, mime: String(data.mime_type) };
	} catch {
		// Links expire. Never surface provider URLs, credentials or provider error bodies.
		return null;
	}
}
