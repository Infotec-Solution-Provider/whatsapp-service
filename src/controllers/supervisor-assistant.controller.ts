import express, { type Request, type RequestHandler, type Response, type ErrorRequestHandler } from "express";
import { BadRequestError, ConflictError, NotFoundError, UnauthenticatedError, UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import {
	assistantHash, assistantOperationId, assistantRevision, fields, parseAssistantAction
} from "../services/supervisor-assistant-contract";
import type { assistantReceipts, AssistantReceipt } from "../services/supervisor-assistant-receipts";
import type { prepareAssistantAction } from "../services/supervisor-assistant-actions";
import { pauseAdmissionFailure } from "../services/operator-pause-admission";

function operator(req: Request) {
	if (!Number.isSafeInteger(req.session.userId) || req.session.userId <= 0 ||
		!["ADMIN", "SUPERVISOR"].includes(req.session.role) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(req.session.instance)) {
		throw new UnauthorizedError("Este perfil não pode usar as ações do assistente.");
	}
	const token = req.headers.authorization;
	if (typeof token !== "string" || !/^Bearer \S+$/i.test(token)) throw new UnauthenticatedError("Sessão indisponível.");
	return token.slice(7);
}

async function allowWrites(req: Request, getParameters: Operations["getParameters"], getOperator: Operations["getOperator"]) {
	const token = operator(req);
	let current;
	try {
		current = await getOperator(req.session.userId, token);
	} catch (error) {
		const status = (error as { cause?: { response?: { status?: number } } })?.cause?.response?.status;
		if (status === 401 || status === 403 || status === 404) {
			throw new UnauthorizedError("Seu acesso ao assistente mudou. Entre novamente no in.pulse.");
		}
		throw error;
	}
	if (!current || Number(current.CODIGO) !== req.session.userId || current.ATIVO !== "SIM" ||
		String(current.NIVEL).trim().toUpperCase() !== req.session.role || Number(current.SETOR) !== req.session.sectorId) {
		throw new UnauthorizedError("Seu acesso ao assistente mudou. Entre novamente no in.pulse.");
	}
	const parameters = await getParameters(req.session);
	const required = ["feature_ai_enabled", "feature_ai_supervisor_enabled", "feature_ai_supervisor_actions_enabled"];
	if (req.params["type"] === "SEND_WHATSAPP_TEXT") required.push("feature_ai_supervisor_outbound_enabled");
	if (required.some(key => parameters[key] !== "true")) {
		throw new UnauthorizedError("As ações do assistente estão desativadas para esta sessão.");
	}
	return token;
}

function reply(res: Response, data: AssistantReceipt) {
	res.status(data.status === "EXECUTING" ? 202 : 200).json({ data });
}

interface Operations {
	getParameters: (session: SessionData) => Promise<Record<string, string>>;
	getOperator: (userId: number, token: string) => Promise<{ CODIGO: unknown; ATIVO: unknown; NIVEL: unknown; SETOR: unknown } | undefined>;
	prepare: typeof prepareAssistantAction;
	receipts: typeof assistantReceipts;
	refreshReceipt?: (session: SessionData, operationId: string, receipt: AssistantReceipt, stored: string | null) => Promise<AssistantReceipt>;
}

export function createSupervisorAssistantRouter(authenticate: RequestHandler, dependencies: Operations) {
	const router = express.Router();
	const { getParameters, getOperator, prepare, receipts } = dependencies;
	router.use((_req, res, next) => {
		res.setHeader("Cache-Control", "private, no-store");
		next();
	});
	router.use(authenticate, express.json({ limit: "32kb" }));

	router.post("/actions/:type/preview", async (req, res) => {
		const token = await allowWrites(req, getParameters, getOperator);
		const body = fields(req.body, ["input"]);
		const action = parseAssistantAction(req.params["type"], body["input"]);
		const { preview, scope } = await prepare(req.session, token, action);
		const revision = assistantRevision(req.session, action, { preview, scope });
		res.json({ data: { revision, preview, input: action.input } });
	});

	router.post("/actions/:type/execute", async (req, res) => {
		const token = await allowWrites(req, getParameters, getOperator);
		const body = fields(req.body, ["input", "revision", "operationId"]);
		const action = parseAssistantAction(req.params["type"], body["input"]);
		const inputRevision = body["revision"];
		if (typeof inputRevision !== "string" || inputRevision.length > 200) throw new BadRequestError("Informe a revisão da prévia.");
		const operationId = assistantOperationId(body["operationId"]);
		const requestHash = assistantHash([action, inputRevision]);
		const replyIfClaimed = async () => {
			const prior = await receipts.find(req.session, operationId);
			if (!prior) return false;
			if (prior.request_hash !== requestHash) throw new ConflictError("O identificador está vinculado a outra ação.");
			reply(res, receipts.present(prior));
			return true;
		};
		if (await replyIfClaimed()) return;

		let prepared;
		try {
			prepared = await prepare(req.session, token, action);
			assistantRevision(req.session, action, { preview: prepared.preview, scope: prepared.scope }, inputRevision);
		} catch (error) {
			if (await replyIfClaimed()) return;
			throw error;
		}
		const claim = await receipts.claim(req.session, operationId, requestHash,
			assistantHash(inputRevision), assistantHash(action), prepared.receiptSeed);
		if (claim.receipt) {
			reply(res, claim.receipt);
			return;
		}

		let receipt: AssistantReceipt;
		try {
			receipt = { status: "EXECUTED", result: await prepared.run(operationId) };
		} catch {
			// Domain operations can commit before notifications or other effects fail.
			receipt = { status: "UNKNOWN" };
		}
		try {
			await receipts.complete(req.session, operationId, claim.claimId!, receipt);
		} catch {
			// The durable claim still prevents another attempt if completion could not be recorded.
			receipt = { status: "UNKNOWN" };
		}
		reply(res, receipt);
	});

	router.get("/receipts/:operationId", async (req, res) => {
		operator(req);
		const operationId = assistantOperationId(req.params["operationId"]);
		const row = await receipts.find(req.session, operationId);
		if (!row) throw new NotFoundError("Operação não encontrada.");
		const receipt = receipts.present(row);
		reply(res, dependencies.refreshReceipt ? await dependencies.refreshReceipt(req.session, operationId, receipt, row.result_json) : receipt);
	});

	const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
		const admission = pauseAdmissionFailure(error);
		if (admission) {
			res.status(admission.status).json({ message: admission.message });
		} else if (error instanceof BadRequestError || (error as { status?: number })?.status === 400) {
			res.status(422).json({ message: error instanceof BadRequestError ? error.message : "Dados da ação inválidos." });
		} else if (error instanceof ConflictError) {
			res.status(409).json({ message: error.message });
		} else if (error instanceof NotFoundError) {
			res.status(404).json({ message: error.message });
		} else if (error instanceof UnauthorizedError || error instanceof UnauthenticatedError) {
			res.status(error instanceof UnauthorizedError ? 403 : 401).json({ message: error.message });
		} else {
			res.status(503).json({ message: "Não foi possível confirmar a disponibilidade da operação." });
		}
	};
	router.use(handleError);
	return router;
}
