import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { rewriteRawSql } from "../tenant-sql/compiler";
import { currentDatabaseTenant } from "../utils/database-tenant-context";
import type { DatabaseClient } from "./prisma.service";
import { SectorClientsService } from "./sector-clients.service";

test("edita os vínculos reais por empresa, preserva os demais canais e detecta uma edição concorrente", async () => {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`
    CREATE TABLE wpp_runtime_clients (id INTEGER PRIMARY KEY, instance TEXT, type TEXT, is_active INT);
    CREATE TABLE wpp_runtime_sectors (id INTEGER PRIMARY KEY, instance TEXT, name TEXT, default_client_id INT);
    CREATE TABLE wpp_runtime__sector_clients (A INT, B INT, UNIQUE(A,B));
    INSERT INTO wpp_runtime_clients VALUES(10,'a','REMOTE',1),(11,'a','REMOTE',1),(12,'b','REMOTE',1),(13,'a','WABA',1);
    INSERT INTO wpp_runtime_sectors VALUES(1,'a','Atendimento',10),(2,'a','Suporte',11),(3,'b','Operações',12);
    INSERT INTO wpp_runtime__sector_clients VALUES(10,1),(11,2),(12,3);
  `);
  const prepare = (query: string) => {
    assert.equal(currentDatabaseTenant(), "a");
    return sql.prepare(rewriteRawSql(query).replace(/ FOR UPDATE$/, ""));
  };
  const tx = {
    $queryRawUnsafe: async (query: string, ...values: SQLInputValue[]) => prepare(query).all(...values),
    $executeRawUnsafe: async (query: string, ...values: SQLInputValue[]) => prepare(query).run(...values).changes
  };
  const access = new SectorClientsService({ ...tx, $transaction: async (fn: (value: typeof tx) => Promise<void>) => {
    sql.exec("BEGIN");
    try { await fn(tx); sql.exec("COMMIT"); } catch (error) { sql.exec("ROLLBACK"); throw error; }
  } } as unknown as DatabaseClient);
  const admin = { instance: "a", name: "Adm", role: "ADMIN", sectorId: 2, userId: 55 };
  const user = { ...admin, role: "USER" };
  const set = (sectorIds: number[], expectedSectorIds: number[], id = 10) => access.updateChannelAccess(admin, id, { sectorIds, expectedSectorIds });
  try {
    await assert.rejects(access.channelAccess(user), /administradores/);
    await assert.rejects(access.updateChannelAccess(user, 10, {}), /administradores/);
    const initial = await access.channelAccess(admin);
    assert.deepEqual(initial.sectors.map(sector => sector.id), [1, 2]);
    assert.deepEqual(initial.channels, { 10: [1], 11: [2] });
    await assert.rejects(set([3], [1]), /pertence/);
    await assert.rejects(set([], [], 12), /não encontrado/);
    await assert.rejects(set([], [], 13), /não encontrado/);
    assert.deepEqual((await access.channelAccess(admin, "WABA")).channels, { 13: [] });
    await access.updateChannelAccess(admin, 13, { sectorIds: [2], expectedSectorIds: [] }, "WABA");
    assert.deepEqual((await access.channelAccess(admin, "WABA")).channels, { 13: [2] });
    await access.updateChannelAccess(admin, 13, { sectorIds: [], expectedSectorIds: [2] }, "WABA");
    await set([2, 1, 2], [1]);
    await assert.rejects(set([], [1]), /alterou/);
    await set([1, 2], [1]);
    await set([], [1, 2]);
    assert.deepEqual((await access.channelAccess(admin)).channels, { 10: [], 11: [2] });
    assert.deepEqual(sql.prepare("SELECT default_client_id FROM wpp_runtime_sectors ORDER BY id").all().map(row => row["default_client_id"]), [null, 11, 12]);
    await set([2], []);
    assert.deepEqual((await access.channelAccess(admin)).channels[10], [2]);
  } finally { sql.close(); }
});
