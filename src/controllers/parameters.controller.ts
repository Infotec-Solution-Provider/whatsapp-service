import { BadRequestError, ConflictError, UnauthorizedError } from "@rgranatodutra/http-errors";
import { TRANSFER_REASON_KEY } from "../parameters/transfer-reason";
import { Request, Response, Router } from "express";
import { Logger } from "@in.pulse-crm/utils";
import { redactText } from "../logs/serialize";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import parametersService from "../services/parameters.service";
import isAdmin from "../middlewares/is-admin.middleware";
import parameterSettingsService from "../services/parameter-settings.service";
import { startChatCardSettings } from "../services/start-chat-card-settings.service";
import parameterSettingsTargetsService from "../services/parameter-settings-targets.service";
import chatReassignDestinations from "../services/chat-reassign-destinations.service";
import { addClosedDate, listForInstances, listNamedClosedDates, removeClosedDate, type NamedClosedDate } from "../services/chat-closure-dates.service";
import { LegacyCalendarNamesUnavailable } from "../services/chat-closure-date-names.schema";
import { isChatClosureCalendarEnabled } from "../utils/chat-closure-calendar";
import { isHolidayCalendarMigrating, readCrmHolidayDates, usesCrmHolidayCalendar } from "../services/crm-holiday-calendar.service";
import positiveResourceId from "../utils/positive-resource-id";

function userSettingsTarget(req: Request, res: Response, allowedQuery: readonly string[] = []) {
	res.setHeader("Cache-Control", "no-store");
	if (req.get("x-crm-instance") !== req.session.instance)
		throw new ConflictError("Sua empresa mudou. Reabra as configurações do usuário.");
	if (Object.keys(req.query).some(key => !allowedQuery.includes(key)))
		throw new BadRequestError("Filtros inválidos para as configurações do usuário.");
	return { scope: "USER" as const, userId: positiveResourceId(req.params["userId"]) };
}

function allowLegacyCalendarWrite(instance: string, res: Response): boolean {
	res.setHeader("Cache-Control", "no-store");
	if (isHolidayCalendarMigrating(instance)) {
		res.status(503).json({ code: "G02_CALENDAR_MIGRATING", message: "O calendário está em migração. Tente novamente em instantes." });
		return false;
	}
	if (usesCrmHolidayCalendar(instance)) {
		res.status(410).json({ code: "G02_CALENDAR_MOVED", message: "Gerencie as datas em Cadastros → Feriados." });
		return false;
	}
	return true;
}

class ParametersController {
	constructor(public readonly router: Router) {
		this.router.get("/api/whatsapp/parameter-settings/start-chat-cards", isAuthenticated, this.cardSettings);
		this.router.patch("/api/whatsapp/parameter-settings/start-chat-cards", isAuthenticated, this.cardSettings);
		this.router.get("/api/whatsapp/parameter-settings/transfer-reason", isAuthenticated, this.getTransferReason);
		this.router.patch("/api/whatsapp/parameter-settings/transfer-reason", isAuthenticated, this.saveTransferReason);
		this.router.get("/api/whatsapp/parameter-settings/targets", isAuthenticated, isAdmin, this.getTargets);
		this.router.get("/api/whatsapp/parameter-settings/handoff-destinations", isAuthenticated, isAdmin, this.getHandoffDestinations);
		this.router.get("/api/whatsapp/parameter-settings", isAuthenticated, isAdmin, this.getSettings);
		this.router.patch("/api/whatsapp/parameter-settings", isAuthenticated, isAdmin, this.saveSettings);
		this.router.get("/api/whatsapp/parameter-settings/users/:userId", isAuthenticated, isAdmin, this.getUserSettings);
		this.router.patch("/api/whatsapp/parameter-settings/users/:userId", isAuthenticated, isAdmin, this.saveUserSettings);
		this.router.get("/api/whatsapp/parameter-settings/users/:userId/handoff-destinations", isAuthenticated, isAdmin, this.getUserHandoffDestinations);
		this.router.get("/api/whatsapp/parameter-settings/closed-dates", isAuthenticated, isAdmin, this.getClosedDates);
		this.router.put("/api/whatsapp/parameter-settings/closed-dates/:date", isAuthenticated, isAdmin, this.addClosedDate);
		this.router.delete("/api/whatsapp/parameter-settings/closed-dates/:date", isAuthenticated, isAdmin, this.removeClosedDate);
		this.router.get("/api/whatsapp/session/parameters", isAuthenticated, this.getParmetersBySession);
	}

	private async cardSettings(req: Request, res: Response) {
		res.setHeader("Cache-Control", "no-store");
		if (req.get("x-crm-instance") !== req.session.instance)
			throw new ConflictError("Sua empresa mudou. Reabra o modal Iniciar Conversa.");
		if (Object.keys(req.query).length) throw new BadRequestError("Filtros inválidos para os modelos de card.");
		const data = req.method === "PATCH"
			? await startChatCardSettings.save(req.session, req.body)
			: await startChatCardSettings.get(req.session);
		res.json({ data });
	}

