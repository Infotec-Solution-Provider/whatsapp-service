import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import type { SessionData } from "../../sdk-local";
import { rewriteRawSql } from "../../tenant-sql/compiler";
import { parseCardQuery } from "./contract";
import { readStartChatCards, type CardCustomer, type CardSources } from "./reader";
import { startChatCardModels } from "../start-chat-cards.models";

const now = new Date("2026-12-22T15:00:00.000Z");
const actor: SessionData = { userId: 7, name: "Operador", instance: "sample", sectorId: 3, role: "ATIVO" };

function fixture(session: SessionData = actor) {
	const db = new DatabaseSync(":memory:");
	db.function("DATE_FORMAT", (date, _format) => date);
	db.function("DAY", date => date ? Number(String(date).slice(8, 10)) : null);
	db.function("LAST_DAY", _date => "2026-12-31");
	db.exec(`CREATE TABLE contacts (id INTEGER,instance TEXT,customer_id INTEGER,phone TEXT,is_only_admin INTEGER,is_deleted INTEGER,whatsapp_id TEXT,is_blocked INTEGER);
		CREATE TABLE schedules (id INTEGER,instance TEXT,contact_id INTEGER,scheduled_for INTEGER,chat_id INTEGER,schedule_date TEXT,sector_id INTEGER);
		CREATE TABLE clientes (CODIGO INTEGER, BLOCK_COMPRAS TEXT);
		CREATE TABLE campanhas (CODIGO INTEGER);
		CREATE TABLE campanhas_clientes (CODIGO INTEGER,CLIENTE INTEGER,OPERADOR INTEGER,CONCLUIDO TEXT,DT_AGENDAMENTO TEXT,CAMPANHA INTEGER);
		CREATE TABLE operadores (CODIGO INTEGER,NOME TEXT,ATIVO TEXT,VISUALIZA_COMPRAS TEXT);
		CREATE TABLE unidades (CODIGO INTEGER,DESCRICAO TEXT);
		CREATE TABLE contatos (CLIENTE INTEGER,CARGO INTEGER,AREA_CEL TEXT,CELULAR TEXT,AREA_DIRETO TEXT,FONE_DIRETO TEXT);
		CREATE TABLE cargos (CODIGO INTEGER,DESCRICAO TEXT);
		CREATE TABLE compras (CODIGO INTEGER,CLIENTE INTEGER,VALOR REAL,DATA TEXT,SITUACAO TEXT);
		CREATE TABLE historico_cli (CODIGO INTEGER,CLIENTE INTEGER,OPERADOR INTEGER,DATAHORA_FIM TEXT,RESULTADO INTEGER);
		CREATE TABLE resultados (CODIGO INTEGER,NOME TEXT);
		CREATE TABLE chats (id INTEGER,instance TEXT,contact_id INTEGER,user_id INTEGER,wallet_id INTEGER,sector_id INTEGER,is_finished INTEGER);
		CREATE TABLE sectors (id INTEGER,instance TEXT,name TEXT);
		CREATE TABLE contacts_sectors (contactId INTEGER,sectorId INTEGER);
		CREATE TABLE wallets (id INTEGER,instance TEXT,name TEXT);
		CREATE TABLE messages (id INTEGER,instance TEXT,contact_id INTEGER,chat_id INTEGER,agent_id INTEGER,sent_at TEXT,body TEXT,type TEXT,"from" TEXT);
		INSERT INTO contacts VALUES (1,'sample',100,'5554991111111',0,0,NULL,0),(2,'sample',100,'5554992222222',0,0,NULL,0),
			(3,'sample',NULL,NULL,0,0,NULL,0),(4,'elsewhere',100,NULL,0,0,NULL,0),(5,'sample',100,NULL,1,0,NULL,0),
			(6,'sample',100,NULL,0,1,NULL,0),(7,'sample',100,NULL,0,0,'group@g.us',0),(8,'sample',999,NULL,0,0,NULL,0),
			(10,'sample',100,NULL,0,0,NULL,1);
		INSERT INTO clientes VALUES (100,'NAO');
		INSERT INTO operadores VALUES (7,'Titular','SIM','SIM'),(8,'Contato','SIM','NAO'),(9,'Ligação','SIM','SIM');
		INSERT INTO schedules VALUES (11,'sample',1,8,NULL,'2026-12-22 15:20:00.000',3),
			(12,'sample',1,7,NULL,'2026-12-22 14:59:59.000',3),(13,'sample',1,7,99,'2026-12-22 15:05:00.000',3),
			(14,'elsewhere',1,7,NULL,'2026-12-22 15:01:00.000',3);
		INSERT INTO campanhas VALUES (1);
		INSERT INTO campanhas_clientes VALUES (20,100,9,'NAO','2026-12-22 13:30:00',1),
			(21,100,7,'SIM','2026-12-22 12:04:00',1),(22,100,7,'NAO','2026-12-22 11:57:00',1),
			(24,100,7,'NAO','2026-12-22 12:10:00',999);
		INSERT INTO unidades VALUES (1,'Unidade 1');
		INSERT INTO cargos VALUES (2,'Compradora');
		INSERT INTO contatos VALUES (100,2,'54','991111111',NULL,NULL);
		INSERT INTO compras VALUES (1,100,5,'2024-10-10 10:00:00','F'),(2,100,10,'2026-11-20 10:00:00','F'),
			(3,100,20,'2026-11-21 10:00:00','F'),(4,100,30,'2026-11-22 10:00:00','C');
		INSERT INTO historico_cli VALUES (1,100,9,'2026-12-20 09:00:00',1);
		INSERT INTO resultados VALUES (1,'Retorno');
		INSERT INTO chats VALUES (50,'sample',1,NULL,80,3,0),(51,'sample',1,NULL,81,3,1);
		INSERT INTO sectors VALUES (3,'sample','Atendimento'),(4,'sample','Comercial');
		INSERT INTO contacts_sectors VALUES (1,3),(2,4);
		INSERT INTO wallets VALUES (80,'sample','Sul'),(81,'sample','Norte');
		INSERT INTO messages VALUES (1,'sample',1,50,NULL,'2026-12-21 11:00:00.000','Visível','chat','5444'),
			(2,'sample',1,51,NULL,'2026-12-21 11:10:00.000','Privada','chat','5444'),
			(3,'sample',1,50,NULL,'2026-12-21 11:20:00.000','Interna','chat','system'),
			(4,'sample',1,50,NULL,'2026-12-21 11:30:00.000','Resposta','chat','me:5555');
		ALTER TABLE messages ADD COLUMN status TEXT NOT NULL DEFAULT 'RECEIVED';
		INSERT INTO messages VALUES (5,'sample',1,50,NULL,'2026-12-21 11:40:00.000','Apagada','chat','5444','REVOKED');`);
	const customers: CardCustomer[] = [{ CODIGO: 100, OPERADOR: 7, SETOR: 3, COD_UNIDADE: 1, CIDADE: "Serra", ESTADO: "RS", OBS_CLIENTES: "Preferência" }];
	const calls: string[] = [];
	const query = async <T>(sql: string, params: unknown[]) => {
		calls.push(sql);
		const statement = sql.replace("DATE_SUB(?, INTERVAL 12 MONTH)", "datetime(?, '-12 months')");
		return db.prepare(statement).all(...params as SQLInputValue[]) as T[];
	};
	const sources: CardSources = {
		whatsapp: query, crm: query, wallets: async () => [80],
		customers: async ids => { calls.push("customers:" + ids.join(",")); return customers.filter(row => ids.includes(row.CODIGO)); }
	};
	const read = async (model: string, ids = "1,2") => (await readStartChatCards(session, { model, ids }, sources, now)).data;
	return { db, sources, customers, calls, read };
}

