import assert from "node:assert/strict";
import { test } from "node:test";
import { ContactImportFailure, hashSource, parseContactPage } from "./contact-import.contract";

const source = { sessionId: "agenda-primary", sourceAccount: hashSource("owner-fixture") };

test("parseia telefones e LIDs preservando as alternativas já usadas pelo CRM", () => {
	const page = parseContactPage({ ...source, nextCursor: null, contacts: [
		{ phone: "5555998877665", name: "  Teste\u0001 Nome  ", lid: "89912@lid" },
		{ phone: "12025550199", name: null },
		{ phone: "89912@lid", name: "Sem telefone" }
	] }, null, null);
	const [withLid, international, invalid] = page.contacts;
	assert.equal(withLid?.whatsappId, "89912@lid");
	assert.equal(withLid?.name.trim().split(/ +/).join(" "), "Teste Nome");
	assert.ok(withLid?.whatsappIds.includes("89912@lid"));
	assert.ok(withLid?.phones.includes("55998877665"));
	assert.deepEqual(international?.phones, ["12025550199"]);
	assert.equal(invalid, null);
});

test("avança em página filtrada e rejeita cursor repetido ou troca da origem", () => {
	const page = { ...source, nextCursor: "c:20@lid", contacts: [] };
	assert.equal(parseContactPage(page, source, "c:10@lid").nextCursor, "c:20@lid");
	assert.throws(() => parseContactPage(page, source, "c:20@lid"), (error) => error instanceof ContactImportFailure && error.problem === "provider");
	assert.throws(() => parseContactPage(page, source, "c:21@lid"), (error) => error instanceof ContactImportFailure && error.problem === "provider");
	assert.throws(() => parseContactPage({ ...page, sessionId: "outra" }, source, "c:10@lid"),
		(error) => error instanceof ContactImportFailure && error.problem === "source");
	assert.throws(() => parseContactPage({ ...page, sourceAccount: hashSource("another-owner") }, source, "c:10@lid"),
		(error) => error instanceof ContactImportFailure && error.problem === "source");
	const next = (cursor: string | null, nextCursor: string) => parseContactPage({ ...page, nextCursor }, source, cursor).nextCursor;
	assert.equal(next("c:20@lid", "m:"), "m:");
	assert.equal(next("m:", "m:lid-mapping-20_reverse"), "m:lid-mapping-20_reverse");
	assert.throws(() => next("m:lid-mapping-20_reverse", "m:"), ContactImportFailure);
	assert.throws(() => next("m:lid-mapping-20_reverse", "c:30@lid"), ContactImportFailure);
	assert.equal(next("10:99@c.us", "20@s.whatsapp.net"), "20@s.whatsapp.net");
	assert.throws(() => next("20@S.WHATSAPP.NET", "20@s.whatsapp.net"), ContactImportFailure);
});
