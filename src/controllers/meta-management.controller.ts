import { UnauthorizedError } from "@rgranatodutra/http-errors";
import { Router, json, type ErrorRequestHandler, type RequestHandler } from "express";
import multer from "multer";
import isAdmin from "../middlewares/is-admin.middleware";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import { parseMetaBudget, parseMetaCostPeriod } from "../services/meta-costs.calculation";
import metaCosts from "../services/meta-costs.service";
import { MetaGraphError } from "../services/meta-management.graph";
import metaManagement from "../services/meta-management.service";
import { parseTemplateAction } from "../services/meta-management.validation";
import { MAX_TEMPLATE_MEDIA, parseTemplateMedia } from "../services/meta-flow-form";
import { META_PHOTO_MAX_BYTES, parseMetaPhoto, parseMetaProfilePatch, parseMetaTemplateFilters, parseMetaTemplateInput } from "../services/meta-management.validation";
import parameters from "../services/parameters.service";

import sectorClients from "../services/sector-clients.service";
import requireSessionMonitoring from "../middlewares/require-session-monitoring.middleware";
import { MetaChannels } from "../services/meta-channels.service";
import database from "../services/prisma.service";

const channels = new MetaChannels(
	database, instance => parameters.getMetaPricingOnlyChannelId(instance),
	(instance, assets) => metaManagement.sharedAccounts(instance, assets),
	async (instance, id) => {
		const whatsapp = require("../services/whatsapp.service") as typeof import("../services/whatsapp.service");
		await whatsapp.default.reloadClient(instance, id);
	}
);
const router = Router();
const parseJson = json({ limit: "32kb" });
const uploadPhoto = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: META_PHOTO_MAX_BYTES + 1, files: 1, fields: 0, parts: 2 }
}).single("photo");
const parsePhoto: RequestHandler = (req, res, next) => uploadPhoto(req, res, (error: unknown) => {
	if (error && !(error instanceof multer.MulterError)) {
		next(new MetaGraphError(400, "META_INVALID_PHOTO", "Envie a foto no formato esperado."));
		return;
	}
	next(error);
});

function parseClientId(input: unknown): number {
	if (typeof input !== "string" || !/^[1-9]\d{0,9}$/.test(input) || Number(input) > 2147483647) {
		throw new MetaGraphError(400, "META_INVALID_CLIENT_ID", "Selecione um canal oficial válido.");
	}
	return Number(input);
}

router.use(isAuthenticated, isAdmin, async (req, _res, next) => {
	if (!(await parameters.isMetaManagementEnabled(req.session.instance))) {
		throw new MetaGraphError(403, "META_MANAGEMENT_DISABLED", "O gerenciamento Meta está indisponível nesta instância.");
	}
	next();
});

router.use("/channel-settings", requireSessionMonitoring, (_req, res, next) => {
	res.set("Cache-Control", "no-store");
	next();
});
router.get("/channel-settings/sectors", async (req, res) => {
	res.json(await sectorClients.channelAccess(req.session, "WABA"));
});
router.put("/channel-settings/sectors/:clientId", parseJson, async (req, res) => {
	res.json(await sectorClients.updateChannelAccess(req.session, req.params["clientId"], req.body, "WABA"));
});
router.get("/channel-settings", async (req, res) => {
	res.json(await channels.list(req.session.instance));
});
router.post("/channel-settings", parseJson, async (req, res) => {
	res.status(201).json(await channels.save(req.session.instance, null, req.body));
});
router.put("/channel-settings/:clientId", parseJson, async (req, res) => {
	res.json(await channels.save(req.session.instance, parseClientId(req.params["clientId"]), req.body));
});

router.get("/channels", async (req, res) => {
	res.json({ channels: await metaManagement.listChannels(req.session.instance) });
});

router.get("/costs", async (req, res) => {
	res.set("Cache-Control", "no-store");
	res.json(await metaCosts.getCosts(req.session.instance, parseMetaCostPeriod(req.query["month"])));
});

router.get("/channels/:clientId/costs", async (req, res) => {
	res.set("Cache-Control", "no-store");
	res.json(await metaCosts.getOfficialCosts(
		req.session.instance, parseClientId(req.params["clientId"]), parseMetaCostPeriod(req.query["month"])
	));
});

router.put("/budgets/:operatorId", parseJson, async (req, res) => {
	res.set("Cache-Control", "no-store");
	const { month } = parseMetaCostPeriod(req.query["month"]);
	const { operatorId } = req.params;
	if (typeof operatorId !== "string" || !/^[1-9]\d{0,9}$/.test(operatorId) || Number(operatorId) > 2147483647) {
		throw new MetaGraphError(400, "META_COST_INVALID_OPERATOR", "Selecione um operador válido.");
	}
	res.json(await metaCosts.setBudget(req.session, month, Number(operatorId), parseMetaBudget(req.body)));
});

