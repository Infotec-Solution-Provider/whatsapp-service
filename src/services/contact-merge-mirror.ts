import instances from "./instances.service";

interface ContactIdentity {
	id: number;
	phone: string | null;
	customerId: number | null;
	isDeleted: boolean;
}
interface MirrorContact {
	id: number;
	phone: string | null;
	customer_id: number | null;
	is_deleted: number;
}
interface MirrorLinks {
	chatIds: number[];
	messageIds: number[];
}

const mirrorTables = ["wpp_contacts", "wpp_chats", "wpp_messages", "wpp_last_messages"];
const mirrorQuery = <T>(instance: string, sql: string, params: unknown[]) =>
	instances.executeQuery<T>(instance, sql, params, { timeoutMs: 5000 });

const CONTACTS = "SELECT id, phone, customer_id, is_deleted FROM wpp_contacts WHERE instance = ? AND id IN (?, ?)";

function sameCustomer(a: number | null, b: number | null) {
	return (a === null || a <= 0 ? null : a) === (b === null || b <= 0 ? null : b);
}

async function readMirroredLinks(instance: string, contactId: number): Promise<MirrorLinks> {
	const chats = await mirrorQuery<{ id: number }[]>(instance,
		"SELECT original_id AS id FROM wpp_chats WHERE instance = ? AND contact_id = ? LIMIT 10001", [instance, contactId]);
	const messages = await mirrorQuery<{ id: number }[]>(instance,
		"SELECT id FROM wpp_messages WHERE instance = ? AND contact_id = ? LIMIT 10001", [instance, contactId]);
	return { chatIds: chats.map(chat => Number(chat.id)), messageIds: messages.map(message => Number(message.id)) };
}

function containsLinks(expected: MirrorLinks, actual: MirrorLinks, allowExtra: boolean) {
	if (!allowExtra && (actual.chatIds.length !== expected.chatIds.length || actual.messageIds.length !== expected.messageIds.length)) {
		return false;
	}
	const chatIds = new Set(actual.chatIds);
	const messageIds = new Set(actual.messageIds);
	return expected.chatIds.every(id => chatIds.has(id)) && expected.messageIds.every(id => messageIds.has(id));
}

async function moveMirroredLinks(instance: string, sourceId: number, targetId: number, links: MirrorLinks) {
	const verify = [];
	for (const [table, key, ids] of [
		["wpp_chats", "original_id", links.chatIds],
		["wpp_messages", "id", links.messageIds]
	] as const) {
		for (let offset = 0; offset < ids.length; offset += 400) {
			const batch = ids.slice(offset, offset + 400);
			const placeholders = batch.map(() => "?").join(", ");
			await mirrorQuery(instance, `UPDATE ${table} SET contact_id = ?
				WHERE instance = ? AND contact_id = ? AND ${key} IN (${placeholders})`,
			[targetId, instance, sourceId, ...batch]);
			verify.push({ table, key, batch, placeholders });
		}
	}
	for (const { table, key, batch, placeholders } of verify) {
		const observed = await mirrorQuery<{ total: number }[]>(instance,
			`SELECT COUNT(*) AS total FROM ${table} WHERE instance = ? AND contact_id = ? AND ${key} IN (${placeholders})`,
			[instance, targetId, ...batch]);
		if (Number(observed[0]?.total) !== batch.length) throw new Error("CONTACT_MERGE_MIRROR_LINK_MISSING");
	}
}

export async function verifyContactMergeMirror(instance: string, source: ContactIdentity, target: ContactIdentity, links: MirrorLinks) {
	try {
		const tables = await mirrorQuery<{ tableName: string; engine: string }[]>(instance,
			`SELECT TABLE_NAME AS tableName, ENGINE AS engine FROM information_schema.TABLES
			WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?, ?, ?)`, mirrorTables);
		if (tables.length !== mirrorTables.length || tables.some(table => table.engine !== "InnoDB")) return false;
		const nullable = await mirrorQuery<{ nullable: string }[]>(instance,
			`SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS
			WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wpp_contacts' AND COLUMN_NAME = 'phone'`, []);
		if (nullable[0]?.nullable !== "YES") return false;
		const rows = await mirrorQuery<MirrorContact[]>(instance, CONTACTS, [instance, source.id, target.id]);
		const checkedContacts = [source, target].every(contact => rows.some(row => row.id === contact.id &&
			row.phone === contact.phone && Boolean(row.is_deleted) === contact.isDeleted &&
			sameCustomer(row.customer_id, contact.customerId)));
		return checkedContacts && containsLinks(links, await readMirroredLinks(instance, source.id), false);
	} catch {
		return false;
	}
}

