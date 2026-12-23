import { Request, Response, Router } from "express";
import { BadRequestError } from "@rgranatodutra/http-errors";
import prismaService from "../services/prisma.service";
import sectorsService from "../services/sectors.service";
import publicBiRateLimit from "../middlewares/public-bi-rate-limit.middleware";
import publicBiAuthenticated from "../middlewares/public-bi-auth.middleware";
import { requireInternalServiceToken } from "../middlewares/only-local.middleware";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import { templateAvailability } from "./meta-template-availability.controller";
import { parseOptionalInstance } from "../utils/chat-scope";
import { normalizeDatabaseTenant, withDatabaseTenant } from "../utils/database-tenant-context";

interface TriggerCatalogOption {
	id: number;
	name: string;
}

function labelTriggerOptions(options: TriggerCatalogOption[], label: string): TriggerCatalogOption[] {
	return options.map(({ id, name }) => ({ id, name: name.trim() || `${label} #${id}` }));
}

class SectorsController {
	constructor(public readonly router: Router) {
		this.router.get(
			"/api/whatsapp/sectors",
			publicBiAuthenticated,
			publicBiRateLimit,
			this.getSectors
		);
		this.router.get(
			"/api/internal/whatsapp/agent-trigger-options",
			requireInternalServiceToken,
			this.getAgentTriggerOptions
		);
		this.router.get("/api/whatsapp/template-availability", isAuthenticated, templateAvailability);
	}

	private async getSectors(req: Request, res: Response) {
		const instance = req.session.instance;
		const wallets = await sectorsService.getSectors(instance);

		res.status(200).json({
			message: "Sectors retrieved successfully!",
			data: wallets
		});
	}

	private async getAgentTriggerOptions(req: Request, res: Response) {
		const instance = normalizeDatabaseTenant(parseOptionalInstance(req.query["instance"]));
		if (!instance) throw new BadRequestError("Informe uma empresa válida para o catálogo de gatilhos.");

		// O roteador SQL de homologação projeta todos os campos no findMany.
		// O catálogo precisa ler apenas os nomes e IDs, sem credenciais do canal.
		const [channels, sectors] = await withDatabaseTenant(instance, () => Promise.all([
			prismaService.$queryRaw<TriggerCatalogOption[]>`
				SELECT id, name FROM clients WHERE instance = ${instance} AND id > 0 ORDER BY name, id
			`,
			prismaService.$queryRaw<TriggerCatalogOption[]>`
				SELECT id, name FROM sectors WHERE instance = ${instance} AND id > 0 ORDER BY name, id
			`
		]));

		res.status(200).json({
			message: "Opções de gatilhos recuperadas com sucesso.",
			data: {
				channels: labelTriggerOptions(channels, "Canal"),
				sectors: labelTriggerOptions(sectors, "Setor")
			}
		});
	}
}

export default new SectorsController(Router());
