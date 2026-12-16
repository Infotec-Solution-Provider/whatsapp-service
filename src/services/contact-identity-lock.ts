import { createHash } from "node:crypto";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { contactPhoneAlternatives, normalizeContactPhone } from "../utils/resolve-contact-identity";

type RawReader = { $queryRawUnsafe<T>(query: string, ...values: unknown[]): PromiseLike<T> };
type RawWriter = { $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<number> };

const missingTable = (error: unknown): boolean => {
	if (!error || typeof error !== "object") return false;
	const failure = error as { code?: string; errno?: number; meta?: { code?: string | number } };
	return failure.code === "ER_NO_SUCH_TABLE" || failure.errno === 1146 ||
		(failure.code === "P2010" && String(failure.meta?.code) === "1146");
};

export function contactIdentityLockKeys(phones: string[], whatsappIds: string[]): string[] {
	const keys = new Set<string>();
	for (const identity of [...phones, ...whatsappIds]) {
		const address = identity.trim().toLowerCase().replace(/@(?:c\.us|s\.whatsapp\.net)$/, "");
		if (!address) continue;
		keys.add(`address:${address}`);
		if (/^\+?\d+$/.test(address)) {
			const phone = normalizeContactPhone(address);
			if (phone) keys.add(`phone:${contactPhoneAlternatives(phone).sort()[0]}`);
		}
	}
	return [...keys].map(key => createHash("sha256").update(key, "utf8").digest("hex")).sort();
}

export async function lockContactIdentities(
	tx: RawWriter, instance: string, phones: string[], whatsappIds: string[], allowUnprepared = false,
): Promise<void> {
	const keys = contactIdentityLockKeys(phones, whatsappIds);
	if (keys.length === 0) return;
	const table = tenantSqlEnabled() ? "wpp_runtime_contact_identity_locks" : "contact_identity_locks";
	try {
		// InnoDB holds each row lock to transaction end even when the value is unchanged.
		// Sort the digests so that writers for overlapping sets take locks in the same order.
		await tx.$executeRawUnsafe(`INSERT INTO ${table} (instance, key_hash)
			VALUES ${keys.map(() => "(?, ?)").join(", ")}
			ON DUPLICATE KEY UPDATE key_hash = key_hash`, ...keys.flatMap(key => [instance, key]));
	} catch (error) {
		if (!allowUnprepared || !missingTable(error)) throw error;
	}
}

export async function findContactMergeTargetId(
	db: RawReader, instance: string,
	source: { contactId: number } | { phone: string | null; whatsappId: string | null }
): Promise<number | null> {
	const table = tenantSqlEnabled() ? "wpp_runtime_contact_merge_receipts" : "contact_merge_receipts";
	const comparison = "contactId" in source ? "source_contact_id = ?" :
		"(source_phone = ? OR source_whatsapp_id = ?)";
	const values = "contactId" in source ? [source.contactId] : [source.phone, source.whatsappId];
	try {
		const entries = await db.$queryRawUnsafe<Array<{ target_contact_id: number | bigint }>>(
			`SELECT DISTINCT target_contact_id FROM ${table} WHERE instance = ? AND ${comparison} LIMIT 2`,
			instance, ...values
		);
		if (entries.length > 1) throw new Error("CONTACT_MERGE_REDIRECT_AMBIGUOUS");
		return entries[0] ? Number(entries[0].target_contact_id) : null;
	} catch (error) {
		if (missingTable(error)) return null;
		throw error;
	}
}

export async function findMergedContactAddresses(
	db: RawReader, instance: string, phones: string[], whatsappIds: string[],
): Promise<Array<{ source_phone: string | null; source_whatsapp_id: string | null }>> {
	const table = tenantSqlEnabled() ? "wpp_runtime_contact_merge_receipts" : "contact_merge_receipts";
	const placeholders = (values: string[]) => values.map(() => "?").join(", ") || "NULL";
	try {
		return await db.$queryRawUnsafe(
			`SELECT source_phone, source_whatsapp_id FROM ${table} WHERE instance = ?
			 AND (source_phone IN (${placeholders(phones)}) OR source_whatsapp_id IN (${placeholders(whatsappIds)}))`,
			instance, ...phones, ...whatsappIds
		);
	} catch (error) {
		if (missingTable(error)) return [];
		throw error;
	}
}

export async function lockActiveContactRow(db: RawReader, instance: string, contactId: number): Promise<void> {
	const rows = await db.$queryRawUnsafe<Array<{ id: number }>>(
		"SELECT id FROM contacts WHERE instance = ? AND id = ? AND is_deleted = 0 FOR UPDATE", instance, contactId
	);
	if (rows.length !== 1) throw new Error("CONTACT_IDENTITY_CHANGED");
}
