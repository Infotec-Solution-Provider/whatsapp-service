import assert from "node:assert/strict";
import { contactIdentityLockKeys, findContactMergeTargetId, lockContactIdentities } from "./contact-identity-lock";

const mobile = "5531985167076";
const alternate = "553185167076";

async function main() {
	const keys = contactIdentityLockKeys([mobile], [mobile]);
	const aliases = contactIdentityLockKeys([alternate], [alternate]);
	assert.equal(keys.filter(key => aliases.includes(key)).length, 1);
	assert.deepEqual(contactIdentityLockKeys([mobile], [mobile + "@s.whatsapp.net"]), keys);
	assert.ok(contactIdentityLockKeys([], [mobile + "@lid"]).every(key => !keys.includes(key)));

	const calls: Array<{ sql: string; values: unknown[] }> = [];
	await lockContactIdentities({
		$executeRawUnsafe: async (sql: string, ...values: unknown[]) => { calls.push({ sql, values }); return 0; },
	}, "fixture", [mobile, alternate], [mobile, alternate]);
	assert.equal(calls.length, 1);
	assert.match(calls[0]!.sql, /ON DUPLICATE KEY UPDATE key_hash = key_hash/);
	assert.deepEqual(calls[0]!.values, contactIdentityLockKeys([mobile, alternate], []).flatMap(key => ["fixture", key]));

	const missing = { code: "P2010", meta: { code: "1146" } };
	const missingWriter = { $executeRawUnsafe: async () => { throw missing; } };
	await lockContactIdentities(missingWriter, "fixture", [mobile], [], true);
	await assert.rejects(lockContactIdentities(missingWriter, "fixture", [mobile], []), error => error === missing);
	const disconnected = { code: "P2010", meta: { code: "2013" } };
	await assert.rejects(lockContactIdentities({
		$executeRawUnsafe: async () => { throw disconnected; },
	}, "fixture", [mobile], [], true), error => error === disconnected);

	const reader = (values: number[]) => ({
		$queryRawUnsafe: async <T>() => values.map(id => ({ target_contact_id: BigInt(id) })) as T,
	});
	assert.equal(await findContactMergeTargetId(reader([42]), "fixture", { contactId: 7 }), 42);
	assert.equal(await findContactMergeTargetId(reader([]), "fixture", { phone: mobile, whatsappId: null }), null);
	await assert.rejects(findContactMergeTargetId(reader([42, 99]), "fixture", { phone: mobile, whatsappId: alternate }),
		/CONTACT_MERGE_REDIRECT_AMBIGUOUS/);
	console.log("contact-identity-lock: PASS same candidate, typed aliases, checks and exact merge redirect");
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