test("accept only the ten models and a bounded list of distinct positive contact IDs", () => {
	for (const model of startChatCardModels) assert.equal(parseCardQuery({ ids: "1", model }).model, model);
	for (const ids of ["", "0", "-1", "1,1", "1,2,", "1,2,3,4,5,6,7,8,9,10,11", "2147483648", "1 OR 1", ["1"]])
		assert.throws(() => parseCardQuery({ ids, model: "team" }));
	for (const extra of [{ model: "unknown" }, { instance: "other" }, { customerId: 12 }, { monitor: "yes" }])
		assert.throws(() => parseCardQuery({ ids: "1", model: "team", ...extra }));
});

test("same customer, two contacts, earliest future per contact and independent customer ownership", async () => {
	const { read, calls, db } = fixture();
	const [a, b] = await read("team");
	assert.equal(a?.owner, "Titular");
	assert.deepEqual(a?.next, { channel: "WHATSAPP", at: "2026-12-22T15:20:00.000Z", operator: "Contato" });
	assert.equal(b?.whatsapp, null);
	assert.deepEqual(b?.next, { channel: "TELEFONIA", at: "2026-12-22T16:30:00.000Z", operator: "Ligação" });
	assert.deepEqual(a?.telephony, b?.next);
	assert.equal(calls.length, 5);
	assert.equal(calls[1], "customers:100");
	db.exec("INSERT INTO campanhas_clientes VALUES (23,100,8,'NAO','2026-12-22 12:00:00',1)");
	assert.equal((await read("agenda"))[0]?.next?.at, now.toISOString());
	db.exec("DELETE FROM campanhas_clientes");
	const empty = (await read("team", "2"))[0]!;
	assert.equal(empty.next, null);
	assert.equal(empty.agenda, "ok");
});

