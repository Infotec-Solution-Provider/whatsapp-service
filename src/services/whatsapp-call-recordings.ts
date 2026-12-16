import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SessionData } from "../sdk-local";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import database from "./prisma.service";

export const WHATSAPP_RECORDING_MAX_BYTES = 24 * 1024 * 1024;
const callIdPattern = /^[\w.-]{1,128}$/;
const pageSize = 100;

interface CallScope {
	instance: string;
	chatId: number;
}

interface CallOwner extends CallScope {
	clientId: number;
	userId: number;
	ownerHash: string;
}

interface CallState {
	id: string;
	direction: "INCOMING" | "OUTGOING";
	video: boolean;
	startedAt: Date;
	connectedAt: Date | null;
	endedAt: Date | null;
}

type CallRow = CallState & { hasRecording: number | boolean; ownerHash?: string; userId?: number };

function storageRoot(): string | null {
	const directory = process.env["WHATSAPP_CALL_RECORDING_DIRECTORY"]?.trim();
	return directory && isAbsolute(directory) ? directory : null;
}

export function callRecordingConfigured(): boolean {
	return storageRoot() !== null;
}

export function callOwnerToken(session: SessionData, chatId: number, tab: string) {
	return createHash("sha256").update(JSON.stringify([session.instance, session.userId, chatId, tab])).digest("hex");
}

export function callRecordingId(value: unknown): value is string {
	return typeof value === "string" && value !== "." && value !== ".." && callIdPattern.test(value);
}

function canonicalDate(value: unknown): Date | null {
	if (typeof value !== "string") return null;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) && date.toISOString() === value ? date : null;
}

function ownerState(value: unknown): CallState | null {
	if (!value || typeof value !== "object") return null;
	const call = value as Record<string, unknown>;
	const { id, direction, video, isOwner } = call;
	const startedAt = canonicalDate(call["startedAt"]);
	const connectedAt = canonicalDate(call["connectedAt"]);
	const endedAt = canonicalDate(call["endedAt"]);
	if (isOwner !== true || !callRecordingId(id) || (direction !== "INCOMING" && direction !== "OUTGOING") ||
		typeof video !== "boolean" || !startedAt || (connectedAt && connectedAt < startedAt) ||
		(endedAt && endedAt < (connectedAt ?? startedAt))) return null;
	return { id, direction, video, startedAt, connectedAt, endedAt };
}

function table() {
	return tenantSqlEnabled() ? "wpp_runtime_chat_call_recordings" : "chat_call_recordings";
}

const callFields = "call_id AS id, direction, video, started_at AS startedAt, connected_at AS connectedAt, " +
	"ended_at AS endedAt, has_recording AS hasRecording";

function readCall(scope: CallScope, callId: string) {
	return withDatabaseTenant(scope.instance, async () => (await database.$queryRawUnsafe<CallRow[]>(
		"SELECT " + callFields + ", user_id AS userId, owner_hash AS ownerHash FROM " + table() +
		" WHERE instance = ? AND chat_id = ? AND call_id = ?",
		scope.instance, scope.chatId, callId
	))[0] ?? null);
}

export async function claimCallRecording(scope: CallOwner, value: unknown): Promise<boolean> {
	const call = ownerState(value);
	if (!call) return false;

	return withDatabaseTenant(scope.instance, async () => {
		await database.$executeRawUnsafe(
			"INSERT INTO " + table() +
			" (instance, chat_id, call_id, client_id, user_id, owner_hash, direction, video, started_at, connected_at, ended_at)" +
			" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE call_id = call_id",
			scope.instance, scope.chatId, call.id, scope.clientId, scope.userId, scope.ownerHash,
			call.direction, call.video, call.startedAt, call.connectedAt, call.endedAt
		);
		const matches = await database.$queryRawUnsafe<Array<{ id: string }>>(
			"SELECT call_id AS id FROM " + table() +
			" WHERE instance = ? AND chat_id = ? AND call_id = ? AND client_id = ? AND user_id = ? AND owner_hash = ? AND started_at = ?",
			scope.instance, scope.chatId, call.id, scope.clientId, scope.userId, scope.ownerHash, call.startedAt
		);
		if (!matches.length) return false;
		await observeCallRecording(scope, value);
		return true;
	});
}

// Active media polls are frequent. Once stored, seeing the same state again needs no write.
const lastStoredState = new Map<string, string>();

export async function observeCallRecording(scope: CallOwner, value: unknown): Promise<void> {
	const call = ownerState(value);
	if (!call || (!call.connectedAt && !call.endedAt)) return;
	const identity = JSON.stringify([scope.ownerHash, scope.clientId, call.id, call.startedAt]);
	const state = JSON.stringify([call.connectedAt, call.endedAt]);
	if (lastStoredState.get(identity) === state) return;
	const updated = await withDatabaseTenant(scope.instance, () => database.$executeRawUnsafe(
		"UPDATE " + table() + " SET connected_at = COALESCE(connected_at, ?), ended_at = COALESCE(ended_at, ?)" +
		" WHERE instance = ? AND chat_id = ? AND call_id = ? AND client_id = ? AND user_id = ? AND owner_hash = ? AND started_at = ?" +
		" AND ((connected_at IS NULL AND ? IS NOT NULL) OR (ended_at IS NULL AND ? IS NOT NULL))",
		call.connectedAt, call.endedAt, scope.instance, scope.chatId, call.id, scope.clientId, scope.userId, scope.ownerHash,
		call.startedAt, call.connectedAt, call.endedAt
	));
	// Zero rows may mean the host snapshot preceded the verified claim.
	if (updated) {
		if (lastStoredState.size >= 512) {
			const oldest = lastStoredState.keys().next().value;
			if (oldest !== undefined) lastStoredState.delete(oldest);
		}
		lastStoredState.set(identity, state);
	}
}

