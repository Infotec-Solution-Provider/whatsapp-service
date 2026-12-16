import { pipeline } from "node:stream/promises";
import { Router, json, raw, type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import isAdmin from "../middlewares/is-admin.middleware";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import requireSessionMonitoring from "../middlewares/require-session-monitoring.middleware";
import chatsService from "../services/chats.service";
import contactImport from "../services/contact-import/contact-import.service";
import parametersService from "../services/parameters.service";
import {
	callRecordingConfigured, callRecordingId, detectedRecordingMime, listCallRecordings, lookupOwnedCall,
	openCallRecording, parseRecordingCursor, recordingMime, storeCallRecording, WHATSAPP_RECORDING_MAX_BYTES
} from "../services/whatsapp-call-recordings";
import { listIncomingChatCalls, manageChannel, managementScope, operateChatCall, WhatsAppControlError, type CallAction } from "../services/whatsapp-control.service";
import { messagesScopeFromSession, parsePositiveInt } from "../utils/chat-scope";

const router = Router();
const topology = Router({ mergeParams: true });
const calls = Router({ mergeParams: true });
const badRequest = () => new WhatsAppControlError(400, "Parâmetros inválidos.");
const id = (req: Request, field: string) => {
	const value = parsePositiveInt(req.params[field]);
	if (!value) throw badRequest();
	return value;
};
const segment = (req: Request, field: string) => {
	const value = req.params[field];
	if (typeof value !== "string" || !value || value.length > 160 || /[\/\\\x00-\x1f]/.test(value) || value === "." || value === "..") throw badRequest();
	return value;
};

topology.use(isAuthenticated, isAdmin, requireSessionMonitoring, json({ limit: "4kb" }));
topology.get("/", async (req, res) => {
	res.json(await manageChannel(req.session, id(req, "clientId"), "get", ""));
});
topology.get("/contact-import", async (req, res) => {
	res.json(await contactImport.status(managementScope(req.session), id(req, "clientId")));
});
topology.post("/contact-import", async (req, res) => {
	if (req.body && (Array.isArray(req.body) || typeof req.body !== "object" || Object.keys(req.body).length)) throw badRequest();
	res.status(202).json({ run: await contactImport.enqueue(managementScope(req.session), id(req, "clientId")) });
});
for (const [method, operation, status] of [
	["put", "group", 200], ["put", "delivery", 200], ["post", "primary", 201], ["post", "shadows", 201], ["post", "promote", 200]
] as const) {
	topology[method](`/${operation}`, async (req, res) => {
		const { expectedPhone, library, sessionId, expectedPrimarySessionId, enabled, title } = req.body ?? {};
		let body: object;
		switch (operation) {
			case "group": body = { expectedPhone }; break;
			case "delivery":
				if (typeof enabled !== "boolean" || typeof expectedPrimarySessionId !== "string" || !expectedPrimarySessionId) throw badRequest();
				body = { enabled, expectedPrimarySessionId }; break;
			case "primary": body = { expectedPhone, library }; break;
			case "shadows": body = { library, title }; break;
			case "promote": body = { sessionId, expectedPrimarySessionId }; break;
		}
		res.status(status).json(await manageChannel(req.session, id(req, "clientId"), method, "/" + operation, body));
	});
}
for (const operation of ["qr", "reset-qr", "restart", "disable", "enable", "remove"] as const) {
	const method = operation === "qr" ? "get" : "post";
	topology[method](`/sessions/:sessionId/${operation}`, async (req, res) => {
		const needsConfirmation = operation === "reset-qr" || operation === "remove";
		if (needsConfirmation && req.body?.confirm !== true) throw badRequest();
		const suffix = `/sessions/${encodeURIComponent(segment(req, "sessionId"))}/${operation}`;
		const body = needsConfirmation ? { confirm: true } : undefined;
		res.json(await manageChannel(req.session, id(req, "clientId"), method, suffix, body));
	});
}
router.use("/api/whatsapp/session-monitor/clients/:clientId/topology", topology);

calls.use(isAuthenticated, json({ limit: "128kb" }));
const callTab = (req: Request) => {
	const tab = req.get("x-whatsapp-call-tab") ?? "";
	if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(tab)) throw badRequest();
	return tab;
};
const authorizedRecordingChat = async (req: Request) => {
	const chatId = id(req, "chatId");
	const { session } = req;
	const chat = await chatsService.getChatById(chatId, { ...messagesScopeFromSession(session), actor: session },
		{ withMessages: false, withCustomer: false });
	if (!chat?.contact || chat.contact.instance !== session.instance || (chat.contact.isOnlyAdmin && session.role !== "ADMIN")) {
		throw new WhatsAppControlError(404, "Atendimento indisponível.");
	}
	return { instance: session.instance, chatId };
};
const canPlayRecording = (req: Request) =>
	req.session.role === "ADMIN" || parametersService.canPlayConversationRecordings(req.session.instance, req.session.userId);

