import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ConflictError, InternalServerError } from "@rgranatodutra/http-errors";
import { sameTenantIdentity } from "../utils/odim-access-only";
import positiveResourceId from "../utils/positive-resource-id";

type SectorMap = ReadonlyMap<number, number>;
let cached: { file: string; pin: string; sectors: SectorMap } | undefined;

function approvedPilotSectors(file: string, pin: string): SectorMap {
	if (cached?.file === file && cached.pin === pin) return cached.sectors;
	if (!isAbsolute(file) || !/^[a-f0-9]{64}$/.test(pin) || statSync(file).size > 65536)
		throw new Error("Invalid Odim pilot policy reference.");
	const bytes = readFileSync(file);
	if (bytes.length > 65536 || createHash("sha256").update(bytes).digest("hex") !== pin)
		throw new Error("Invalid Odim pilot policy hash.");
	const policy = JSON.parse(bytes.toString("utf8")) as {
		instance?: unknown;
		enabled?: unknown;
		revision?: unknown;
		sectorIds?: unknown;
		crmSectorByWhatsappSector?: unknown;
		evidence?: { crmHost?: unknown; crmDatabase?: unknown };
	} | null;
	const mapping = policy?.crmSectorByWhatsappSector;
	const approved = policy?.sectorIds;
	if (policy?.instance !== "odim" || policy.enabled !== true ||
		typeof policy.revision !== "string" || !policy.revision.trim() || policy.revision.length > 128 ||
		policy.evidence?.crmHost !== "127.0.0.1" || policy.evidence.crmDatabase !== "homolog-crm-odim" ||
		!Array.isArray(approved) || !approved.length || new Set(approved).size !== approved.length ||
		!mapping || typeof mapping !== "object" || Array.isArray(mapping))
		throw new Error("Invalid Odim pilot policy structure.");

	// The pilot policy uses WhatsApp IDs as keys and CRM SETOR values as values.
	const sectors = new Map<number, number>();
	for (const [rawWhatsapp, rawCrm] of Object.entries(mapping)) {
		const whatsapp = positiveResourceId(rawWhatsapp);
		if (typeof rawCrm !== "number" || !approved.includes(whatsapp))
			throw new Error("Invalid Odim sector mapping.");
		const crm = positiveResourceId(rawCrm);
		if (sectors.has(crm)) throw new Error("Ambiguous Odim sector mapping.");
		sectors.set(crm, whatsapp);
	}
	if (sectors.size !== approved.length) throw new Error("Incomplete Odim sector mapping.");
	cached = { file, pin, sectors };
	return sectors;
}

export function userParameterSector(instance: string, rawSector: number | null): { id: number | null; mapped: boolean } {
	const crmSector = Number(rawSector);
	const id = Number.isSafeInteger(crmSector) && crmSector > 0 && crmSector <= 2147483647 ? crmSector : null;
	if (!sameTenantIdentity(instance, "odim") || process.env["ODIM_HOMOLOG_PILOT_ENABLED"] !== "true")
		return { id, mapped: false };
	let sectors: SectorMap;
	try {
		sectors = approvedPilotSectors(
			process.env["ODIM_HOMOLOG_PILOT_POLICY_FILE"] ?? "",
			process.env["ODIM_HOMOLOG_PILOT_POLICY_SHA256"] ?? "",
		);
	} catch {
		throw new InternalServerError("Não foi possível confirmar o mapa de setores do piloto da Odim.");
	}
	const whatsapp = id === null ? null : sectors.get(id);
	if (whatsapp === undefined) throw new ConflictError("O setor CRM do usuário ainda não tem vínculo aprovado no WhatsApp.");
	return { id: whatsapp, mapped: true };
}
