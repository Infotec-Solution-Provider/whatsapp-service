import type { Prisma } from "@prisma/client";
import { UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../../sdk-local";

export function assertMonitorPeopleAdmin(session: SessionData) {
	if (session.role !== "ADMIN") throw new UnauthorizedError("Acesso restrito a administradores.");
}

export function monitorPeopleSector(session: SessionData): number | null {
	// Nunes uses operadores.SETOR as both the session claim and the WhatsApp sector ID.
	if (session.instance !== "nunes" || session.sectorId === 3) return null;
	if (!Number.isSafeInteger(session.sectorId) || session.sectorId < 1) {
		throw new UnauthorizedError("Setor da sessão indisponível para a Monitoria.");
	}
	return session.sectorId;
}

export function monitorPeopleCustomerAllowed(session: SessionData, crmSectorId: number | null): boolean {
	const sectorId = monitorPeopleSector(session);
	return sectorId === null || Number(crmSectorId) === sectorId;
}

export function monitorPeopleContactWhere(session: SessionData): Prisma.WppContactWhereInput {
	const sectorId = monitorPeopleSector(session);
	return {
		instance: session.instance, isDeleted: false,
		OR: [{ whatsappId: null }, { whatsappId: { not: { endsWith: "@g.us" } } }],
		...(sectorId === null ? {} : { sectors: { some: { sectorId, sector: { instance: session.instance } } } })
	};
}
