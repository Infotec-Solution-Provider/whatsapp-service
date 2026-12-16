import { Request, Router } from "express";
import monitorService from "../services/monitor.service";
import { withMonitorPriorities } from "../services/chat-priority.service";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import protectedRead from "../middlewares/protected-read";
import isAdmin from "../middlewares/is-admin.middleware";
import { readMonitorPeople } from "../services/monitor/monitor-people";
import prismaService from "../services/prisma.service";
import instancesService from "../services/instances.service";

class MonitorController {
	constructor(public readonly router: Router) {
		this.router.get("/api/whatsapp/monitor", isAuthenticated, protectedRead("monitor.legacy", this.getMonitorData));

		this.router.post(
			"/api/whatsapp/monitor/search",
			isAuthenticated,
			isAdmin,
			protectedRead("monitor.search", this.searchMonitorData)
		);
		this.router.post(
			"/api/whatsapp/monitor/people",
			isAuthenticated,
			isAdmin,
			protectedRead("monitor.people", this.getMonitorPeople)
		);
		this.router.get(
			"/api/whatsapp/monitor/channels",
			isAuthenticated,
			isAdmin,
			protectedRead("monitor.channels", this.getMonitorChannels)
		);
		this.router.post(
			"/api/whatsapp/monitor/summary",
			isAuthenticated,
			isAdmin,
			protectedRead("monitor.summary", this.getMonitorSummary)
		);
		this.router.get(
			"/api/whatsapp/monitor/chats/:type/:id/messages",
			isAuthenticated,
			isAdmin,
			protectedRead("monitor.messages", this.getMonitorMessages)
		);
		this.router.get(
			"/api/whatsapp/monitor/chats/wpp/:id/actions",
			isAuthenticated,
			isAdmin,
			protectedRead("monitor.actions", this.getMonitorActions)
		);
	}

	private async getMonitorData(req: Request) {
		const responseData = await monitorService.getMonitorData(req.session);

		return {
			message: "Monitor data retrieved successfully!",
			data: responseData
		};
	}

	private async searchMonitorData(req: Request) {
		const result = await monitorService.searchMonitorData(req.session, {
			page: req.body?.page,
			pageSize: req.body?.pageSize,
			filters: req.body?.filters
		});

		return {
			message: "Monitor data retrieved successfully!",
			data: { ...result, items: await withMonitorPriorities(req.session, result.items) }
		};
	}

	private async getMonitorSummary(req: Request) {
		return { data: await monitorService.getMonitorSummary(req.session, { filters: req.body?.filters }) };
	}
	private async getMonitorPeople(req: Request) {
		return { data: await readMonitorPeople(req.session, req.body, {
			contacts: (sql, params) => prismaService.$queryRawUnsafe(sql, ...params),
			customers: (sql, params) => instancesService.executeQuery(req.session.instance, sql, params)
		}) };
	}
	private async getMonitorChannels(req: Request) {
		return { data: await monitorService.getMonitorChannels(req.session, { page: req.query["page"], search: req.query["search"] }) };
	}

	private async getMonitorActions(req: Request) {
		const { limit, cursor, type } = req.query;
		return { data: await monitorService.getMonitorActions(req.session, { id: req.params["id"], limit, cursor, type }) };
	}

	private async getMonitorMessages(req: Request) {
		return {
			data: await monitorService.getMonitorMessages(req.session, {
				type: req.params["type"],
				id: req.params["id"],
				limit: req.query["limit"],
				beforeId: req.query["beforeId"]
			})
		};
	}
}

export default new MonitorController(Router());
