import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import type { SessionData } from "../../sdk-local";
import { readMonitorPeople } from "./monitor-people";

const exatron: SessionData = { instance: "exatron", userId: 8, sectorId: 7, role: "ADMIN", name: "Fixture" };
const nunes: SessionData = { ...exatron, instance: "nunes", sectorId: 2 };

const directory = new DatabaseSync(":memory:");
directory.exec(`CREATE TABLE contacts (id INT, instance TEXT, name TEXT, phone TEXT, customer_id INT, is_deleted INT, whatsapp_id TEXT);
	CREATE TABLE contacts_sectors (contactId INT, sectorId INT);
	CREATE TABLE sectors (id INT, instance TEXT);
	INSERT INTO contacts VALUES
		(1, 'exatron', 'Contato sem atendimento', '55 (47) 99887-7665', 0, 0, '5547998877665'),
		(2, 'exatron', 'Contato excluído', '47998877666', NULL, 1, '5547998877666'),
		(3, 'exatron', 'Contato de grupo', '47998877667', NULL, 0, '5547@g.us'),
		(4, 'other', 'Contato de outra empresa', '47998877665', NULL, 0, '5547998877665'),
		(5, 'nunes', 'Contato no setor permitido', '11971717777', 21, 0, '5511971717777'),
		(6, 'nunes', 'Contato em outro setor', '11971718888', 22, 0, '5511971718888'),
		(7, 'nunes', 'Contato sem setor', NULL, NULL, 0, 'abc@lid'),
		(8, 'nunes', 'Contato com associação a setor de outra empresa', NULL, NULL, 0, 'def@lid'),
		(9, 'exatron', 'Símbolo _%=', NULL, NULL, 0, NULL);
	INSERT INTO sectors VALUES (2, 'nunes'), (9, 'nunes'), (3, 'other');
	INSERT INTO contacts_sectors VALUES (5, 2), (6, 9), (8, 3);`);

function createCrm() {
	const db = new DatabaseSync(":memory:");
	db.function("REGEXP", (pattern, text) => text === null ? null : Number(new RegExp(String(pattern)).test(String(text))));
	db.function("CONCAT", { varargs: true }, (...values) => values.join(""));
	db.exec(`CREATE TABLE clientes (CODIGO INT, RAZAO TEXT, FANTASIA TEXT, CPF_CNPJ TEXT, COD_ERP TEXT, SETOR INT,
		AREA1 INT, FONE1 TEXT, AREA2 INT, FONE2 TEXT, AREA3 INT, FONE3 TEXT, AREAFAX INT, FAX TEXT);`);
	return db;
}

const exatronCrm = createCrm(), nunesCrm = createCrm();
exatronCrm.exec(`INSERT INTO clientes VALUES
	(11, 'Cliente sem contato e telefone', 'Fantasia Exatron', '20.001.234/0001-08', 'ERP-A', 7, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
	(12, 'Cliente sem contato com telefones', NULL, NULL, 'ERP-B', 7, 47, '3222-1111', 47, '99887-7665', NULL, NULL, NULL, NULL),
	(13, 'Cliente com número secundário internacional', NULL, NULL, 'ERP-C', 7, NULL, '99901111', NULL, '+1 (646) 555-1234', NULL, NULL, NULL, NULL);`);
nunesCrm.exec(`INSERT INTO clientes (CODIGO, RAZAO, SETOR) VALUES (21, 'Cliente do setor', 2), (22, 'Cliente de outro setor', 9);`);

function readDb<T>(db: DatabaseSync, sql: string, params: unknown[]): T[] {
	return db.prepare(sql).all(...params as SQLInputValue[]) as T[];
}

function lookup(session: SessionData, input: unknown) {
	const crm = session.instance === "nunes" ? nunesCrm : exatronCrm;
	return readMonitorPeople(session, input, {
		contacts: async (sql, params) => readDb(directory, sql, params),
		customers: async (sql, params) => readDb(crm, sql, params)
	});
}

test("return tenant contacts without a chat and exclude deleted entries and groups", async () => {
	assert.deepEqual(await lookup(exatron, { searchText: "contato", searchColumn: "name", instance: "other" }), {
		contacts: [{ id: 1, name: "Contato sem atendimento", phone: "55 (47) 99887-7665", customerId: null, searchMatches: ["contactName"], exactSearchMatch: false, prefixSearchMatch: true }],
		customers: [
			{ id: 11, name: "Cliente sem contato e telefone", erp: "ERP-A", document: "20.001.234/0001-08", phone: null, searchMatches: ["legalName"], exactSearchMatch: false },
			{ id: 12, name: "Cliente sem contato com telefones", erp: "ERP-B", document: null, phone: "4732221111", searchMatches: ["legalName"], exactSearchMatch: false }
		],
		page: 1, hasNext: false
	});
});

test("apply both Nunes sector scopes independently from the request", async () => {
	const input = { searchText: "setor", searchColumn: "name", sectorId: 9 };
	const scoped = await lookup(nunes, input);
	assert.deepEqual(scoped.contacts.map(contact => contact.id), [5]);
	assert.deepEqual(scoped.customers.map(customer => customer.id), [21]);
	const unrestricted = await lookup({ ...nunes, sectorId: 3 }, input);
	assert.deepEqual(unrestricted.contacts.map(contact => contact.id), [5, 6, 7, 8]);
	assert.deepEqual(unrestricted.customers.map(customer => customer.id), [21, 22]);
});

