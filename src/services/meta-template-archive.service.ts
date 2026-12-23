import { currentDatabaseTenant, normalizeDatabaseTenant, withDatabaseTenant } from "../utils/database-tenant-context";
import { MetaGraphError, type MetaTemplate } from "./meta-management.graph";
import database from "./prisma.service";

type Scope = "local" | "meta";
type ArchiveRow = {
	templateId: string;
	name: string;
	language: string;
	archivedAt: Date;
	scope: Scope;
};

function checkScope(instance: string, accountId?: string): void {
	const tenant = currentDatabaseTenant();
	if (!normalizeDatabaseTenant(instance) || (tenant && tenant !== instance) ||
		(accountId !== undefined && !/^[1-9]\d{0,31}$/.test(accountId))) {
		throw new MetaGraphError(403, "META_ARCHIVE_SCOPE", "Conta indisponível para esta empresa.");
	}
}

// Local records control selection. The Meta row only records the date of a confirmed
// operation in this CRM. The actual remote status always comes from the provider.
export async function loadArchiveState(instance: string, accountId: string) {
	checkScope(instance, accountId);
	const rows = await withDatabaseTenant(instance, async () => database.$queryRawUnsafe<ArchiveRow[]>(
		`SELECT template_id AS templateId, template_name AS name, language, archived_at AS archivedAt, scope
		 FROM meta_template_archives WHERE instance = ? AND account_id = ?`, instance, accountId
	));
	const local = new Map<string, { name: string; language: string; archivedAt: string }>();
	const meta = new Map<string, string>();
	for (const row of rows) {
		const archivedAt = row.archivedAt.toISOString();
		if (row.scope === "local") local.set(row.templateId, { name: row.name, language: row.language, archivedAt });
		if (row.scope === "meta") meta.set(row.templateId, archivedAt);
	}
	return { local, meta };
}

export async function loadLocalArchives(instance: string, accountId: string) {
	return (await loadArchiveState(instance, accountId)).local;
}

export async function listLocalArchivesByName(instance: string, name: string, language: string | null) {
	checkScope(instance);
	return withDatabaseTenant(instance, async () => database.$queryRawUnsafe<Array<{
		accountId: string; templateId: string; language: string;
	}>>(
		`SELECT account_id AS accountId, template_id AS templateId, language
		 FROM meta_template_archives WHERE instance = ? AND scope = 'local' AND template_name = ?
		 AND (? IS NULL OR language = ?)`, instance, name, language, language
	));
}

export async function saveArchive(instance: string, accountId: string, template: Pick<MetaTemplate, "id" | "name" | "language">,
	scope: Scope, userId: number): Promise<void> {
	checkScope(instance, accountId);
	await withDatabaseTenant(instance, async () => database.$executeRawUnsafe(
		`INSERT INTO meta_template_archives
		 (instance, account_id, template_id, scope, template_name, language, archived_at, archived_by)
		 VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?)
		 ON DUPLICATE KEY UPDATE archived_at = IF(scope = 'meta', UTC_TIMESTAMP(3), archived_at),
		 archived_by = IF(scope = 'meta', ?, archived_by)`,
		instance, accountId, template.id, scope, template.name, template.language, userId, userId
	));
}

export async function removeArchive(instance: string, accountId: string, templateId: string, scope: Scope | "both"): Promise<void> {
	checkScope(instance, accountId);
	await withDatabaseTenant(instance, async () => database.$executeRawUnsafe(
		`DELETE FROM meta_template_archives WHERE instance = ? AND account_id = ? AND template_id = ?
		 AND (? = 'both' OR scope = ?)`, instance, accountId, templateId, scope, scope
	));
}
