import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { createPool } from "mysql2/promise";
import type { DatabaseClient } from "../prisma.service";
import { createTenantSqlRouter } from "../../tenant-sql/router";
import { contactAvatarTables } from "./contact-avatar-schema";
import { MysqlContactAvatarStore } from "./contact-avatar-store";
import { CONTACT_AVATAR_MAX_AGE_MS, CONTACT_AVATAR_REFRESH_MS, type ContactAvatarTarget } from "./contact-avatar-types";

const connection = process.env["CONTACT_AVATAR_MYSQL_TEST_URL"];
const migrationName = "20261202130000_contact_avatars";
const originalsMigrationName = "20261208140000_contact_avatar_originals";
const weeklyMigrationName = "20261208160000_contact_avatar_weekly";
const setup = [
	{ tenantSql: false, migrationPath: `prisma/migrations/${migrationName}/migration.sql` },
	{ tenantSql: true, migrationPath: `prisma/tenant-sql/${migrationName}.sql` }
];

for (const { tenantSql, migrationPath } of setup) test(`MySQL avatar store in ${tenantSql ? "tenant SQL" : "central Prisma"} mode`, {
	skip: !connection
}, async () => {
	const url = new URL(connection!);
	assert.ok(url.protocol === "mysql:" && ["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname === "/avatar_test");
	const pool = createPool(url.href);
	const instance = "avatar-tenant-a";
	const other = "avatar-tenant-b";
	const db = tenantSql ? createTenantSqlRouter(new Map([[instance, pool], [other, pool]])) as unknown as DatabaseClient :
		new PrismaClient({ datasources: { db: { url: url.href } } });
	const { avatars, sessions } = contactAvatarTables(tenantSql);
	const chats = tenantSql ? "wpp_runtime_chats" : "chats";
	const contacts = tenantSql ? "wpp_runtime_contacts" : "contacts";
	const store = new MysqlContactAvatarStore(db, tenantSql);
	const target: ContactAvatarTarget = { instance, clientId: 7, sessionKey: "a".repeat(64), contactId: 9, jid: "5511888888888@s.whatsapp.net" };
	const alternate = { ...target, sessionKey: "b".repeat(64), jid: "5511888888888@lid" };
	const otherTarget = { ...target, instance: other, contactId: 10 };
	const dormant = { ...target, clientId: 19, contactId: 12, jid: "5511888888991@s.whatsapp.net" };
	const noPhoto = { ...target, clientId: 23, contactId: 13, jid: "5511888888992@s.whatsapp.net" };
	const image = Buffer.from([0, 255, 1, 254, 2, 253]);
	const version = "c".repeat(64);
	const original = { key: "d".repeat(64) };
	const replacement = { key: "e".repeat(64) };
	const unblockSession = () => pool.execute(`UPDATE ${sessions} SET next_request_at = UTC_TIMESTAMP(3) WHERE instance = ?`, [instance]);
	const expireCache = (key: string) => pool.execute(`UPDATE ${avatars} SET refresh_at = UTC_TIMESTAMP(3) WHERE instance = ? AND session_key = ?`,
		[instance, key]);
	try {
		await pool.execute(`CREATE TABLE ${contacts} (
			id INT PRIMARY KEY, instance VARCHAR(191) COLLATE utf8mb4_unicode_ci NOT NULL,
			is_deleted BOOLEAN NOT NULL DEFAULT 0
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
		await pool.execute(`CREATE TABLE ${chats} (
			id INT PRIMARY KEY AUTO_INCREMENT, instance VARCHAR(191) COLLATE utf8mb4_unicode_ci NOT NULL,
			contact_id INT NOT NULL, is_finished BOOLEAN NOT NULL DEFAULT 0,
			INDEX fixture_active_contact (instance, contact_id, is_finished)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
		await pool.execute(`INSERT INTO ${contacts} (id, instance) VALUES (?, ?), (?, ?), (?, ?), (?, ?), (?, ?)`,
			[target.contactId, instance, otherTarget.contactId, other, 11, instance, dormant.contactId, instance, noPhoto.contactId, instance]);
		await pool.execute(`INSERT INTO ${chats} (instance, contact_id, is_finished) VALUES (?, ?, 0), (?, ?, 0), (?, ?, 1), (?, ?, 0)`,
			[instance, target.contactId, other, otherTarget.contactId, instance, dormant.contactId, other, dormant.contactId]);
		const migration = await readFile(resolve(migrationPath), "utf8");
		for (const sql of migration.split(";").map(statement => statement.trim()).filter(Boolean)) {
			await pool.execute(sql);
			await pool.execute(sql);
		}
		const legacy = { ...target, contactId: 11, jid: "5511888888899@s.whatsapp.net" };
		await pool.execute(`INSERT INTO ${avatars}
			(instance, client_id, session_key, jid, contact_id, refresh_at, hard_expires_at, updated_at, image_version, image_bytes)
			VALUES (?, ?, ?, ?, ?, TIMESTAMPADD(HOUR, -17, UTC_TIMESTAMP(3)), TIMESTAMPADD(HOUR, 1, UTC_TIMESTAMP(3)),
				TIMESTAMPADD(HOUR, -23, UTC_TIMESTAMP(3)), ?, ?)`,
			[instance, legacy.clientId, legacy.sessionKey, legacy.jid, legacy.contactId, version, image]);
		const originalsPath = migrationPath.replace(migrationName, originalsMigrationName);
		const originalsMigration = await readFile(resolve(originalsPath), "utf8");
		const connection = await pool.getConnection();
		try {
			for (let pass = 0; pass < (tenantSql ? 2 : 1); pass++) {
				for (const sql of originalsMigration.split(";").map(statement => statement.trim()).filter(Boolean)) {
					await connection.query(sql);
				}
			}
		} finally {
			connection.release();
		}
		assert.deepEqual(await store.readImage(legacy, version), image, "migration keeps the legacy thumbnail");
		assert.equal(await store.readOriginal(legacy), null, "legacy thumbnails are never presented as originals");
		const [originalColumns] = await pool.execute(
			"SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME LIKE 'original_%'",
			[avatars]
		);
		assert.deepEqual(originalColumns, [{ COLUMN_NAME: "original_key" }]);
		await pool.execute(`INSERT INTO ${avatars}
			(instance, client_id, session_key, jid, contact_id, refresh_at, updated_at)
			VALUES (?, ?, ?, ?, ?, TIMESTAMPADD(HOUR, 1, UTC_TIMESTAMP(3)), UTC_TIMESTAMP(3))`,
			[instance, noPhoto.clientId, noPhoto.sessionKey, noPhoto.jid, noPhoto.contactId]);
		await store.enqueue(instance, [dormant]); // already queued by the previous worker
		const weeklyMigration = await readFile(resolve(migrationPath.replace(migrationName, weeklyMigrationName)), "utf8");
		await pool.query(weeklyMigration);
		const [firstDates] = await pool.query(`SELECT refresh_at, hard_expires_at FROM ${avatars} ORDER BY client_id, jid`);
		await pool.query(weeklyMigration);
		const [secondDates] = await pool.query(`SELECT refresh_at, hard_expires_at FROM ${avatars} ORDER BY client_id, jid`);
		assert.deepEqual(secondDates, firstDates, "reapplying the migration leaves the new schedule intact");
		const dates = await store.readStates(instance, [legacy, noPhoto, dormant]);
		assert.ok(dates.find(row => row.jid === legacy.jid)!.retryAfterMs > 6 * 24 * 3600000,
			"legacy photos keep their current bytes and switch to weekly refresh");
		assert.ok(dates.find(row => row.jid === noPhoto.jid)!.retryAfterMs > CONTACT_AVATAR_REFRESH_MS - 60000,
			"legacy negative cache also switches to weekly refresh");
		assert.equal(dates.find(row => row.jid === dormant.jid)!.retryAfterMs, 0, "already queued legacy work remains due");
		assert.equal(await store.hasActiveConversation(dormant), false, "another tenant's open chat never authorizes this contact");
		assert.deepEqual(await store.listDueSessions(instance), [], "closed contacts are excluded from recurring refresh");
		assert.equal(await store.claim(instance, dormant.clientId), null, "claim also rejects already queued closed contacts");
		await pool.execute(`UPDATE ${chats} SET is_finished = 0 WHERE instance = ? AND contact_id = ?`,
			[instance, dormant.contactId]);
		await pool.execute(`UPDATE ${contacts} SET is_deleted = 1 WHERE id = ?`, [dormant.contactId]);
		assert.equal(await store.hasActiveConversation(dormant), false);
		assert.equal(await store.claim(instance, dormant.clientId), null, "an open chat for a deleted contact cannot refresh");
		await pool.execute(`UPDATE ${contacts} SET is_deleted = 0 WHERE id = ?`, [dormant.contactId]);
		assert.equal(await store.hasActiveConversation(dormant), true);
		await store.enqueue(instance, [dormant], "conversation-start");
		const reactivated = await store.claim(instance, dormant.clientId);
		assert.ok(reactivated);
		await store.complete(reactivated, { status: "absent", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS });
		await pool.execute(`UPDATE ${chats} SET is_finished = 1 WHERE instance = ? AND contact_id = ?`,
			[instance, dormant.contactId]);
		assert.equal(await store.hasActiveConversation(dormant), false, "worker can recheck a contact closed after claiming");
		await store.enqueue(instance, [target, target]);
		await store.enqueue(other, [otherTarget]);
		assert.deepEqual(await store.listDueSessions(instance), [target.clientId]);
		const [left, right] = await Promise.all([store.claim(instance, target.clientId), store.claim(instance, target.clientId)]);
		const job = left ?? right;
		assert.ok(job && (left === null || right === null));
		assert.ok(await store.claim(other, target.clientId), "same client number on another tenant has its own lease");
		assert.equal(await store.complete({ ...job, leaseToken: "wrong token" }, { status: "absent", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS }), null);
		assert.deepEqual(await store.complete(job, { status: "photo", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS,
			hardExpirationMs: CONTACT_AVATAR_MAX_AGE_MS, bytes: image, version, original }, 9000), { changed: true });
		assert.deepEqual(await store.readImage(target, version), image);
		assert.deepEqual(await store.readOriginal(target), original);
		assert.equal(await store.readImage(otherTarget, version), null);
		assert.equal(await store.readImage(alternate, version), null);
		assert.equal(await store.readOriginal(otherTarget), null);
		assert.equal(await store.readOriginal(alternate), null);
		assert.equal(await store.readOriginal({ ...target, contactId: 10 }), null);
		const [leaseRows] = await pool.execute(
			`SELECT TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), next_request_at) DIV 1000 AS cooldown
			FROM ${sessions} WHERE instance = ? AND client_id = ?`, [instance, target.clientId]);
		assert.ok(Number((leaseRows as Array<{ cooldown: number }>)[0]?.cooldown) > 3000,
			"fallback cooldown keeps the same session paced after releasing its lease");
		await store.enqueue(instance, [target, alternate]);
		const states = await store.readStates(instance, [target, alternate]);
		assert.equal(states.length, 2);
		assert.equal(states.find(row => row.sessionKey === target.sessionKey)?.pending, 0);
		assert.equal(states.find(row => row.sessionKey === target.sessionKey)?.hasOriginal, true);
		assert.equal((await store.readStates(instance, [{ ...target, contactId: 10 }]))[0]?.hasOriginal, false);
		assert.equal(states.find(row => row.sessionKey === alternate.sessionKey)?.pending, 1);
		assert.equal(await store.claim(instance, target.clientId), null, "new fingerprint shares the same channel rate limit");
		await unblockSession();
		const next = await store.claim(instance, target.clientId);
		assert.equal(next?.sessionKey, alternate.sessionKey);
		assert.deepEqual(await store.complete(next!, { status: "unavailable", retry: true, refreshAfterMs: 15000 }), { changed: false });
		await store.enqueue(instance, [alternate], "conversation-start");
		assert.equal((await store.readStates(instance, [alternate]))[0]?.pending, 1);
		assert.ok((await store.readStates(instance, [alternate]))[0]!.retryAfterMs > 10000, "conversation start cannot bypass retry backoff");
		await unblockSession();
		assert.ok((await store.readStates(instance, [target]))[0]!.retryAfterMs > CONTACT_AVATAR_REFRESH_MS - 60000);
		await store.enqueue(instance, [target], "conversation-start");
		await store.enqueue(instance, [target], "conversation-start");
		assert.equal((await store.readStates(instance, [target]))[0]?.version, version, "cached photo can be served while refreshing");
		const refresh = await store.claim(instance, target.clientId);
		assert.equal(refresh?.sessionKey, target.sessionKey);
		assert.deepEqual(await store.readOriginal(target), original);
		assert.deepEqual(await store.complete(refresh!, { status: "photo", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS,
			hardExpirationMs: CONTACT_AVATAR_MAX_AGE_MS, bytes: image, version }), { changed: false });
		assert.deepEqual(await store.readImage(target, version), image);
		assert.deepEqual(await store.readOriginal(target), original, "a preview refresh leaves the stored original intact");
		await pool.execute(`UPDATE ${avatars} SET hard_expires_at = TIMESTAMPADD(SECOND, -1, UTC_TIMESTAMP(3)),
			updated_at = TIMESTAMPADD(DAY, -30, UTC_TIMESTAMP(3)) WHERE instance = ? AND session_key = ? AND jid = ?`,
			[instance, target.sessionKey, target.jid]);
		assert.equal(await store.readImage(target, version), null, "expired thumbnail is not served while waiting for cleanup");
		assert.equal(await store.prune(instance), 1);
		assert.deepEqual(await store.readOriginal(target), original, "original outlives thumbnail expiry and old metadata cleanup");
		assert.equal((await store.readStates(instance, [target]))[0]?.hasOriginal, true);
		assert.equal((await store.readStates(instance, [target]))[0]?.version, null);
		await unblockSession();
		await expireCache(target.sessionKey);
		assert.ok((await store.listDueSessions(instance)).includes(target.clientId),
			"weekly refresh becomes due even without a browser or new message");
		const replace = await store.claim(instance, target.clientId);
		assert.ok(replace);
		assert.deepEqual(await store.complete(replace, { status: "original", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, original: replacement }),
			{ changed: true, retiredOriginal: original });
		assert.deepEqual(await store.readOriginal(target), replacement);
		assert.equal(await store.readImage(target, version), null, "saving an original alone does not create a thumbnail");
		await unblockSession();
		await expireCache(target.sessionKey);
		await store.enqueue(instance, [target]);
		const absence = await store.claim(instance, target.clientId);
		assert.ok(absence);
		assert.deepEqual(await store.complete(absence, { status: "absent", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS }),
			{ changed: true, retiredOriginal: replacement });
		assert.equal(await store.readImage(target, version), null, "confirmed privacy restriction erases cached photo immediately");
		assert.equal(await store.readOriginal(target), null, "confirmed privacy restriction erases the original too");
		await store.enqueue(instance, [target]);
		assert.equal((await store.readStates(instance, [target]))[0]?.pending, 0, "a confirmed absence is negatively cached");

		await unblockSession();
		await pool.execute(`UPDATE ${avatars} SET original_key = ?, refresh_at = UTC_TIMESTAMP(3)
			WHERE instance = ? AND session_key = ? AND jid = ?`, [original.key, instance, legacy.sessionKey, legacy.jid]);
		assert.deepEqual(await store.readOriginal(legacy), original);
		await store.enqueue(instance, [legacy]);
		const previousContactJob = await store.claim(instance, legacy.clientId);
		assert.ok(previousContactJob);
		assert.equal(previousContactJob.jid, legacy.jid);
		const rebound = { ...legacy, contactId: 12 };
		await store.enqueue(instance, [rebound]);
		assert.equal(await store.readOriginal(legacy), null);
		assert.equal(await store.readOriginal(rebound), null, "reassigning a JID invalidates the previous contact's reference");
		assert.equal((await store.readStates(instance, [rebound]))[0]?.hasOriginal, false);
		assert.equal(await store.complete(previousContactJob, { status: "original", refreshAfterMs: 21600000, original: replacement }), null,
			"a late result from the previous association is not committed");
	} finally {
		await pool.execute(`DROP TABLE IF EXISTS ${avatars}, ${sessions}, ${chats}, ${contacts}`);
		if (!tenantSql) await db.$disconnect();
		await pool.end();
	}
});
