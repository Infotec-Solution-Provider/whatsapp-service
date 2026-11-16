import "dotenv/config";
import odimReadonlyHistoryController from "./controllers/odim-readonly-history.controller";
import { createOdimBiAccessGuard, odimAccessOnlyEnabled, odimAccessOnlyProfile, OdimAccessOnlyError } from "./utils/odim-access-only";
import { Logger, logRoutes } from "@in.pulse-crm/utils";
import { handleRequestError } from "@rgranatodutra/http-errors";
import cors from "cors";
import { getPublicBiServiceIdentity, publicBiServiceTokenGuard } from "./middlewares/public-bi-auth.middleware";
import express, { NextFunction, Request, Response } from "express";
import "express-async-errors";
import cron from "node-cron";
import autoResponseController from "./controllers/auto-response.controller";
import chatsController from "./controllers/chats.controller";
import sessionChangesController from "./controllers/session-changes.controller";
import retainSessionChanges from "./routines/session-change-retention.routine";
import contactsController from "./controllers/contacts.controller";
import contactCustomerLinkController from "./controllers/contact-customer-link.controller";
import customerProfileTagsController from "./controllers/customer-profile-tags.controller";
import dashboardController from "./controllers/dashboard.controller";
import flowExecutionController from "./controllers/flow-execution.controller";
import gupshupController from "./controllers/gupshup.controller";
import internalchatsController from "./controllers/internal-chats.controller";
import internalWhatsappSendersController from "./controllers/internal-whatsapp-senders.controller";
import messageFlowsController from "./controllers/message-flows.controller";
import messageQueueController from "./controllers/message-queue.controller";
import messagesController from "./controllers/messages.controller";
import monitorController from "./controllers/monitor.controller";
import notificationsController from "./controllers/notifications.controller";
import contactActionRequestsController from "./controllers/contact-action-requests.controller";
import parametersController from "./controllers/parameters.controller";
import parsedMessagesController from "./controllers/parsed-messages.controller";
import publicDirectoryController from "./controllers/public-directory.controller";
import readyMessagesController from "./controllers/ready-messages.controller";
import remoteClientController from "./controllers/remote-client.controller";
import remoteSessionMonitorController from "./controllers/remote-session-monitor.controller";
import resultsController from "./controllers/results.controller";
import schedulesController from "./controllers/schedules.controller";
import sectorsController from "./controllers/sectors.controller";
import wabaController from "./controllers/waba.controller";
import walletsController from "./controllers/wallets.controller";
import whatsappController from "./controllers/whatsapp.controller";
import { registerAllSteps } from "./message-flow/register-steps";
import gupshupWebhookQueueService from "./services/gupshup-webhook-queue.service";
import messageQueueService from "./services/message-queue.service";
import wabaWebhookQueueService from "./services/waba-webhook-queue.service";
import whatsappService from "./services/whatsapp.service";
import remoteSessionMonitorRoutine from "./routines/remote-session-monitor.routine";
import remoteSessionMonitorService from "./services/remote-session-monitor.service";
import internalWhatsappMessageQueueService from "./services/internal-whatsapp-message-queue.service";
import internalChatsService from "./services/internal-chats.service";
import remoteInboundEventInboxService from "./services/remote-inbound-event-inbox.service";
import remoteClientService from "./services/remote-client.service";
import operatorOutboundService from "./services/operator-outbound.service";
import operatorSendService from "./services/operator-send.service";
import { flushDatabaseIncidentLog, recordDatabaseIncident } from "./utils/database-incident-log";
import processLogs from "./logs/service";
import { startOpsAlerts, stopOpsAlerts } from "./services/ops-alerts";
import database from "./services/prisma.service";
import { pauseAdmissionFailure } from "./services/central-operator-admission";
import { OperatorFeatureError } from "./operator-features/rollout";
import { readRuntimeConfig, readRuntimeKey } from "./operator-runtime/config";
import { createOperatorRuntimeRouter } from "./operator-runtime/router";
import { startOperatorRuntimeReconciliation } from "./operator-runtime/reconcile";
import type { RuntimeDb } from "./operator-runtime/core";
import { createAdminRouter } from "./admin/router";
import { adminParserError } from "./admin/parser-error";
import { closeAdminLogReader } from "./admin/processing-log-reader";