const messageProjection = [
	"chat_id", "message_id", "from", "to", "type", "body", "timestamp", "status", "file_id",
	"file_name", "file_type", "file_size", "user_id", "billing_category", "client_id", "sent_at"
];

function rebuildLastMessage() {
	const columns = messageProjection.map(column => `\`${column}\``);
	const source = messageProjection.map(column => column === "message_id" ? "m.id" : `m.\`${column}\``);
	// sent_at is updated last. MySQL evaluates ON DUPLICATE KEY assignments left to right.
	const newer = "VALUES(sent_at) > wpp_last_messages.sent_at OR (VALUES(sent_at) = wpp_last_messages.sent_at AND VALUES(message_id) > wpp_last_messages.message_id)";
	const updates = [...columns.filter(column => column !== "`message_id`" && column !== "`sent_at`"),
		"`message_id`", "`sent_at`"]
		.map(column => `${column} = IF(${newer}, VALUES(${column}), wpp_last_messages.${column})`);
	return `INSERT INTO wpp_last_messages (instance, contact_id, ${columns.join(", ")})
		SELECT m.instance, m.contact_id, ${source.join(", ")} FROM wpp_messages m
		WHERE m.instance = ? AND m.contact_id = ? ORDER BY m.sent_at DESC, m.id DESC LIMIT 1
		ON DUPLICATE KEY UPDATE ${updates.join(", ")}`;
}

export async function reconcileContactMergeMirror(instance: string, source: ContactIdentity, target: ContactIdentity, links: MirrorLinks) {
	const rows = await mirrorQuery<MirrorContact[]>(instance, CONTACTS, [instance, source.id, target.id]);
	const oldSource = rows.find(row => row.id === source.id);
	const oldTarget = rows.find(row => row.id === target.id);
	const customerId = target.customerId && target.customerId > 0 ? target.customerId : source.customerId;
	if (!oldSource || !oldTarget || oldTarget.phone !== target.phone || Boolean(oldTarget.is_deleted) ||
		(!sameCustomer(oldTarget.customer_id, target.customerId) && !sameCustomer(oldTarget.customer_id, customerId)) ||
		(!sameCustomer(oldSource.customer_id, source.customerId)) ||
		(oldSource.phone !== source.phone && !(oldSource.phone === null && Boolean(oldSource.is_deleted)))) {
		throw new Error("CONTACT_MERGE_MIRROR_CONFLICT");
	}
	const currentLinks = await readMirroredLinks(instance, source.id);
	const expectedChats = new Set(links.chatIds);
	const expectedMessages = new Set(links.messageIds);
	if (currentLinks.chatIds.some(id => !expectedChats.has(id)) || currentLinks.messageIds.some(id => !expectedMessages.has(id))) {
		throw new Error("CONTACT_MERGE_MIRROR_NEW_SOURCE_LINKS");
	}
	await moveMirroredLinks(instance, source.id, target.id, links);
	await mirrorQuery(instance, rebuildLastMessage(), [instance, target.id]);
	if (!sameCustomer(oldTarget.customer_id, customerId)) {
		await mirrorQuery(instance, "UPDATE wpp_contacts SET customer_id = ? WHERE instance = ? AND id = ? AND customer_id <=> ?", [
			customerId, instance, target.id, oldTarget.customer_id
		]);
	}
	await mirrorQuery(instance, "UPDATE wpp_contacts SET phone = NULL, is_deleted = 1 WHERE instance = ? AND id = ? AND phone = ?", [
		instance, source.id, source.phone
	]);
	await mirrorQuery(instance, "DELETE FROM wpp_last_messages WHERE instance = ? AND contact_id = ?", [
		instance, source.id
	]);
	const remaining = await mirrorQuery<{ pending: number }[]>(instance,
		`SELECT (SELECT COUNT(*) FROM wpp_chats WHERE instance = ? AND contact_id = ?)
		+ (SELECT COUNT(*) FROM wpp_messages WHERE instance = ? AND contact_id = ?)
		+ (SELECT COUNT(*) FROM wpp_last_messages WHERE instance = ? AND contact_id = ?) AS pending`,
		[instance, source.id, instance, source.id, instance, source.id]);
	const verify = await mirrorQuery<MirrorContact[]>(instance, CONTACTS, [instance, source.id, target.id]);
	if (Number(remaining[0]?.pending) !== 0 ||
		!verify.some(row => row.id === source.id && row.phone === null && Boolean(row.is_deleted)) ||
		!verify.some(row => row.id === target.id && row.phone === target.phone && !Boolean(row.is_deleted) &&
			sameCustomer(row.customer_id, customerId))) {
		throw new Error("CONTACT_MERGE_MIRROR_VERIFICATION_FAILED");
	}
}
