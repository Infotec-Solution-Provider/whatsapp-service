import { createHash } from "node:crypto";
import axios from "axios";
import { Router, type Request, type Response, type NextFunction } from "express";
import isAdmin from "../middlewares/is-admin.middleware";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import protectedRead from "../middlewares/protected-read";
import { parseUsersMonitorScope, type UsersMonitorScope } from "../services/monitor/monitor-users-contract";
import { getMonitorUsersActivity, getMonitorUsersOverview } from "../services/monitor-users.service";
import monitorService from "../services/monitor.service";

const BASE = "/api/whatsapp/monitor/users";
const usersUrl = process.env["AUTH_API_URL"] || "http://localhost:8001";
const authorizations = new WeakMap<Request, { scope: UsersMonitorScope; key: string }>();

async function resolveScope(req: Request, res: Response, next: NextFunction) {
	res.set("Cache-Control", "no-store");
	const instanceHint = req.get("x-crm-instance");
	if (instanceHint !== undefined && instanceHint !== req.session.instance) {
		res.status(409).json({ message: "A empresa da sessão mudou." });
		return;
	}
	try {
		const result = await axios.get<{ data: unknown }>(`${usersUrl.replace(/\/$/, "")}/api/monitor/users/scope`, {
			headers: { authorization: req.headers.authorization },
			timeout: 3500,
			maxRedirects: 0
		});
		const scope = parseUsersMonitorScope(result.data?.data, req.session);
		if (!scope) {
			res.status(503).json({ message: "Escopo da monitoria indisponível." });
			return;
		}
		const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
		authorizations.set(req, { scope, key });
	} catch (error) {
		const status = axios.isAxiosError(error) ? error.response?.status : undefined;
		if (status === 401 || status === 403) {
			res.status(status).json({ message: "Acesso à monitoria de usuários indisponível para esta sessão." });
		} else {
			res.status(503).json({ message: "Escopo da monitoria indisponível." });
		}
		return;
	}
	next();
}

const authorizationKey = (req: Request) => authorizations.get(req)!.key;
const activeScope = (req: Request) => authorizations.get(req)!.scope;
const router = Router();
router.get(`${BASE}/overview`, isAuthenticated, isAdmin, resolveScope,
	protectedRead("monitor.users.overview", async req => ({
		data: await getMonitorUsersOverview(req.session, activeScope(req), req.query)
	}), undefined, authorizationKey));
router.get([`${BASE}/activity`, `${BASE}/:userId/activity`], isAuthenticated, isAdmin, resolveScope,
	protectedRead("monitor.users.activity", async req => ({
		data: await getMonitorUsersActivity(activeScope(req), { ...req.query, userId: req.params["userId"] ?? req.query["userId"] })
	}), undefined, authorizationKey));

router.get(`${BASE}/chats/:chatId/messages`, isAuthenticated, isAdmin, resolveScope,
	protectedRead("monitor.users.messages", async req => ({
		data: await monitorService.getMonitorMessages(req.session, {
			type: "wpp", id: req.params["chatId"], limit: req.query["limit"], beforeId: req.query["beforeId"] ?? req.query["cursor"]
		}, activeScope(req))
	}), undefined, authorizationKey));

export default router;
