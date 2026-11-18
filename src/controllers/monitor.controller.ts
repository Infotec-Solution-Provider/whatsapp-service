import { Request, Router } from "express";
import monitorService from "../services/monitor.service";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import protectedRead from "../middlewares/protected-read";
import isAdmin from "../middlewares/is-admin.middleware";
import { getLegacyInternalMonitorHistory, getOdimModernMonitorChannels, getOdimModernMonitorSummary, getOdimModernMonitorHistory } from "../services/odim-modern-monitor.service";
import parametersService from "../services/parameters.service";
import { UnauthorizedError } from "@rgranatodutra/http-errors";
import { searchOdimModernMonitor } from "../services/odim-modern-monitor/monitor-search";
import { hasModernMonitorScope, isModernMonitorEnabled, supportsModernMonitor } from "../services/odim-modern-monitor/monitor-access";

class MonitorController {
	constructor(public readonly router: Router) {
		this.router.get("/api/whatsapp/monitor/channels", isAuthenticated, isAdmin, protectedRead("monitor.channels", this.getMonitorChannels));
		this.router.post("/api/whatsapp/monitor/summary", isAuthenticated, isAdmin, protectedRead("monitor.summary", this.getMonitorSummary));
		this.router.get("/api/whatsapp/monitor/chats/:type/:id/messages", isAuthenticated, isAdmin, protectedRead("monitor.messages", this.getMonitorMessages));
		this.router.get(
			"/api/whatsapp/monitor/internal-chats/:id/messages",
			isAuthenticated,
			isAdmin,
			protectedRead("monitor.legacy.internal.messages", this.getInternalMonitorMessages)
		);
		this.router.get(
			"/api/whatsapp/monitor",
			isAuthenticated,
			protectedRead("monitor.legacy", this.getMonitorData)
		);

		this.router.post(
			"/api/whatsapp/monitor/search",
			isAuthenticated,
			protectedRead("monitor.search", this.searchMonitorData)
		);
	}

	private async getMonitorChannels(req: Request) {
		return { data: await getOdimModernMonitorChannels(req.session, { page: req.query["page"], search: req.query["search"] }) };
	}
	private async getMonitorSummary(req: Request) {
		return { data: await getOdimModernMonitorSummary(req.session, { filters: req.body?.filters }) };
	}
	private async getMonitorMessages(req: Request) {
		return { data: await getOdimModernMonitorHistory(req.session, { type: req.params["type"], id: req.params["id"], limit: req.query["limit"], beforeId: req.query["beforeId"] }) };
	}

	private async getInternalMonitorMessages(req: Request) {
		return {
			data: await getLegacyInternalMonitorHistory(req.session, {
				id: req.params["id"],
				limit: req.query["limit"],
				beforeId: req.query["beforeId"]
			})
		};
	}

	private async getMonitorData(req: Request) {
		const responseData = await monitorService.getMonitorData(req.session);

		return {
			message: "Monitor data retrieved successfully!",
			data: responseData
		};
	}

	private async searchMonitorData(req: Request) {
		let modernMonitor = false;
		if (supportsModernMonitor(req.session.instance)) {
			const flags = await parametersService.getSessionParams(req.session);
			modernMonitor = isModernMonitorEnabled(req.session.instance, flags);
			if (modernMonitor && !hasModernMonitorScope(req.session)) throw new UnauthorizedError("Acesso restrito a administradores.");
		}
		const input = { page: req.body?.page, pageSize: req.body?.pageSize, filters: req.body?.filters };
		const result = modernMonitor
			? await searchOdimModernMonitor(req.session, input)
			: await monitorService.searchMonitorData(req.session, input);

		return {
			message: "Monitor data retrieved successfully!",
			data: result
		};
	}
}

export default new MonitorController(Router());
