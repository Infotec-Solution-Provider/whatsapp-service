import { Request, Response, Router } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import isAdmin from "../middlewares/is-admin.middleware";
import requireSessionMonitoring from "../middlewares/require-session-monitoring.middleware";
import whatsappService from "../services/whatsapp.service";
import sectorClientsService from "../services/sector-clients.service";
import { pauseAdmissionFailure } from "../services/operator-pause-admission";
import { WabaTemplateBodyValuesError } from "../utils/waba-send";

class WhatsappController {
	constructor(public readonly router: Router) {
		this.router.get("/api/whatsapp/:clientId/groups", isAuthenticated, this.getGroups);
		this.router.get("/api/whatsapp/:clientId/templates", isAuthenticated, this.getTemplates);
		this.router.post("/api/whatsapp/:clientId/templates/send", isAuthenticated, this.sendTemplate);
		this.router.get("/api/whatsapp/sector/:sectorId/clients", isAuthenticated, this.getClients);
		const accessPath = "/api/whatsapp/channel-sector-access";
		this.router.get(accessPath, isAuthenticated, isAdmin, requireSessionMonitoring, async (req, res) => {
			res.setHeader("Cache-Control", "no-store");
			res.json(await sectorClientsService.channelAccess(req.session));
		});
		this.router.put(accessPath + "/:clientId", isAuthenticated, isAdmin, requireSessionMonitoring, async (req, res) => {
			res.json(await sectorClientsService.updateChannelAccess(req.session, req.params["clientId"], req.body));
		});
	}

	private async getClients(req: Request, res: Response) {
		const clients = await sectorClientsService.list(req.session, req.params["sectorId"]);

		res.status(200).json({
			message: "Clients retrieved successfully!",
			data: clients
		});
	}

	private async getGroups(req: Request, res: Response) {
		const clientId = Number(req.params["clientId"]);
		const groups = await whatsappService.getGroups(clientId);

		res.status(200).json({
			message: "Groups retrieved successfully!",
			data: groups
		});
	}

	private async getTemplates(req: Request, res: Response) {
		const clientId = Number(req.params["clientId"]);
		const templates = await whatsappService.getTemplates(clientId);

		res.status(200).json({ templates });
	}

	private async sendTemplate(req: Request, res: Response) {
		try {
			const clientId = Number(req.params["clientId"]);
			const session = req.session;
			const { chatId, contactId, data, to } = req.body;

			await whatsappService.sendTemplate(session, clientId, to, data, chatId, contactId);

			res.status(201).send();
		} catch (err: any) {
			if (pauseAdmissionFailure(err)) throw err;
			if (err instanceof WabaTemplateBodyValuesError) {
				res.status(400).send({ message: err.message, error: err.message });
				return;
			}
			res.status(500).send({
				message: "failed to send template",
				error: err?.message || err
			});
		}
	}
}

export default new WhatsappController(Router());