test("missing or restricted contacts and unavailable customer links cannot return privileged data", async () => {
	const { read, calls, sources } = fixture();
	const entries = await read("purchases", "3,4,5,6,7,8,9,10");
	assert.deepEqual(entries.map(card => card.status), ["unlinked", ...Array(7).fill("restricted")]);
	assert.ok(entries.every(card => !card.next && !card.customerId && !card.owner && !card.purchases));
	assert.equal(calls[1], "customers:999");
	assert.equal(calls.length, 3);
	assert.match(calls[2]!, /JOIN schedules/);
	await assert.rejects(readStartChatCards(actor, { ids: "1", model: "team", monitor: "true" }, sources));
	const external = fixture({ ...actor, role: "EXTERNO" });
	assert.equal((await external.read("team"))[0]?.status, "restricted");
	assert.equal(external.calls.length, 0);
});

test("unlinked contacts keep their own WhatsApp appointment without loading customer data for any model", async () => {
	const { db, read, calls } = fixture();
	db.exec("UPDATE contacts SET customer_id=NULL WHERE id=1");
	for (const model of startChatCardModels) {
		calls.length = 0;
		const [card, empty] = await read(model, "1,3");
		assert.equal(card?.status, "unlinked");
		assert.equal(card?.customerId, null);
		assert.equal(card?.owner, null);
		assert.equal(card?.agenda, "ok");
		assert.equal(card?.telephony, null);
		assert.deepEqual(card?.next, { channel: "WHATSAPP", at: "2026-12-22T15:20:00.000Z", operator: "Contato" });
		assert.deepEqual(card?.whatsapp, card?.next);
		assert.equal(empty?.agenda, "ok");
		assert.equal(empty?.next, null);
		for (const key of ["city", "unit", "role", "note", "lastEvent", "commercial", "purchases"] as const)
			assert.equal(card?.[key], undefined);
		assert.equal(calls.filter(sql => sql.includes("JOIN schedules")).length, 1);
		assert.equal(calls.filter(sql => sql.includes("FROM operadores")).length, 1);
		assert.ok(!calls.some(sql => /customers:|FROM (clientes|contatos|unidades|historico_cli|compras)\b/.test(sql)));
		assert.equal(card?.sector, ["channels", "portfolio", "profile", "details"].includes(model) ? "Atendimento" : undefined);
		assert.equal(card?.wallet, ["portfolio", "profile", "details"].includes(model) ? "Sul" : undefined);
		assert.equal(card?.message?.text, model === "message" ? "Visível" : undefined);
	}
});

test("profile and details only request contact assignments for unlinked contacts", async () => {
	const { db, read, sources, calls } = fixture();
	let walletReads = 0;
	sources.wallets = async () => { walletReads++; return [80]; };
	await read("profile");
	await read("details");
	assert.equal(walletReads, 0);
	db.exec("UPDATE contacts SET customer_id=NULL WHERE id=1");
	for (const model of ["profile", "details"]) {
		calls.length = 0;
		const [contact, customer] = await read(model, "1,2,3");
		assert.equal(contact?.wallet, "Sul");
		assert.equal(contact?.city, undefined);
		assert.equal(customer?.city, "Serra, RS");
		assert.equal(customer?.sector, undefined);
		assert.equal(customer?.wallet, undefined);
		assert.equal(calls.filter(sql => sql.includes("LEFT JOIN chats")).length, 1);
	}
	assert.equal(walletReads, 2);
});

