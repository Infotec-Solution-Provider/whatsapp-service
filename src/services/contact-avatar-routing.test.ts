import assert from "node:assert/strict";
import test from "node:test";
import { ContactAvatarToken } from "./contact-avatar-token";
import { avatarAccountPhone, resolveAvatarJid } from "./contact-avatar-identity";

test("resolves a profile picture identity without guessing legacy LIDs", () => {
	assert.equal(resolveAvatarJid({ phone: null, whatsappId: "12345678901" }), null);
	assert.equal(resolveAvatarJid({ phone: null, whatsappId: "12345678901" }, "12345678901:2@lid"), "12345678901@lid");
	assert.equal(resolveAvatarJid({ phone: null, whatsappId: "12345678901" }, "12345678902@lid"), null);
	assert.equal(resolveAvatarJid({ phone: "+551100000001", whatsappId: "12345678901@lid" }), "12345678901@lid");
	assert.equal(resolveAvatarJid({ phone: "+551100000001", whatsappId: "12345678901" }), "551100000001@s.whatsapp.net");
	assert.equal(resolveAvatarJid({ phone: "+551100000001", whatsappId: "12345678901@g.us" }), null);
	assert.equal(avatarAccountPhone("+551100000001"), "551100000001");
	assert.equal(avatarAccountPhone("551100000001@lid"), null);
});

test("avatar grants identify the cache edition and expire within the private URL window", () => {
	const signer = new ContactAvatarToken(Buffer.alloc(32, 1), "https://example.test/_svc/whatsapp");
	const otherSigner = new ContactAvatarToken(Buffer.alloc(32, 2), "https://example.test/_svc/whatsapp");
	const target = { instance: "infotec", clientId: 7, contactId: 17, sessionKey: "a".repeat(64), jid: "12345678901@lid" };
	const version = "b".repeat(64);
	const url = signer.url(target, version, 300_000);
	const token = url.split("/").at(-1)!;
	assert.equal(url, signer.url(target, version, 301_000));
	assert.ok(!url.includes(target.jid));
	assert.notEqual(url, signer.url({ ...target, clientId: 8 }, version, 300_000));
	assert.deepEqual(signer.read(token, 700_000), { target, version });
	assert.equal(signer.read(token, 900_000), null);
	assert.equal(otherSigner.read(token, 700_000), null);
	const changed = (token.startsWith("A") ? "B" : "A") + token.slice(1);
	assert.equal(signer.read(changed, 700_000), null);
});