calls.get("/history", async (req, res) => {
	res.setHeader("Cache-Control", "private, no-store");
	if (!callRecordingConfigured()) {
		res.json({ calls: [], canPlay: false, nextCursor: null });
		return;
	}
	const before = parseRecordingCursor(req.query["before"]);
	if (before === null) throw badRequest();
	const scope = await authorizedRecordingChat(req);
	const [page, canPlay] = await Promise.all([listCallRecordings(scope, before), canPlayRecording(req)]);
	res.json({ ...page, canPlay });
});

calls.get("/:callId/recording", async (req, res) => {
	res.setHeader("Cache-Control", "private, no-store");
	if (!callRecordingConfigured()) { res.sendStatus(404); return; }
	const callId = req.params["callId"];
	if (!callRecordingId(callId)) throw badRequest();
	const scope = await authorizedRecordingChat(req);
	if (!(await canPlayRecording(req))) { res.sendStatus(403); return; }
	const recording = await openCallRecording(scope, callId);
	if (!recording) { res.sendStatus(404); return; }
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Content-Length", recording.size);
	res.type(recording.type);
	try {
		await pipeline(recording.stream, res);
	} catch (error) {
		if (!res.destroyed) throw error;
	}
});

calls.post("/:callId/recording",
	async (req: Request, res: Response, next: NextFunction) => {
		if (!callRecordingConfigured()) { res.sendStatus(404); return; }
		const callId = req.params["callId"];
		if (!callRecordingId(callId)) throw badRequest();
		if (!recordingMime(req.get("content-type"))) { res.sendStatus(415); return; }
		const chatId = id(req, "chatId");
		const call = await lookupOwnedCall(req.session, chatId, callTab(req), callId);
		if (!call) { res.sendStatus(404); return; }
		if (!call.connectedAt) { res.sendStatus(409); return; }
		if (call.hasRecording) { res.json({ id: call.id }); return; }
		res.locals["recordedCall"] = call;
		next();
	},
	raw({ type: () => true, inflate: false, limit: WHATSAPP_RECORDING_MAX_BYTES }),
	async (req: Request, res: Response) => {
		if (!Buffer.isBuffer(req.body) || detectedRecordingMime(req.body) !== recordingMime(req.get("content-type"))) {
			res.sendStatus(415);
			return;
		}
		const call = res.locals["recordedCall"] as NonNullable<Awaited<ReturnType<typeof lookupOwnedCall>>>;
		await storeCallRecording({ instance: req.session.instance, chatId: id(req, "chatId") }, call, req.body);
		res.json({ id: call.id });
	},
	((error, _req, res, next) => {
		if (error?.type === "entity.too.large") { res.sendStatus(413); return; }
		if (error?.type === "encoding.unsupported") { res.sendStatus(415); return; }
		next(error);
	}) as ErrorRequestHandler
);

const handle = (action: CallAction) => async (req: Request, res: Response) => {
	const tab = callTab(req);
	const cursor = req.query["after"] ?? "0";
	if (typeof cursor !== "string" || !/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) throw badRequest();
	let body: { video: boolean } | { event: string } | undefined;
	if (action === "start") {
		if (typeof req.body?.video !== "boolean") throw badRequest();
		body = { video: req.body.video };
	} else if (action === "media") {
		if (typeof req.body?.event !== "string" || !req.body.event) throw badRequest();
		body = { event: req.body.event };
	}
	const callId = req.params["callId"] ? segment(req, "callId") : "";
	const incomingId = req.query["incomingCallId"];
	const incomingChannel = req.query["incomingClientId"];
	let incoming;
	if (incomingId !== undefined || incomingChannel !== undefined) {
		const clientId = parsePositiveInt(incomingChannel);
		if (!clientId || !callRecordingId(incomingId) || action === "start" ||
			(action !== "snapshot" && callId !== incomingId)) throw badRequest();
		incoming = { clientId, id: incomingId };
	}
	const result = await operateChatCall(req.session, id(req, "chatId"), tab, action, callId, Number(cursor), body, incoming);
	if (action === "media") res.sendStatus(204);
	else res.json(result);
};
calls.get("/", handle("snapshot"));
calls.post("/start", handle("start"));
for (const action of ["accept", "reject", "end", "media"] as const) calls.post(`/:callId/${action}`, handle(action));
router.use("/api/whatsapp/chats/:chatId/calls", calls);
router.get("/api/whatsapp/calls/incoming", isAuthenticated, async (req, res) => {
	res.setHeader("Cache-Control", "private, no-store");
	res.json({ offers: await listIncomingChatCalls(req.session) });
});

const controlError: ErrorRequestHandler = (error, _req, res, next) => {
	if (error instanceof WhatsAppControlError) res.status(error.status).json({ message: error.message });
	else next(error);
};
router.use(controlError);
export default router;