router.get("/channels/:clientId/number", async (req, res) => {
	res.json({ number: await metaManagement.getNumber(req.session.instance, parseClientId(req.params["clientId"])) });
});

router.get("/channels/:clientId/templates", async (req, res) => {
	res.set("Cache-Control", "no-store");
	res.json(await metaManagement.listTemplates(req.session.instance, parseClientId(req.params["clientId"]), parseMetaTemplateFilters(req.query)));
});

const replyPath = "/channels/:clientId/templates/:templateId/replies";
router.get("/channels/:clientId/flows", async (req, res) => {
	res.set("Cache-Control", "no-store");
	res.json(await metaManagement.flows(req.session.instance, parseClientId(req.params["clientId"])));
});
router.post("/channels/:clientId/flows", parseJson, async (req, res) => {
	res.status(201).json(await metaManagement.createFlow(req.session, parseClientId(req.params["clientId"]), req.body));
});
router.post("/channels/:clientId/template-media", multer({
	storage: multer.memoryStorage(), limits: { fileSize: MAX_TEMPLATE_MEDIA + 1, files: 1, fields: 0, parts: 2 }
}).single("media"), async (req, res) => {
	res.json(await metaManagement.templateMedia(req.session, parseClientId(req.params["clientId"]), parseTemplateMedia(req.file)));
});
router.get(replyPath, async (req, res) => {
	res.set("Cache-Control", "no-store");
	res.json(await metaManagement.templateReplies(req.session, parseClientId(req.params["clientId"]), req.params["templateId"], req.query, false));
});
router.put(replyPath, parseJson, async (req, res) => {
	res.json(await metaManagement.templateReplies(req.session, parseClientId(req.params["clientId"]), req.params["templateId"], req.body, true));
});

for (const operation of ["preview", "apply"] as const) {
	router.post(`/channels/:clientId/templates/:templateId/${operation}`, parseJson, async (req, res) => {
		const input = parseTemplateAction(req.params["templateId"], req.body);
		res.set("Cache-Control", "no-store");
		res.json(await metaManagement.templateAction(req.session, parseClientId(req.params["clientId"]), input,
			operation === "apply", req.get("authorization")));
	});
}

router.post("/channels/:clientId/templates", json({ limit: "192kb" }), async (req, res) => {
	const template = await metaManagement.createTemplate(req.session, parseClientId(req.params["clientId"]), parseMetaTemplateInput(req.body));
	res.status(201).json({ template });
});

router.get("/numbers/:clientId/profile", async (req, res) => {
	res.json({ profile: await metaManagement.getProfile(req.session.instance, parseClientId(req.params["clientId"])) });
});

router.patch("/numbers/:clientId/profile", parseJson, async (req, res) => {
	const profile = await metaManagement.updateProfile(req.session, parseClientId(req.params["clientId"]), parseMetaProfilePatch(req.body));
	res.json({ profile });
});

router.post("/numbers/:clientId/photo", parsePhoto, async (req, res) => {
	const profile = await metaManagement.updatePhoto(req.session, parseClientId(req.params["clientId"]), parseMetaPhoto(req.file));
	res.json({ profile });
});

const handleMetaError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
	if (error instanceof MetaGraphError) {
		res.status(error.status).json({ message: error.message, code: error.code });
		return;
	}
	if (error instanceof UnauthorizedError) {
		res.status(403).json({ message: "Acesso restrito a administradores.", code: "META_ADMIN_REQUIRED" });
		return;
	}
	if (error instanceof multer.MulterError) {
		const tooLarge = error.code === "LIMIT_FILE_SIZE";
		res.status(tooLarge ? 413 : 400).json({ message: tooLarge ? "A mídia excede o tamanho permitido." : "Selecione um único arquivo.", code: "META_INVALID_PHOTO" });
		return;
	}
	if (error instanceof Error && "type" in error) {
		const tooLarge = error.type === "entity.too.large";
		res.status(tooLarge ? 413 : 400).json({ message: tooLarge ? "O conteúdo excede o tamanho permitido." : "O conteúdo da solicitação é inválido.", code: "META_INVALID_REQUEST" });
		return;
	}
	res.status(500).json({ message: "Não foi possível concluir a operação na Meta.", code: "META_MANAGEMENT_FAILED" });
};

router.use(handleMetaError);

export default router;
