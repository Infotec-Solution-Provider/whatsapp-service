import { Prisma } from "@prisma/client";
import { BadRequestError, ConflictError, UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import database from "./prisma.service";
import { startChatCardModels, type StartChatCardModel } from "./start-chat-cards.models";

const MODEL = "start_chat_card_model";
const ALLOW_PERSONAL = "start_chat_card_allow_personal";
const PREFERENCE = "start_chat_card_preference";

type SettingsDb = Pick<Prisma.TransactionClient, "parameter" | "wppSector">;
type Policy = { model: StartChatCardModel | null; allowPersonal: boolean | null };
type Change =
	| { scope: "USER"; previous: StartChatCardModel | null; value: StartChatCardModel | null }
	| { scope: "INSTANCE" | "SECTOR"; sectorId: number | null; previous: Policy; value: Policy };

function isModel(value: unknown): value is StartChatCardModel {
	return startChatCardModels.some(model => model === value);
}

function isObject(value: unknown, keys: string[]): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value)
		&& Object.keys(value).every(key => keys.includes(key));
}

function isPolicy(value: unknown): value is Policy {
	return isObject(value, ["model", "allowPersonal"])
		&& (value["model"] === null || isModel(value["model"]))
		&& (value["allowPersonal"] === null || typeof value["allowPersonal"] === "boolean");
}

function parseChange(input: unknown): Change {
	const invalid = () => new BadRequestError("Configuração inválida para o modelo de card.");
	if (!isObject(input, ["scope", "sectorId", "previous", "value"])) throw invalid();
	const { scope, sectorId, previous, value } = input;
	if (scope !== "SECTOR" && sectorId !== undefined) throw invalid();
	if (scope === "USER") {
		if ((value !== null && !isModel(value)) || (previous !== null && !isModel(previous))) throw invalid();
		return { scope, previous, value };
	}
	if (!isPolicy(previous) || !isPolicy(value)) throw invalid();
	if (scope === "INSTANCE") return { scope, sectorId: null, previous, value };
	if (scope !== "SECTOR" || typeof sectorId !== "number" || !Number.isInteger(sectorId) || sectorId < 1 || sectorId > 2147483647)
		throw invalid();
	return { scope, sectorId, previous, value };
}

function managesCards(session: SessionData) {
	return session.impersonatorId == null && (session.role === "ADMIN" || session.role === "SUPERVISOR");
}

async function snapshot(session: SessionData, db: SettingsDb) {
	const { instance, userId, sectorId } = session;
	const manage = managesCards(session);
	const [sectors, rows] = await Promise.all([
		db.wppSector.findMany({
			where: manage ? { instance } : { instance, id: sectorId ?? 0 },
			select: { id: true, name: true },
			orderBy: { name: "asc" }
		}),
		db.parameter.findMany({
			where: {
				instance,
				OR: [
					{ scope: "INSTANCE", sectorId: null, userId: null, key: { in: [MODEL, ALLOW_PERSONAL] } },
					{ scope: "SECTOR", ...(manage ? {} : { sectorId: sectorId ?? 0 }), userId: null, key: { in: [MODEL, ALLOW_PERSONAL] } },
					{ scope: "USER", userId, sectorId: null, key: PREFERENCE }
				]
			},
			orderBy: { id: "asc" },
			select: { scope: true, sectorId: true, key: true, value: true }
		})
	]);

	// The unique index contains nullable columns. As in parameter-settings, the latest row wins.
	const company: Policy = { model: null, allowPersonal: null };
	const bySector = new Map<number, Policy>(sectors.map(({ id }) => [id, { model: null, allowPersonal: null }]));
	let personal: StartChatCardModel | null = null;
	for (const row of rows) {
		if (row.scope === "USER") {
			personal = isModel(row.value) ? row.value : null;
			continue;
		}
		const policy = row.scope === "INSTANCE" ? company : bySector.get(row.sectorId!);
		if (!policy) continue;
		if (row.key === MODEL) policy.model = isModel(row.value) ? row.value : null;
		if (row.key === ALLOW_PERSONAL) policy.allowPersonal = row.value === "true";
	}

	const currentSector = bySector.get(sectorId);
	const defaultModel = currentSector?.model ?? company.model ?? "team";
	const allowPersonal = currentSector?.allowPersonal ?? company.allowPersonal ?? false;
	const preference = allowPersonal ? personal : null;
	return {
		defaultModel, allowPersonal, preference, model: preference ?? defaultModel,
		...(manage ? { management: {
			instance: company,
			sectors: sectors.map(sector => ({ ...sector, ...bySector.get(sector.id)! }))
		} } : {})
	};
}

type Target = { instance: string; scope: Change["scope"]; sectorId: number | null; userId: number | null };

async function persist(db: SettingsDb, target: Target, key: string, value: string | boolean | null) {
	const where = { ...target, key };
	if (value === null) {
		await db.parameter.deleteMany({ where });
		return;
	}
	const data = { value: String(value) };
	const existing = await db.parameter.findFirst({ where, select: { id: true } });
	if (existing) await db.parameter.updateMany({ where, data });
	else await db.parameter.create({ data: { ...where, ...data } });
}

function conflict() {
	return new ConflictError("Os modelos foram alterados em outra sessão. Recarregue as configurações.");
}

export const startChatCardSettings = {
	get(session: SessionData) {
		return snapshot(session, database);
	},

	async save(session: SessionData, body: unknown) {
		if (session.impersonatorId != null) throw new UnauthorizedError("A sessão simulada não pode alterar os modelos.");
		const change = parseChange(body);
		if (change.scope !== "USER" && !managesCards(session)) throw new UnauthorizedError("Acesso restrito à supervisão.");
		const { instance, userId } = session;
		try {
			return await database.$transaction(async tx => {
				// Check permission and the previous value under the same transaction as the write.
				const current = await snapshot(session, tx);
				if (change.scope === "USER") {
					if (!current.allowPersonal) throw new UnauthorizedError("A escolha de modelo está bloqueada pela supervisão.");
					if (change.previous !== current.preference) throw conflict();
					await persist(tx, { instance, userId, sectorId: null, scope: "USER" }, PREFERENCE, change.value);
				} else {
					const { scope, sectorId, previous, value } = change;
					const policy = scope === "INSTANCE" ? current.management?.instance
						: current.management?.sectors.find(sector => sector.id === sectorId);
					if (!policy) throw new BadRequestError("Setor não encontrado nesta empresa.");
					if (policy.model !== previous.model || policy.allowPersonal !== previous.allowPersonal) throw conflict();
					const target = { instance, scope, sectorId, userId: null };
					if (value.model !== previous.model) await persist(tx, target, MODEL, value.model);
					if (value.allowPersonal !== previous.allowPersonal) await persist(tx, target, ALLOW_PERSONAL, value.allowPersonal);
				}
				return snapshot(session, tx);
			}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
		} catch (error) {
			if ((error as { code?: string })?.code === "P2034") throw conflict();
			throw error;
		}
	}
};
