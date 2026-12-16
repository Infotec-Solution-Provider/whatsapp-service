import { Router } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import { activeUsersReport } from "../services/active-users-report.service";
import { closedDateKey } from "../utils/chat-closure-calendar";
import { currentDatabaseTenant } from "../utils/database-tenant-context";

const DAY_MS = 24 * 60 * 60 * 1_000;

function parseReportDate(value: unknown): number | null {
	if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return null;
	const timestamp = Date.parse(`${value}T00:00:00Z`);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
		? timestamp : null;
}

function startOfBrasiliaDay(day: number): number {
	const date = new Date(day);
	const dayKey = date.getUTCFullYear() * 10_000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
	let before = day - DAY_MS / 2;
	let after = day + DAY_MS / 2;
	while (after - before > 1) {
		const middle = Math.floor((before + after) / 2);
		if (Number(closedDateKey(middle).replaceAll("-", "")) < dayKey) before = middle;
		else after = middle;
	}
	return after;
}

export function createActiveUsersReportRouter() {
	const router = Router();
	router.get("/api/whatsapp/reports/active-users", isAuthenticated, async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		const { instance, role } = req.session;
		if (!instance || role.toUpperCase() !== "ADMIN") {
			res.status(403).json({ message: "Acesso restrito aos administradores da empresa." });
			return;
		}
		const databaseTenant = currentDatabaseTenant();
		if (databaseTenant && databaseTenant !== instance) {
			res.status(409).json({ code: "CRM_INSTANCE_CHANGED", message: "A sessão pertence a outra empresa. Atualize a tela." });
			return;
		}
		const context = req.get("X-CRM-Instance");
		if (context !== undefined && context.trim().toLowerCase() !== instance.toLowerCase()) {
			res.status(409).json({ code: "CRM_INSTANCE_CHANGED", message: "A sessão pertence a outra empresa. Atualize a tela." });
			return;
		}
		const { startDate, endDate } = req.query;
		if (startDate === undefined && endDate === undefined) {
			res.json({ data: await activeUsersReport(instance) });
			return;
		}
		const start = parseReportDate(startDate);
		const end = parseReportDate(endDate);
		if (start === null || end === null || start > end || end === Date.UTC(9999, 11, 31)) {
			res.status(400).json({ message: "Informe datas válidas. A data inicial deve ser anterior ou igual à final." });
			return;
		}
		const from = new Date(startOfBrasiliaDay(start));
		const to = new Date(startOfBrasiliaDay(end + DAY_MS) - 1);
		res.json({ data: await activeUsersReport(instance, to, from) });
	});
	return router;
}
