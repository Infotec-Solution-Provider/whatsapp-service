import type { Prisma, WppChat, WppContact } from "@prisma/client";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { INCOMING_CALL_OPENING_PREFIX } from "../message-flow/incoming-event";

type Reader = Pick<Prisma.TransactionClient, "wppChat" | "$queryRawUnsafe">;
type ChannelReader = Reader & Pick<Prisma.TransactionClient, "wppClient">;
interface Origin {
	id: number;
	channelId: number | null;
}

export function findChatForContactChannel(
	db: ChannelReader,
	channelId: number,
	contact: Pick<WppContact, "instance" | "id">
) {
	return withDatabaseTenant(contact.instance, async () => {
		const client = await db.wppClient.findFirst({
			where: { id: channelId, instance: contact.instance },
			select: { sectors: { where: { instance: contact.instance }, select: { id: true } } }
		});
		return client
			? openChatForChannel(
					db,
					contact.instance,
					contact.id,
					channelId,
					client.sectors.map((s) => s.id)
				)
			: null;
	});
}

/** Reuse sectorless chats only when the recorded channel identifies a unique candidate. */
export function findLegacyChatReassignmentCandidate(
	db: ChannelReader,
	channelId: number,
	contact: Pick<WppContact, "instance" | "id">
): Promise<{ chat: WppChat; sectorId: number | null } | null> {
	const { instance, id: contactId } = contact;
	return withDatabaseTenant(instance, async () => {
		const chats = await db.wppChat.findMany({
			where: {
				instance, contactId, isFinished: false, isSchedule: false, startedAt: { not: null },
				sectorId: null, userId: { gt: 0 }, walletId: null, botId: null, agentId: null
			}
		});
		if (!chats.length) return null;
		const origins = await readChatChannelOrigins(db, instance, chats.map(chat => chat.id));
		const matching = chats.filter(chat => origins.get(chat.id) === channelId);
		if (matching.length !== 1) return null;
		const client = await db.wppClient.findFirst({
			where: { id: channelId, instance },
			select: { sectors: { where: { instance }, select: { id: true } } }
		});
		if (!client) return null;
		return { chat: matching[0]!, sectorId: client.sectors.length === 1 ? client.sectors[0]!.id : null };
	});
}

/** A pinned session or the first public message with a provider number identifies the origin.
 * Old outbound chats may contain only internal notes until the first customer message.
 */
export async function openChatForChannel(
	db: Reader,
	instance: string,
	contactId: number,
	channelId: number,
	sectorIds: number[]
) {
	if (!sectorIds.length) return null;
	const chats = await db.wppChat.findMany({
		where: { instance, contactId, isFinished: false, sectorId: { in: sectorIds } },
		orderBy: { id: "desc" }
	});
	if (!chats.length) return null;
	const channels = await readChatChannelOrigins(db, instance, chats.map((chat) => chat.id));
	return (
		chats.find((chat) => channels.get(chat.id) === channelId) ??
		chats.find((chat) => channels.has(chat.id) && channels.get(chat.id) === null) ??
		null
	);
}

export async function readChatChannelOrigins(
	db: Pick<Reader, "$queryRawUnsafe">, instance: string, ids: number[], { inTransaction = false } = {}
) {
	if (!ids.length) return new Map<number, number | null>();
	const firstPublicChannel =
		"(SELECT m.client_id FROM messages m WHERE m.instance=? AND m.chat_id=c.id AND m.client_id IS NOT NULL " +
		"AND ((m.`from`='system' AND m.wwebjs_id LIKE '" + INCOMING_CALL_OPENING_PREFIX + "%') OR (" +
		"m.`from`<>'' AND m.`from` NOT REGEXP '^(system|thirdparty:)' " +
		"AND m.type NOT REGEXP '^(system|thirdparty|reaction|revoked|protocol|ciphertext|notification|call_log)(:|$)')) " +
		"ORDER BY m.id LIMIT 1)";
	const scope = " WHERE c.instance=? AND c.id IN (" + ids.map(() => "?").join(",") + ")";
	const readWithoutTriage = () => db.$queryRawUnsafe<Origin[]>(
		"SELECT c.id," + firstPublicChannel + " AS channelId FROM chats c" + scope,
		instance, instance, ...ids
	);
	const readWithTriage = () => db.$queryRawUnsafe<Origin[]>(
		"SELECT c.id, COALESCE(s.channel_id," + firstPublicChannel + ") AS channelId " +
			"FROM chats c LEFT JOIN triage_sessions s ON s.instance=? AND s.chat_id=c.id" + scope,
		instance, instance, instance, ...ids
	);
	const mapOrigins = (origins: Origin[]) =>
		new Map(origins.map((row) => [Number(row.id), row.channelId == null ? null : Number(row.channelId)]));
	if (inTransaction) {
		// A missing optional table can abort Prisma's transaction before a fallback query.
		const table = tenantSqlEnabled() ? "wpp_runtime_triage_sessions" : "triage_sessions";
		const present = await db.$queryRawUnsafe<unknown[]>(
			"SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1",
			table
		);
		return mapOrigins(await (present.length ? readWithTriage() : readWithoutTriage()));
	}
	let origins: Origin[];
	try {
		origins = await readWithTriage();
	} catch (error) {
		// A disabled, unmigrated installation still knows the numbers of its ordinary chats.
		const e = error as {
			code?: string;
			errno?: number;
			message?: string;
			meta?: { code?: string; message?: string };
		};
		if (
			!(
				(e.code === "ER_NO_SUCH_TABLE" || e.errno === 1146 || e.meta?.code === "1146") &&
				/\b(?:wpp_runtime_)?triage_sessions\b/.test(e.meta?.message ?? e.message ?? "")
			)
		)
			throw error;
		origins = await readWithoutTriage();
	}
	return mapOrigins(origins);
}