test("search normalized phone and prefer the CRM number matching the search", async () => {
	const byPhone = await lookup(exatron, { searchText: "+55 (47) 99887.7665", searchColumn: "phone" });
	assert.deepEqual(byPhone.contacts.map(contact => contact.id), [1]);
	assert.deepEqual(byPhone.customers.map(customer => customer.phone), ["47998877665"]);
	const foreignPhone = await lookup(exatron, { searchText: "(646) 555 1234", searchColumn: "all" });
	assert.deepEqual(foreignPhone.customers.map(customer => customer.phone), ["16465551234"]);
	assert.deepEqual(await lookup(exatron, { searchText: "sem telefone", searchColumn: "phone" }), {
		contacts: [], customers: [], page: 1, hasNext: false
	});
});

test("search ERP and formatted documents in CRM without needing a WhatsApp record", async () => {
	for (const searchText of ["ERP-A", "20001234000108", "20.001.234/0001-08", "Fantasia Exatron"]) {
		const result = await lookup(exatron, { searchText, searchColumn: "customer" });
		assert.deepEqual(result.contacts, []);
		assert.deepEqual(result.customers.map(customer => customer.id), [11]);
	}
	assert.deepEqual((await lookup(exatron, { searchText: "_%=", searchColumn: "all" })).contacts.map(contact => contact.id), [9]);
});

test("page up to ten per source and advance while either source has results", async () => {
	const addCustomer = exatronCrm.prepare("INSERT INTO clientes (CODIGO, RAZAO) VALUES (?, 'Candidato de paginação')");
	const addContact = directory.prepare("INSERT INTO contacts (id, instance, name, is_deleted) VALUES (?, 'exatron', 'Candidato de paginação', 0)");
	for (let index = 1; index <= 12; index++) {
		addCustomer.run(100 + index);
		if (index === 1) addContact.run(100 + index);
	}
	const input = { searchText: "Candidato", searchColumn: "all" };
	assert.deepEqual((await lookup(exatron, input)).customers.map(customer => customer.id), [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
	assert.equal((await lookup(exatron, input)).hasNext, true);
	const second = await lookup(exatron, { ...input, page: 2 });
	assert.deepEqual(second.customers.map(customer => customer.id), [111, 112]);
	assert.deepEqual(second.contacts, []);
	assert.equal(second.hasNext, false);
});

test("reject bad parameters before SQL and register the rate-limited ADMIN route", async () => {
	const unexpected = async () => { throw new Error("Called SQL before validation"); };
	for (const input of [undefined, { searchText: " ", searchColumn: "all" }, { searchText: "test", searchColumn: "message" }, {
		searchText: "test", searchColumn: "name", page: "1"
	}, { searchText: "test", searchColumn: "name", page: 0 }]) {
		await assert.rejects(readMonitorPeople(exatron, input, { contacts: unexpected, customers: unexpected }), /busca|Página/);
	}
	const controller = readFileSync(join(__dirname, "../../controllers/monitor.controller.ts"), "utf8").replace(/\r\n/g, "\n");
	assert.ok(controller.includes('"/api/whatsapp/monitor/people",\n\t\t\tisAuthenticated,\n\t\t\tisAdmin,\n\t\t\tprotectedRead("monitor.people"'));
});

test("distinguishes exact customer and ERP codes from partial matches in other fields", async () => {
	const term = "4799";
	exatronCrm.exec("INSERT INTO clientes (CODIGO, RAZAO, COD_ERP) VALUES (4799, 'Código interno', '000A-4799')");
	const general = await lookup(exatron, { searchColumn: "all", searchText: term });
	assert.deepEqual(general.customers.map(row => [row.id, row.searchMatches, row.exactSearchMatch]), [
		[4799, ["customerCode", "erpCode"], true],
		[12, ["phone"], false]
	]);
	assert.deepEqual(general.contacts[0]?.searchMatches, ["phone"]);
	for (const [searchColumn, searchText] of [["customerCode", term], ["erpCode", "000A-4799"]]) {
		const specific = await lookup(exatron, { searchColumn, searchText });
		assert.deepEqual(specific.contacts, []);
		assert.deepEqual(specific.customers.map(row => [row.id, row.searchMatches]), [[4799, [searchColumn]]]);
	}
	const document = await lookup(exatron, { searchColumn: "document", searchText: "20001234000108" });
	assert.deepEqual(document.customers.map(row => row.searchMatches), [["document"]]);
});

test("orders exact, prefix and partial matches even with multiple prefixes", async () => {
	exatronCrm.exec(`INSERT INTO clientes (CODIGO, RAZAO, COD_ERP) VALUES
		(881, 'Outra Aurora', NULL), (882, 'Aurora Sul', 'Aurora-1'), (883, 'Aurora', NULL)`);
	const result = await lookup(exatron, { searchColumn: "all", searchText: "Aurora" });
	assert.deepEqual(result.customers.map(row => [row.id, row.exactSearchMatch, !!row.prefixSearchMatch, row.searchMatches]), [
		[883, true, false, ["legalName"]],
		[882, false, true, ["legalName", "erpCode"]],
		[881, false, false, ["legalName"]]
	]);
});
