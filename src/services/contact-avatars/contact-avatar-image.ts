import { spawn } from "node:child_process";
import { lookup } from "node:dns";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { uploadOriginalAvatar } from "./contact-avatar-files";

const MAX_DOWNLOAD_BYTES = 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 5000;
const CONVERSION_TIMEOUT_MS = 4000;
const nonPublicIpv4 = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
	["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
	["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
] as const) nonPublicIpv4.addSubnet(address, prefix);

export function contactAvatarCdnUrl(raw: string): URL | null {
	if (raw.length > 4096 || /[\\\u0000-\u0020\u007f]/.test(raw)) return null;
	try {
		const url = new URL(raw);
		const host = url.hostname;
		const trusted = host === "pps.whatsapp.net" || /^[a-z0-9.-]+\.cdn\.whatsapp\.net$/.test(host) ||
			/^scontent(?:-[a-z0-9-]+)?\.fbcdn\.net$/.test(host);
		return trusted && url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash ? url : null;
	} catch {
		return null;
	}
}

async function openDownload(raw: string, signal: AbortSignal, maxBytes?: number): Promise<IncomingMessage> {
	const url = contactAvatarCdnUrl(raw);
	if (!url) throw new Error("CONTACT_AVATAR_CDN_URL");
	return new Promise<IncomingMessage>((resolve, reject) => {
		const req = request(url, {
			signal,
			agent: false,
			family: 4,
			maxHeaderSize: 8 * 1024,
			headers: { Accept: "image/jpeg,image/png,image/webp", "Accept-Encoding": "identity" },
			lookup(host, _options, callback) {
				lookup(host, { family: 4, all: true }, (error, records) => {
					const safe = records?.find(record => !nonPublicIpv4.check(record.address));
					if (!error && safe) callback(null, safe.address, 4);
					else callback(Object.assign(new Error("CONTACT_AVATAR_CDN_DNS"), { code: "ENOTFOUND" }), "", 4);
				});
			}
		}, response => {
			const length = response.headers["content-length"];
			const encoding = response.headers["content-encoding"];
			if (response.statusCode !== 200 || (length && (!/^\d+$/.test(length) || (maxBytes !== undefined && Number(length) > maxBytes))) ||
				(encoding && encoding.toLowerCase() !== "identity")) {
				response.destroy();
				reject(new Error("CONTACT_AVATAR_DOWNLOAD_REJECTED"));
				return;
			}
			resolve(response);
		});
		req.on("error", reject);
		req.end();
	});
}

function imageCodec(bytes: Buffer): "mjpeg" | "png" | "webp" | null {
	if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "mjpeg";
	if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
	if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
	return null;
}

const originalContentTypes = { mjpeg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

export async function makeContactAvatarThumbnail(bytes: Buffer, outerSignal?: AbortSignal): Promise<Buffer> {
	const codec = bytes.length <= MAX_DOWNLOAD_BYTES ? imageCodec(bytes) : null;
	if (!codec) throw new Error("CONTACT_AVATAR_FORMAT");
	return convertThumbnail(Readable.from(bytes), codec, outerSignal);
}

function convertThumbnail(source: Readable, codec: NonNullable<ReturnType<typeof imageCodec>>, outerSignal?: AbortSignal): Promise<Buffer> {
	const timeout = AbortSignal.timeout(CONVERSION_TIMEOUT_MS);
	const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
	return new Promise<Buffer>((resolve, reject) => {
		const ffmpeg = spawn("ffmpeg", [
			"-hide_banner", "-loglevel", "error", "-max_alloc", "33554432", "-filter_threads", "1",
			"-threads", "1", "-max_pixels", "1048576", "-protocol_whitelist", "pipe",
			"-f", "image2pipe", "-c:v", codec, "-i", "pipe:0", "-frames:v", "1", "-map_metadata", "-1",
			"-vf", "scale=96:96:force_original_aspect_ratio=decrease", "-threads", "1", "-c:v", "libwebp",
			"-quality", "76", "-f", "image2pipe", "pipe:1"
		], { signal, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
		const chunks: Buffer[] = [];
		let total = 0;
		ffmpeg.on("error", reject);
		ffmpeg.stdin.on("error", () => undefined);
		ffmpeg.stdout.on("error", reject);
		ffmpeg.stdout.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > MAX_THUMBNAIL_BYTES) ffmpeg.kill();
			else chunks.push(chunk);
		});
		ffmpeg.once("close", code => {
			source.destroy();
			const output = code === 0 && total <= MAX_THUMBNAIL_BYTES ? Buffer.concat(chunks, total) : null;
			if (output && imageCodec(output) === "webp") resolve(output);
			else reject(new Error("CONTACT_AVATAR_CONVERSION"));
		});
		void pipeline(source, ffmpeg.stdin, { signal }).catch(() => undefined);
	});
}

export async function downloadContactAvatar(url: string, signal: AbortSignal): Promise<Buffer> {
	const response = await openDownload(url, AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]), MAX_DOWNLOAD_BYTES);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of response as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_DOWNLOAD_BYTES) throw new Error("CONTACT_AVATAR_DOWNLOAD_TOO_LARGE");
		chunks.push(chunk);
	}
	return makeContactAvatarThumbnail(Buffer.concat(chunks, size), signal);
}

export async function downloadContactAvatarOriginal(url: string, instance: string, signal: AbortSignal) {
	const directory = await mkdtemp(join(tmpdir(), "inpulse-contact-avatar-"));
	const path = join(directory, "original");
	try {
		const response = await openDownload(url, signal);
		await pipeline(response, createWriteStream(path, { mode: 0o600, flags: "wx" }), { signal });
		const handle = await open(path, "r");
		let size: number;
		let codec: ReturnType<typeof imageCodec>;
		try {
			size = (await handle.stat()).size;
			const prefix = Buffer.alloc(12);
			const { bytesRead } = await handle.read(prefix);
			codec = imageCodec(prefix.subarray(0, bytesRead));
		} finally {
			await handle.close();
		}
		if (!codec) throw new Error("CONTACT_AVATAR_FORMAT");
		const original = await uploadOriginalAvatar(instance, path, size, originalContentTypes[codec], signal);
		const thumbnail = await convertThumbnail(createReadStream(path), codec, signal).catch(() => null);
		return { original, thumbnail };
	} finally {
		await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
	}
}
