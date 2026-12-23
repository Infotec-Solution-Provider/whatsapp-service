import { Request, RequestHandler, Response, Router } from "express";
import multer from "multer";
import { BadRequestError, ConflictError, InternalServerError } from "@rgranatodutra/http-errors";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import isAdmin from "../middlewares/is-admin.middleware";
import requireSessionMonitoring from "../middlewares/require-session-monitoring.middleware";
import whatsappService from "../services/whatsapp.service";
import sectorClientsService from "../services/sector-clients.service";
import { pauseAdmissionFailure } from "../services/operator-pause-admission";
import { WabaTemplateBodyValuesError } from "../utils/waba-send";
import positiveResourceId from "../utils/positive-resource-id";
import { MAX_TEMPLATE_MEDIA, parseTemplateMedia } from "../services/meta-flow-form";
import { MetaGraphError } from "../services/meta-management.graph";

const singleMedia = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: MAX_TEMPLATE_MEDIA + 1, files: 1, fields: 0, parts: 2 },
}).single("media");
const readMedia: RequestHandler = (req, res, next) => singleMedia(req, res, (error: unknown) =>
	next(error ? new BadRequestError("Envie uma imagem JPEG ou PNG de até 5 MB ou vídeo MP4 de até 16 MB.") : undefined));

class WhatsappController {
	constructor(public readonly router: Router) {
		this.router.get("/api/whatsapp/:clientId/groups", isAuthenticated, this.getGroups);
		this.router.get("/api/whatsapp/:clientId/templates", isAuthenticated, this.getTemplates);
		this.router.post("/api/whatsapp/:clientId/templates/media", isAuthenticated, readMedia, this.uploadTemplateMedia);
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
		const clientId = positiveResourceId(req.params["clientId"]);
		res.setHeader("Cache-Control", "no-store");
		if (req.session.role !== "ADMIN") {
			const channels = await sectorClientsService.list(req.session, req.session.sectorId);
			if (!channels.some(channel => channel.id === clientId)) throw new BadRequestError("Canal indisponível para o setor.");
		}
		const templates = await whatsappService.getTemplates(clientId, req.session.instance);

		res.status(200).json({ templates });
	}

	private async uploadTemplateMedia(req: Request, res: Response) {
		const clientId = positiveResourceId(req.params["clientId"]);
		try {
			const mediaId = await whatsappService.uploadTemplateMedia(req.session, clientId, parseTemplateMedia(req.file));
			res.status(201).json({ mediaId });
		} catch (error) {
			if (error instanceof MetaGraphError) throw new BadRequestError(error.message);
			throw error;
		}
	}

	private async sendTemplate(req: Request, res: Response) {
		try {
			const clientId = positiveResourceId(req.params["clientId"]);
			const session = req.session;
			const { chatId, contactId, data } = req.body ?? {};

			await whatsappService.sendTemplateInChat(session, clientId, data, positiveResourceId(chatId), positiveResourceId(contactId));

			res.status(201).send();
		} catch (err: any) {
			if (pauseAdmissionFailure(err) || err instanceof BadRequestError || err instanceof ConflictError || err instanceof InternalServerError) throw err;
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
