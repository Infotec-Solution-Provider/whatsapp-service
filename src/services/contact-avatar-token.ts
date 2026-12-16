import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import type { ContactAvatarTarget } from "./contact-avatars/contact-avatar.service";

const AAD = Buffer.from("inpulse-contact-avatar:v1");
const WINDOW_MS = 5 * 60_000;

export class ContactAvatarToken {
	private readonly encryptionKey: Buffer;
	private readonly nonceKey: Buffer;

	constructor(secret: Buffer, private readonly baseUrl: string) {
		this.encryptionKey = createHmac("sha256", secret).update("avatar encryption").digest();
		this.nonceKey = createHmac("sha256", secret).update("avatar nonce").digest();
	}

	url(target: ContactAvatarTarget, version: string, now = Date.now()): string {
		const expires = (Math.floor(now / WINDOW_MS) + 2) * WINDOW_MS;
		const body = Buffer.from(JSON.stringify({ target, version, expires }));
		// Use separate keys for nonce derivation and encryption. Equal payloads within
		// the same window yield the same private URL for the browser cache.
		const nonce = createHmac("sha256", this.nonceKey).update(body).digest().subarray(0, 12);
		const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, nonce).setAAD(AAD);
		const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
		const token = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
		return this.baseUrl + "/api/whatsapp/contact-avatar/" + token;
	}

	read(token: string, now = Date.now()): {target: ContactAvatarTarget; version: string} | null {
		if (!/^[A-Za-z0-9_-]{40,1200}$/.test(token)) return null;
		try {
			const data = Buffer.from(token, "base64url");
			if (data.toString("base64url") !== token) return null;
			const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, data.subarray(0, 12));
			decipher.setAAD(AAD);
			decipher.setAuthTag(data.subarray(12, 28));
			const body = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
			const { target, version, expires } = JSON.parse(body.toString("utf8"));
			return typeof expires === "number" && now < expires ? { target, version } : null;
		} catch {
			return null;
		}
	}
}
