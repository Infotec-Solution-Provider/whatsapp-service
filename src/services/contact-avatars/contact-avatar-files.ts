import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import axios from "axios";
import type { ContactAvatarOriginal } from "./contact-avatar-types";

const contentTypes = ["image/jpeg", "image/png", "image/webp"] as const;
export type AvatarOriginalContentType = typeof contentTypes[number];

export interface AvatarOriginalStream {
	stream: Readable;
	contentType: AvatarOriginalContentType;
	contentLength?: string;
}

function configuredEndpoint() {
	const token = process.env["FILES_WHATSAPP_PROFILE_PHOTO_TOKEN"]?.trim();
	const base = process.env["FILES_WHATSAPP_PROFILE_PHOTO_URL"];
	if (!token || Buffer.byteLength(token) < 32 || !base) return null;
	try {
		const url = new URL(base);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
		return { base: url.href.replace(/\/+$/, ""), token };
	} catch {
		return null;
	}
}

export const originalAvatarStorageEnabled = () => configuredEndpoint() !== null;

function configFor(instance: string, key: string) {
	const endpoint = configuredEndpoint();
	if (!endpoint) throw new Error("CONTACT_AVATAR_FILE_STORAGE_UNCONFIGURED");
	return {
		url: `${endpoint.base}/api/internal/whatsapp/profile-photos/${encodeURIComponent(instance)}/${key}`,
		headers: { Authorization: `Bearer ${endpoint.token}` },
	};
}

export async function uploadOriginalAvatar(instance: string, path: string, size: number,
	contentType: AvatarOriginalContentType, signal: AbortSignal): Promise<ContactAvatarOriginal> {
	const key = randomBytes(32).toString("hex");
	const { url, headers } = configFor(instance, key);
	const file = createReadStream(path);
	try {
		await axios.put(url, file, {
			signal,
			headers: { ...headers, "Content-Type": contentType, "Content-Length": size },
			maxBodyLength: Infinity,
			maxContentLength: 4096,
			maxRedirects: 0,
			validateStatus: status => status === 204,
		});
		return { key };
	} catch {
		file.destroy();
		await deleteOriginalAvatar(instance, key).catch(() => undefined);
		throw new Error("CONTACT_AVATAR_FILE_UPLOAD_FAILED");
	} finally {
		file.destroy();
	}
}

export async function readOriginalAvatarFile(instance: string, key: string, signal: AbortSignal): Promise<AvatarOriginalStream | null> {
	const { url, headers } = configFor(instance, key);
	const { data: stream, headers: response, status } = await axios.get<Readable>(url, {
		headers, signal, responseType: "stream", maxRedirects: 0, timeout: 10_000,
		validateStatus: () => true,
	});
	const contentType = contentTypes.find(value => value === response["content-type"]);
	if (status !== 200 || !contentType) {
		stream.destroy();
		return null;
	}
	const length = response["content-length"];
	return {
		stream,
		contentType,
		...(typeof length === "string" && /^[1-9]\d*$/.test(length) ? { contentLength: length } : {}),
	};
}

export async function deleteOriginalAvatar(instance: string, key: string): Promise<void> {
	const { url, headers } = configFor(instance, key);
	await axios.delete(url, {
		headers, timeout: 3_000, maxContentLength: 4096, maxRedirects: 0,
		validateStatus: status => status === 204 || status === 404,
	});
}
