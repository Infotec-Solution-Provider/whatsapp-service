import type { Prisma } from "@prisma/client";
import type { SessionData } from "../sdk-local";

export function preferDefaultChannel<T extends { id: number }>(channels: T[], defaultClientId: number | null) {
	const index = channels.findIndex(channel => channel.id === defaultClientId);
	if (index < 1) return channels;
	return [channels[index]!, ...channels.slice(0, index), ...channels.slice(index + 1)];
}

export async function orderByVisibleSectorDefault<T extends { id: number }>(
	database: Pick<Prisma.TransactionClient, "$queryRawUnsafe">,
	session: Pick<SessionData, "instance" | "sectorId">,
	channels: T[]
) {
	if (channels.length < 2) return channels;
	const ids = channels.map(channel => channel.id);
	const defaults = await database.$queryRawUnsafe<{ sectorId: number; clientId: number }[]>(
		"SELECT s.id AS sectorId,s.default_client_id AS clientId FROM sectors s " +
			"JOIN _sector_clients sc ON sc.B=s.id AND sc.A=s.default_client_id " +
			"WHERE s.instance=? AND s.default_client_id IN (" + ids.map(() => "?").join(",") + ")",
		session.instance,
		...ids
	);
	const ownDefault = defaults.find(sector => sector.sectorId === session.sectorId)?.clientId;
	const visibleDefaults = [...new Set(defaults.map(sector => sector.clientId))];
	const preferred = ownDefault ?? (visibleDefaults.length === 1 ? visibleDefaults[0]! : null);
	return preferDefaultChannel(channels, preferred);
}