// This production adapter is installed with its own reviewed profile/key.
// Missing configuration cannot silently turn central admission into legacy mode.
const operatorRuntimeProfile = readRuntimeConfig();
readRuntimeKey(operatorRuntimeProfile);
const operatorRuntimeDatabase = database as unknown as RuntimeDb;
let stopOperatorRuntimeReconciliation = () => {};

whatsappService.buildClients();
operatorSendService.configureWorker();
internalWhatsappMessageQueueService.setProcessHandler({
	process: (item) => internalChatsService.processQueuedWppGroupMessage(item)
});
remoteInboundEventInboxService.setProcessor({
	process: (item, payload) => remoteClientService.processInboundInboxItem(item, payload)
});
const app = express();
cron.schedule("*/5 * * * *", () => { void retainSessionChanges(); });

const routesToLog: Array<express.Router> = [];
const logRoute = (r: express.Router) => {
	routesToLog.push(r);

	return r;
};

app.use(cors());
// The signed internal route has its own actor/tenant authorization. Keep it
// separate from the public Odim BI profile and retain that guard unchanged.
app.use("/api/internal/admin", express.json({ limit: "1mb" }));
app.use(createAdminRouter());
app.use(adminParserError);
app.use(publicBiServiceTokenGuard);
app.use(createOdimBiAccessGuard(getPublicBiServiceIdentity));
app.get("/health", (_req, res) => res.json({ service: "whatsapp", storage: "central", storageVersion: 1,
	operatorPauseAdmission: { version: 1, authority: "central-v1", storage: "central", sharedCrmTransaction: true, instances: operatorRuntimeProfile.instances },
	...(odimAccessOnlyEnabled ? { odimAccessOnly: true, odimAccessOnlyProfile: odimAccessOnlyProfile.state } : {}) }));

// Respostas da API são dinâmicas e por usuário: sem ETag/304 e sem cache no navegador.
// Evita o Chrome reaproveitar uma cópia em cache que não decodifica (ERR_CONTENT_DECODING_FAILED 304).
app.set("etag", false);
app.use("/api", (_req, res, next) => {
	res.setHeader("Cache-Control", "no-store");
	next();
});

app.use(express.json({ limit: "2gb" }));
app.use(express.urlencoded({ extended: true, limit: "2gb" }));
app.use(createOperatorRuntimeRouter(operatorRuntimeDatabase));

// Serve static files for frontend
app.use(express.static("public"));

app.use(logRoute(whatsappController.router));
app.use(logRoute(odimReadonlyHistoryController.router));
app.use(logRoute(chatsController.router));
app.use(logRoute(sessionChangesController.router));
app.use(logRoute(messagesController.router));
app.use(logRoute(walletsController.router));
app.use(logRoute(resultsController.router));
app.use(logRoute(contactsController.router));
app.use(logRoute(contactCustomerLinkController));
app.use(logRoute(customerProfileTagsController.router));
app.use(logRoute(dashboardController.router));
app.use(logRoute(sectorsController.router));
app.use(logRoute(publicDirectoryController.router));
app.use(logRoute(schedulesController.router));
app.use(logRoute(internalchatsController.router));
app.use(logRoute(internalWhatsappSendersController.router));
app.use(logRoute(readyMessagesController.router));
app.use(logRoute(notificationsController.router));
app.use(logRoute(contactActionRequestsController.router));
app.use(logRoute(monitorController.router));
app.use(logRoute(parametersController.router));
app.use(logRoute(gupshupController.router));
app.use(logRoute(autoResponseController.router));
app.use(logRoute(wabaController.router));
app.use(logRoute(messageFlowsController.router));
app.use(logRoute(flowExecutionController.router));
app.use(logRoute(remoteClientController.router));
app.use(logRoute(remoteSessionMonitorController.router));
app.use(logRoute(parsedMessagesController.router));
app.use(logRoute(messageQueueController.router));

logRoutes("", routesToLog);

