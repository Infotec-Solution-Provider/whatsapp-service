import { BadRequestError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../../sdk-local";
import { monitorMessageTime } from "./monitor-message-time";

export interface MonitorHistoryInput { type: unknown; id: unknown; limit?: unknown; beforeId?: unknown }
export type MonitorHistoryRow = Record<string, unknown>;
export type HistoryExecute = (sql: string, ...params: unknown[]) => Promise<MonitorHistoryRow[]>;

function positive(value: unknown, field: string, max = 2147483647): number {
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+$/.test(String(value))) throw new BadRequestError(`${field} inválido.`);
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1 || id > max) throw new BadRequestError(`${field} inválido.`);
  return id;
}

/** Read-only keyset pagination; quoted records are restricted to the same authorized conversation. */
export async function readOdimMonitorHistory(execute: HistoryExecute, session: SessionData, input: MonitorHistoryInput) {
  if (input.type !== "wpp" && input.type !== "internal") throw new BadRequestError("Tipo de conversa inválido.");
  const id = positive(input.id, "id"), limit = input.limit === undefined ? 50 : positive(input.limit, "limit", 100);
  const beforeId = input.beforeId === undefined ? null : positive(input.beforeId, "beforeId");
  const table = input.type === "wpp" ? "chats" : "internalchats";
  const messageTable = input.type === "wpp" ? "messages" : "internalmessages";
  const foreignKey = input.type === "wpp" ? "chat_id" : "internalchat_id";
  const restrictSector = input.type === "internal" && session.instance === "nunes" && session.sectorId !== 3;
  const own = await execute(
    `SELECT /*+ MAX_EXECUTION_TIME(5000) */ id FROM ${table} WHERE instance=? AND id=?${restrictSector ? " AND sector_id=?" : ""} LIMIT 1`,
    session.instance, id, ...(restrictSector ? [session.sectorId] : [])
  );
  if (!own.length) throw new NotFoundError("Conversa não encontrada na monitoria.");
  const time = monitorMessageTime("m", input.type === "wpp");
  // Keep the public numeric cursor, but resolve it within this conversation.
  // IDs record insertion order, which can differ from provider event time.
  const anchor = beforeId === null ? null : (await execute(`SELECT /*+ MAX_EXECUTION_TIME(5000) */ ${time} AS cursor_at FROM ${messageTable} m WHERE m.instance=? AND m.${foreignKey}=? AND m.id=? LIMIT 1`, session.instance, id, beforeId))[0];
  if (beforeId !== null && !anchor) return { messages: [], quotedMessages: [], nextCursor: null };
  const rows = await execute(`SELECT /*+ MAX_EXECUTION_TIME(5000) */ m.* FROM ${messageTable} m WHERE m.instance=? AND m.${foreignKey}=?${beforeId === null ? "" : ` AND (${time}<? OR (${time}=? AND m.id<?))`} ORDER BY ${time} DESC,m.id DESC LIMIT ?`,
    session.instance, id, ...(beforeId === null ? [] : [anchor!["cursor_at"], anchor!["cursor_at"], beforeId]), limit + 1);
  const selected = rows.slice(0, limit);
  const quotedIds = [...new Set(selected.flatMap(row => row["quoted_id"] == null ? [] : [Number(row["quoted_id"])]))];
  const quotedRows = quotedIds.length ? await execute(`SELECT /*+ MAX_EXECUTION_TIME(5000) */ m.* FROM ${messageTable} m WHERE m.instance=? AND m.${foreignKey}=? AND m.id IN (${quotedIds.map(() => "?").join(",")}) LIMIT ?`,
    session.instance, id, ...quotedIds, limit) : [];
  const map = (row: MonitorHistoryRow) => {
    const value = Object.fromEntries(Object.entries(row).map(([key, field]) => [key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()), field]));
    value["id"] = Number(row["id"]);
    value["body"] = String(row["body"] ?? "");
    value["fileName"] = row["file_name"] == null ? null : String(row["file_name"]);
    // Raw SQL returns MySQL boolean columns as 0/1; the message UI requires booleans.
    const boolean = (field: unknown) => field === true || field === 1 || field === 1n || field === "1";
    value["isForwarded"] = boolean(row["is_forwarded"]);
    value["isEdited"] = boolean(row["is_edited"]);
    if (input.type === "internal") { value["internalChatId"] = id; delete value["internalchatId"]; }
    if (typeof value["mentionMetadata"] === "string") {
      try { value["mentionMetadata"] = JSON.parse(value["mentionMetadata"]); } catch { value["mentionMetadata"] = null; }
    }
    return value;
  };
  return { messages: selected.reverse().map(map), quotedMessages: quotedRows.map(map), nextCursor: rows.length > limit ? Number(rows[limit - 1]?.["id"]) : null };
}