test("a telephony or customer outage cannot hide an unlinked contact's WhatsApp agenda in a mixed page", async () => {
	const { db, sources, read, calls } = fixture();
	db.exec("UPDATE contacts SET customer_id=NULL WHERE id=1");
	const crm = sources.crm;
	sources.crm = (sql, args) => sql.includes("campanhas_clientes") ? Promise.reject(new Error("offline")) : crm(sql, args);
	const [contact, customer] = await read("channels");
	assert.equal(calls.filter(sql => sql.includes("JOIN schedules")).length, 1);
	assert.equal(contact?.agenda, "ok");
	assert.equal(contact?.next?.operator, "Contato");
	assert.equal(customer?.agenda, "unavailable");
	sources.customers = async () => { throw new Error("offline"); };
	const [available, failed] = await read("message");
	assert.equal(available?.message?.text, "Visível");
	assert.equal(available?.next?.channel, "WHATSAPP");
	assert.equal(failed?.status, "unavailable");
	assert.equal(failed?.messageAccess, undefined);
	const whatsapp = sources.whatsapp;
	sources.whatsapp = (sql, args) => sql.includes("JOIN schedules") ? Promise.reject(new Error("offline")) : whatsapp(sql, args);
	const [partial] = await read("team", "1");
	assert.equal(partial?.status, "unlinked");
	assert.equal(partial?.agenda, "unavailable");
	assert.equal(partial?.next, null);
});

test("unlinked contacts still require contact, sector and wallet access", async () => {
	const { db, sources, read } = fixture();
	db.exec("UPDATE contacts SET customer_id=NULL WHERE id=1");
	sources.wallets = async () => [];
	assert.equal((await read("message", "1"))[0]?.message, undefined);
	assert.equal((await read("details", "1"))[0]?.wallet, undefined);
	db.exec("UPDATE contacts SET is_only_admin=1 WHERE id=1");
	sources.wallets = async () => [80];
	const [blocked] = await read("message", "1");
	assert.equal(blocked?.status, "restricted");
	assert.equal(blocked?.next, null);
	assert.equal(blocked?.message, undefined);
	const scoped = fixture({ ...actor, instance: "nunes", sectorId: 4 });
	scoped.db.exec("UPDATE contacts SET instance='nunes',customer_id=NULL WHERE id=1; UPDATE sectors SET instance='nunes'");
	assert.equal((await scoped.read("team", "1"))[0]?.status, "restricted");
});

test("contact and customer sector both apply even when a caller omits the monitor flag", async () => {
	const { db, customers, read } = fixture({ ...actor, instance: "nunes", role: "ADMIN", sectorId: 4 });
	db.exec("UPDATE contacts SET instance='nunes' WHERE instance='sample'; UPDATE sectors SET instance='nunes';");
	assert.deepEqual((await read("team")).map(c => c.status), ["restricted", "restricted"]);
	customers[0]!.SETOR = 4;
	assert.deepEqual((await read("team")).map(c => c.status), ["restricted", "ok"]);
});

test("signed CRM customer codes require a matching authorized customer, unlike a null link", async () => {
	const { db, customers, read, calls } = fixture();
	db.exec("UPDATE contacts SET customer_id=1-id WHERE id IN (1,2)");
	customers.push({ ...customers[0]!, CODIGO: 0 }, { ...customers[0]!, CODIGO: -1 });
	const entries = await read("team", "1,2,3");
	assert.equal(calls[1], "customers:0,-1");
	assert.deepEqual(entries.map(c => [c.customerId, c.status]), [[0, "ok"], [-1, "ok"], [null, "unlinked"]]);
	assert.ok(entries.every(c => !c.telephony));
});

test("an incomplete read never looks like an empty agenda or a confirmed next appointment", async () => {
	const { sources, read } = fixture();
	const original = sources.crm;
	sources.crm = (sql, args) => sql.includes("campanhas_clientes") ? Promise.reject(new Error("offline")) : original(sql, args);
	const [a] = await read("team");
	assert.equal(a?.agenda, "unavailable");
	assert.ok(a?.whatsapp);
	assert.equal(a?.next, null);
	sources.customers = async () => { throw new Error("offline"); };
	assert.equal((await read("message"))[0]?.status, "unavailable");
});