// Serve frontend for any unmatched routes (SPA fallback)
app.get("/flows", (_req, res) => {
	res.sendFile("index.html", { root: "public" });
});

app.use((err: Error, req: Request, _res: Response, next: NextFunction) => {
	if (err instanceof OperatorFeatureError) {
		_res.status(err.status).json({ code: err.code, message: err.message, outcome: err.outcome });
		return;
	}
	const admission = pauseAdmissionFailure(err);
	if (admission) {
		_res.status(admission.status).json({ code: admission.code, message: admission.message, outcome: admission.outcome });
		return;
	}
	if (err instanceof OdimAccessOnlyError) {
		_res.status(err.statusCode).json({ message: err.message, code: err.code });
		return;
	}
	recordDatabaseIncident(err, { source: "http", operation: `${req.method} ${req.path}` });
	console.error(err);
	next(err);
});

// @ts-ignore
app.use(handleRequestError);

const serverPort = Number(process.env["LISTEN_PORT"]) || 8005;

process.on("unhandledRejection", (reason) => {
	recordDatabaseIncident(reason, { source: "unhandled-rejection" });
});
process.on("uncaughtExceptionMonitor", (error, origin) => {
	recordDatabaseIncident(error, { source: "uncaught-exception", operation: origin });
});

const server = app.listen(serverPort, () => {
	stopOperatorRuntimeReconciliation = startOperatorRuntimeReconciliation(operatorRuntimeDatabase);
	registerAllSteps();
	gupshupWebhookQueueService.startProcessor();
	wabaWebhookQueueService.startProcessor();
	messageQueueService.startWorker();
	internalWhatsappMessageQueueService.startWorker();
	operatorOutboundService.startWorker();
	remoteInboundEventInboxService.startWorker();
	remoteSessionMonitorRoutine.start();
	processLogs.start();
	startOpsAlerts();
	Logger.info("Server listening on port " + serverPort);

	// Wwebjs session health check
	const healthCheckEnabled = process.env["WWEBJS_HEALTH_CHECK_ENABLED"] === "true";
	const healthCheckCron = process.env["WWEBJS_HEALTH_CHECK_CRON"] || "*/30 * * * *";

	if (healthCheckEnabled) {
		cron.schedule(healthCheckCron, () => {
			remoteSessionMonitorService.runScheduledFunctionalChecks().catch((err) => {
				Logger.error(`[WwebjsHealthCheck] Unhandled error in health check: ${err?.message}`);
			});
		});
		Logger.info(`[WwebjsHealthCheck] Scheduled with cron="${healthCheckCron}"`);
	}
});

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
	if (shuttingDown) return;
	shuttingDown = true;
	Logger.info(`[Shutdown] ${signal} received; draining durable workers`);
	stopOperatorRuntimeReconciliation();

	remoteInboundEventInboxService.stopWorker();
	internalWhatsappMessageQueueService.stopWorker();
	operatorOutboundService.stopWorker();
	messageQueueService.stopWorker();
	gupshupWebhookQueueService.stopProcessor();
	wabaWebhookQueueService.stopProcessor();
	stopOpsAlerts();

	const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
	const graceful = Promise.all([
		serverClosed,
		remoteInboundEventInboxService.stopAndDrain(30_000),
		messageQueueService.stopAndDrain(30_000)
	]);
	const timeout = new Promise<void>((resolve) => setTimeout(resolve, 30_000));
	await Promise.race([graceful, timeout]);
	// Workers may emit their final log while draining; close logging afterwards.
	await Promise.race([
		Promise.all([
			processLogs.stop().catch(() => console.error("[ProcessLogs] Shutdown incomplete")),
			closeAdminLogReader().catch(() => console.error("[AdminLogs] Reader shutdown incomplete")),
		]),
		new Promise<void>((resolve) => setTimeout(resolve, 5000)),
	]);
	// Do not discard a just-recorded P2024 while PM2 is restarting this process.
	await Promise.race([
		flushDatabaseIncidentLog(),
		new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
	]);
	process.exit(0);
};

process.once("SIGINT", () => {
	void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
	void shutdown("SIGTERM");
});