	private async getTransferReason(req: Request, res: Response) {
		if (req.session.role !== "ADMIN" && req.session.role !== "SUPERVISOR")
			throw new UnauthorizedError("Acesso restrito à supervisão.");
		res.setHeader("Cache-Control", "no-store");
		res.json({ value: await parametersService.getTransferReason(req.session.instance) });
	}

	private async saveTransferReason(req: Request, res: Response) {
		if (req.session.role !== "ADMIN" && req.session.role !== "SUPERVISOR")
			throw new UnauthorizedError("Acesso restrito à supervisão.");
		const { value, previousValue } = req.body ?? {};
		if (typeof value !== "string") throw new BadRequestError("Informe a configuração do motivo.");
		const saved = await parameterSettingsService.save(req.session.instance, {
			changes: [{ key: TRANSFER_REASON_KEY, value, previousValue }]
		});
		res.setHeader("Cache-Control", "no-store");
		res.json({ value: saved.values[TRANSFER_REASON_KEY] });
	}

	private async getSettings(req: Request, res: Response) {
		res.setHeader("Cache-Control", "no-store");
		res.status(200).send({ data: await parameterSettingsService.get(req.session.instance, req.query) });
	}

	private async getTargets(req: Request, res: Response) {
		res.setHeader("Cache-Control", "no-store");
		res.status(200).send({
			data: await parameterSettingsTargetsService.list(
				req.session.instance,
				req.query["search"],
				req.query["scope"]
			)
		});
	}

	private async saveSettings(req: Request, res: Response) {
		res.setHeader("Cache-Control", "no-store");
		res.status(200).send({ data: await parameterSettingsService.save(req.session.instance, req.body) });
	}

	private async getUserSettings(req: Request, res: Response) {
		const target = userSettingsTarget(req, res);
		res.json({ data: await parameterSettingsService.get(req.session.instance, target) });
	}

	private async saveUserSettings(req: Request, res: Response) {
		const target = userSettingsTarget(req, res);
		if (req.session.impersonatorId != null)
			throw new UnauthorizedError("A sessão simulada não pode alterar as configurações do usuário.");
		const body = req.body as { changes?: unknown } | null | undefined;
		if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "changes"))
			throw new BadRequestError("Informe apenas as configurações alteradas do usuário.");
		res.json({ data: await parameterSettingsService.save(req.session.instance, { changes: body.changes, target }) });
	}

	private async getUserHandoffDestinations(req: Request, res: Response) {
		const { userId } = userSettingsTarget(req, res, ["type", "search", "selectedId"]);
		const { type, search, selectedId } = req.query;
		res.json({ data: await chatReassignDestinations.list(req.session.instance, { userId, type, search, selectedId }) });
	}

	private async getHandoffDestinations(req: Request, res: Response) {
		res.setHeader("Cache-Control", "no-store");
		const { userId, type, search, selectedId } = req.query;
		res.status(200).send({ data: await chatReassignDestinations.list(req.session.instance, { userId, type, search, selectedId }) });
	}

	private async getClosedDates(req: Request, res: Response) {
		res.setHeader("Cache-Control", "no-store");
		const { instance } = req.session;
		const enabled = isChatClosureCalendarEnabled();
		if (usesCrmHolidayCalendar(instance)) {
			try {
				res.json({ data: await readCrmHolidayDates(instance), enabled, calendarSource: "crm" });
			} catch {
				res.status(503).json({ code: "G02_CALENDAR_UNAVAILABLE", message: "Não foi possível carregar os feriados do CRM." });
			}
			return;
		}

		let namedDates: NamedClosedDate[] | undefined;
		try {
			namedDates = await listNamedClosedDates(instance);
		} catch (error) {
			if (!(error instanceof LegacyCalendarNamesUnavailable)) throw error;
			const cause = error.cause instanceof Error ? error.cause.message : error.message;
			const detail = redactText(cause).replace(/\s+/g, " ").slice(0, 350);
			Logger.warning(`Calendário de fechamento sem nomes (${instance}): ${detail}`);
		}
		const data = (namedDates ?? await listForInstances([instance])).map(({ date }) => date);
		res.json({ data, enabled, calendarSource: "whatsapp", ...(namedDates ? { namedDates } : {}) });
	}

	private async addClosedDate(req: Request, res: Response) {
		if (!allowLegacyCalendarWrite(req.session.instance, res)) return;
		try {
			await addClosedDate(req.session.instance, req.params["date"], req.body);
			res.sendStatus(204);
		} catch (error) {
			if (!(error instanceof LegacyCalendarNamesUnavailable)) throw error;
			res.status(503).json({ code: "G02_LEGACY_CALENDAR_NAMES_UNAVAILABLE", message: error.message });
		}
	}

	private async removeClosedDate(req: Request, res: Response) {
		if (!allowLegacyCalendarWrite(req.session.instance, res)) return;
		await removeClosedDate(req.session.instance, req.params["date"]);
		res.sendStatus(204);
	}

	private async getParmetersBySession(req: Request, res: Response) {
		const parameters = await parametersService.getSessionParams(req.session);

		res.status(200).send({
			message: "successfuly loaded session parameters",
			parameters
		});
	}
}

export default new ParametersController(Router());