test("WhatsApp milliseconds and CRM whole seconds honor the same inclusive instant", async () => {
	const { db, sources } = fixture();
	const reference = new Date("2026-12-22T15:00:00.501Z");
	db.exec(`INSERT INTO schedules VALUES (15,'sample',1,8,NULL,'2026-12-22 15:00:00.500',3),
			(16,'sample',1,9,NULL,'2026-12-22 15:00:00.501',3);
		INSERT INTO campanhas_clientes VALUES (25,100,8,'NAO','2026-12-22 12:00:00',1),
			(26,100,7,'NAO','2026-12-22 12:00:01',1);`);
	const { data: [a] } = await readStartChatCards(actor, { model: "channels", ids: "1" }, sources, reference);
	assert.equal(a?.next?.at, reference.toISOString());
	assert.equal(a?.next?.operator, "Ligação");
	assert.equal(a?.telephony?.at, "2026-12-22T15:00:01.000Z");
});

test("runtime SQL rewrites only WhatsApp tables, even inside correlated subqueries", async () => {
	const { db, sources, read } = fixture();
	for (const table of ["contacts", "schedules", "contacts_sectors", "sectors", "chats", "wallets", "messages"]) {
		db.exec(`ALTER TABLE ${table} RENAME TO wpp_runtime_${table}`);
	}
	const execute = sources.whatsapp;
	sources.whatsapp = (sql, params) => execute(rewriteRawSql(sql), params);
	const [a, b] = await read("portfolio");
	assert.equal(a?.wallet, "Sul");
	assert.equal(a?.next?.operator, "Contato");
	assert.equal(b?.sector, "Comercial");
	assert.equal((await read("message"))[0]?.message?.text, "Visível");
});

test("commercial permission and customer blocking are checked on the server", async () => {
	const { read, db } = fixture();
	const [a] = await read("purchases");
	assert.deepEqual(a?.purchases, { count: 2, average: 15, lastAmount: 20, lastAt: "2026-11-21T13:00:00.000Z" });
	assert.deepEqual((await read("timeline"))[0]?.lastEvent, { at: "2026-12-20T12:00:00.000Z", label: "Retorno", operator: "Ligação" });
	db.exec("UPDATE clientes SET BLOCK_COMPRAS='SIM'");
	assert.equal((await read("timeline"))[0]?.commercial, "restricted");
	db.exec("UPDATE clientes SET BLOCK_COMPRAS='NAO'; UPDATE operadores SET VISUALIZA_COMPRAS='NAO' WHERE CODIGO=7");
	assert.equal((await read("purchases"))[0]?.purchases, undefined);
});

test("contact-specific position and note are released only by the relevant models", async () => {
	const { read, db } = fixture();
	const [a, b] = await read("profile");
	assert.equal(a?.city, "Serra, RS");
	assert.equal(a?.unit, "Unidade 1");
	assert.equal(a?.role, "Compradora");
	assert.equal(a?.note, undefined);
	assert.equal(b?.role, undefined);
	db.exec("INSERT INTO contatos SELECT * FROM contatos");
	const [detail] = await read("details");
	assert.equal(detail?.role, undefined);
	assert.equal(detail?.unit, "Unidade 1");
	assert.equal(detail?.note, "Preferência");
});

test("truncates decoded previews without splitting encoded characters or including revoked text", async () => {
	const { db, read } = fixture({ ...actor, instance: "vollo" });
	db.exec("UPDATE contacts SET instance='vollo'; UPDATE messages SET instance='vollo'; UPDATE chats SET instance='vollo'");
	const body = "a".repeat(239) + "🙂 fim";
	db.prepare("UPDATE messages SET body=? WHERE id=1").run(encodeURIComponent(body));
	assert.equal((await read("message"))[0]?.message?.text, "a".repeat(239) + "🙂");
	db.exec("UPDATE messages SET status='REVOKED' WHERE id=1");
	assert.equal((await read("message"))[0]?.message, undefined);
});

test("only eligible inbound text is shown, with active wallet and fallback contact sectors", async () => {
	const { read, sources } = fixture();
	const [a, b] = await read("portfolio");
	assert.equal(a?.wallet, "Sul");
	assert.equal(a?.sector, "Atendimento");
	assert.equal(b?.sector, "Comercial");
	assert.equal((await read("channels"))[0]?.wallet, undefined);
	assert.deepEqual((await read("message"))[0]?.message, { at: "2026-12-21T11:00:00.000Z", text: "Visível" });
	sources.wallets = async () => [];
	assert.equal((await read("message"))[0]?.message, undefined);
	assert.equal((await read("portfolio"))[0]?.wallet, undefined);
});
