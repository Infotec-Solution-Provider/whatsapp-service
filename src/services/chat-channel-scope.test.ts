import assert from "node:assert/strict";
import { test } from "node:test";
import { findLegacyChatReassignmentCandidate, readChatChannelOrigins } from "./chat-channel-scope";

test("the confirmation transaction chooses the query before accessing optional triage tables", async (t) => {
	const previous = process.env["WHATSAPP_STORAGE"];
	t.after(() => {
		if (previous === undefined) delete process.env["WHATSAPP_STORAGE"];
		else process.env["WHATSAPP_STORAGE"] = previous;
	});
	for (const [storage, table, present] of [
		["central", "triage_sessions", false],
		["tenant-sql", "wpp_runtime_triage_sessions", true],
	] as const) {
		process.env["WHATSAPP_STORAGE"] = storage;
		const queries: { sql: string; args: unknown[] }[] = [];
		const db = { $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
			queries.push({ sql, args });
			if (sql.includes("information_schema.TABLES")) return present ? [{ present: 1 }] : [];
			assert.equal(sql.includes("JOIN triage_sessions"), present);
			return [{ id: 42, channelId: present ? 11 : null }];
		} } as unknown as Parameters<typeof readChatChannelOrigins>[0];
		const origins = await readChatChannelOrigins(db, "fixture", [42], { inTransaction: true });
		assert.equal(queries.length, 2);
		assert.match(queries[0]!.sql, /TABLE_SCHEMA=DATABASE\(\)/);
		assert.deepEqual(queries[0]!.args, [table]);
		assert.deepEqual([...origins], [[42, present ? 11 : null]]);
	}
});

const contact = { instance: "fixture", id: 71 };
const chat = { id: 51, instance: contact.instance, userId: 87, sectorId: null };

function fixture(origins: Array<number | null>, sectors: number[], hasChannel = true) {
	const chats = origins.map((_, index) => ({ ...chat, id: chat.id + index }));
	return {
		wppChat: { findMany: async ({ where }: { where: Record<string, unknown> }) => {
			assert.deepEqual(where, {
				instance: "fixture", contactId: 71, isFinished: false, isSchedule: false, startedAt: { not: null },
				sectorId: null, userId: { gt: 0 }, walletId: null, botId: null, agentId: null
			});
			return chats;
		} },
		wppClient: { findFirst: async ({ where }: { where: Record<string, unknown> }) => {
			assert.deepEqual(where, { id: 5, instance: "fixture" });
			return hasChannel ? { sectors: sectors.map(id => ({ id })) } : null;
		} },
		$queryRawUnsafe: async () => chats.map(({ id }, index) => ({ id, channelId: origins[index] })),
	} as unknown as Parameters<typeof findLegacyChatReassignmentCandidate>[0];
}

test("reuses a unique sectorless chat with the same recorded channel", async () => {
	assert.deepEqual(await findLegacyChatReassignmentCandidate(fixture([5, 11], [16]), 5, contact), { chat, sectorId: 16 });
});

test("keeps its sector undecided when the known channel has multiple sectors", async () => {
	assert.deepEqual(await findLegacyChatReassignmentCandidate(fixture([5], [16, 19]), 5, contact), { chat, sectorId: null });
});

test("does not guess the channel, a missing asset or an ambiguous chat", async () => {
	assert.equal(await findLegacyChatReassignmentCandidate(fixture([11, null], [16]), 5, contact), null);
	assert.equal(await findLegacyChatReassignmentCandidate(fixture([5, 5], [16]), 5, contact), null);
	assert.equal(await findLegacyChatReassignmentCandidate(fixture([5], [16], false), 5, contact), null);
});
