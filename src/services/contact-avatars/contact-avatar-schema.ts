export function contactAvatarTables(tenantSql: boolean) {
	const prefix = tenantSql ? "wpp_runtime_" : "";
	return { avatars: `${prefix}contact_avatars`, sessions: `${prefix}contact_avatar_sessions` };
}
