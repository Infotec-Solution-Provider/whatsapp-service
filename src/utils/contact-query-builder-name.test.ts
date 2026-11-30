import assert from "node:assert/strict";
import type { ContactsFilters } from "../services/contacts.service";
import { ContactQueryBuilder } from "./contact-query-builder";

function query(name: string, instance = "nunes") {
	return ContactQueryBuilder.buildWhereConditions({ name } as ContactsFilters, instance);
}

assert.deepEqual(query("Maria Silva").params, ["Maria Silva", "Maria%20Silva"]);
assert.deepEqual(query("Teste 100%_").params, ["Teste 100%_", "Teste%20100%25_"]);
assert.deepEqual(query("Silva").params, ["Silva"]);
assert.deepEqual(query("Maria Silva", "karsten").params, ["%Maria Silva%"]);
assert.ok(query("Maria Silva", "karsten").conditions.includes("ctt.name LIKE ?"));
const accented = query("joão (a.b)*");
assert.ok(accented.conditions.some(condition => condition.includes(" REGEXP ?")));
const pattern = new RegExp(String(accented.params[1]));
assert.ok(pattern.test(encodeURIComponent("JOÃO (A.B)*").toLowerCase()));
assert.ok(pattern.test(encodeURIComponent("João (a.b)* Filho").toLowerCase()));
assert.equal(pattern.test(encodeURIComponent("João (a-b)*").toLowerCase()), false);