export function parseRecordingCursor(value: unknown): { startedAt: Date; id: string } | undefined | null {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length > 240 || !/^[\w-]+$/.test(value)) return null;
	try {
		const [at, id] = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown[];
		const startedAt = canonicalDate(at);
		return startedAt && callRecordingId(id) ? { startedAt, id } : null;
	} catch {
		return null;
	}
}

export async function listCallRecordings(scope: CallScope, before?: { startedAt: Date; id: string }) {
	const rows = await withDatabaseTenant(scope.instance, () => database.$queryRawUnsafe<CallRow[]>(
		"SELECT " + callFields + " FROM " + table() +
		" WHERE instance = ? AND chat_id = ? AND (ended_at IS NOT NULL OR has_recording = true)" +
		(before ? " AND (started_at < ? OR (started_at = ? AND call_id < ?))" : "") +
		" ORDER BY started_at DESC, call_id DESC LIMIT " + (pageSize + 1),
		scope.instance, scope.chatId, ...(before ? [before.startedAt, before.startedAt, before.id] : [])
	));
	const page = rows.slice(0, pageSize);
	const last = page.at(-1);
	return {
		calls: page.map(row => ({
			id: row.id, direction: row.direction, video: Boolean(row.video), startedAt: row.startedAt,
			connectedAt: row.connectedAt, endedAt: row.endedAt, hasRecording: Boolean(row.hasRecording),
			durationSeconds: row.connectedAt && row.endedAt
				? Math.floor((new Date(row.endedAt).getTime() - new Date(row.connectedAt).getTime()) / 1000) : null
		})),
		nextCursor: rows.length > pageSize && last
			? Buffer.from(JSON.stringify([new Date(last.startedAt), last.id])).toString("base64url") : null
	};
}

export async function lookupOwnedCall(session: SessionData, chatId: number, tab: string, callId: string) {
	const scope = { instance: session.instance, chatId };
	const call = await readCall(scope, callId);
	return call?.ownerHash === callOwnerToken(session, chatId, tab) && Number(call.userId) === session.userId ? call : null;
}

export function recordingMime(contentType: string | undefined) {
	const mime = contentType?.split(";")[0]?.trim().toLowerCase();
	return mime === "audio/webm" || mime === "audio/ogg" || mime === "audio/mp4" ? mime : null;
}

export function detectedRecordingMime(header: Buffer) {
	if (header.length < 12) return null;
	if (header.readUInt32BE(0) === 0x1a45dfa3) return "audio/webm";
	if (header.toString("ascii", 0, 4) === "OggS") return "audio/ogg";
	if (header.toString("ascii", 4, 8) === "ftyp") return "audio/mp4";
	return null;
}

function filePath(root: string, scope: CallScope, call: CallState) {
	const key = createHash("sha256").update(JSON.stringify([scope.instance, scope.chatId, call.id, new Date(call.startedAt)])).digest("hex");
	return join(root, key);
}

function hasErrorCode(error: unknown, code: string) {
	return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

export async function storeCallRecording(scope: CallScope, call: CallRow, audio: Buffer): Promise<void> {
	const root = storageRoot();
	if (!root) throw new Error("WhatsApp recording storage is disabled");
	const destination = filePath(root, scope, call);
	const temporary = join(root, `.${randomUUID()}.upload`);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const file = await open(temporary, "wx", 0o600);
	try {
		try {
			await file.writeFile(audio);
			await file.sync();
		} finally {
			await file.close();
		}
		// Linking a complete file publishes it atomically without replacing a concurrent upload.
		await link(temporary, destination).catch(error => { if (!hasErrorCode(error, "EEXIST")) throw error; });
	} finally {
		await unlink(temporary);
	}
	await withDatabaseTenant(scope.instance, () => database.$executeRawUnsafe(
		"UPDATE " + table() + " SET has_recording = true WHERE instance = ? AND chat_id = ? AND call_id = ? AND started_at = ?",
		scope.instance, scope.chatId, call.id, new Date(call.startedAt)
	));
}

export async function openCallRecording(scope: CallScope, callId: string) {
	const root = storageRoot();
	if (!root) return null;
	const call = await readCall(scope, callId);
	if (!call?.hasRecording) return null;
	const file = await open(filePath(root, scope, call), "r").catch(error => {
		if (hasErrorCode(error, "ENOENT")) return null;
		throw error;
	});
	if (!file) return null;
	let streaming = false;
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > WHATSAPP_RECORDING_MAX_BYTES || stat.size < 12) return null;
		const header = Buffer.alloc(12);
		await file.read(header, 0, header.length, 0);
		const type = detectedRecordingMime(header);
		if (!type) return null;
		const stream = file.createReadStream({ start: 0 });
		streaming = true;
		return { size: stat.size, type, stream };
	} finally {
		if (!streaming) await file.close();
	}
}
