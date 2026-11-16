import type { Pool, RowDataPacket } from "mysql2/promise";
import { acquire, createManagedPool, sql } from "../database/managed-mysql";
import { readLogsConfig } from "../logs/config";
import { AdminProtocolError } from "./admin-protocol";

let pool: Pool | undefined;
/** Uses the producer's explicit storage validator, without modifying its writer. */
function readerPool(): Pool {
  if (pool) return pool;
  const config = readLogsConfig({
    PROCESS_LOG_STORAGE: process.env["PROCESS_LOG_STORAGE"],
    LOGS_DATABASE_URL: process.env["LOGS_DATABASE_URL"],
    PROCESS_LOG_POOL_SIZE: process.env["PROCESS_LOG_POOL_SIZE"],
    PROCESS_LOG_MAX_PENDING: process.env["PROCESS_LOG_MAX_PENDING"],
  });
  const url = config.storage === "legacy" ? process.env["WHATSAPP_DATABASE_URL"] : config.url;
  if (!url) throw new Error("Administrative process-log reader requires the configured storage URL");
  return pool = createManagedPool(url, 1, 1);
}
/** Only the signed adapter constructs this fixed, projected, bound SELECT. */
export async function readAdminLogPage(statement: string, parameters: unknown[]): Promise<Record<string, unknown>[]> {
  const connection = await acquire(readerPool());
  try {
    const metadata = await sql<RowDataPacket[]>(connection,
      "SELECT INDEX_NAME AS indexName,COLUMN_NAME AS columnName FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='process_logs' ORDER BY INDEX_NAME,SEQ_IN_INDEX", []);
    const indexes = new Map<string, string[]>();
    for (const row of metadata) {
      const name = String(row["indexName"]), columns = indexes.get(name) ?? [];
      columns.push(String(row["columnName"])); indexes.set(name, columns);
    }
    if (![...indexes.values()].some(columns => columns.slice(0, 3).join(",") === "instance,created_at,id"))
      throw new AdminProtocolError(503, "O índice de consulta administrativa dos logs precisa ser preparado neste banco.");
    return await sql<RowDataPacket[]>(connection, statement, parameters);
  }
  finally { connection.release(); }
}
export async function closeAdminLogReader(): Promise<void> {
  const previous = pool; pool = undefined;
  if (previous) await previous.end();
}
