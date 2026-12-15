import type { WppMessage } from "@prisma/client";
import type { SendMessageOptions } from "../types/whatsapp-instance.types";
import type { RemoteMessageJobResponse } from "../types/remote-client.types";
import type { ForwardedDownloadLink } from "../whatsapp-client/whatsapp-client";
import type CreateMessageDto from "../dtos/create-message.dto";
import { WabaDeliveryError } from "./waba-send";
import { sendFailureCategory, SendFailureCategory } from "./send-failure-category";

export interface OperatorDeliveryClient {
	instance: string;
	sendMessage(options: SendMessageOptions, isGroup?: boolean): Promise<CreateMessageDto>;
	submitMessageJob?(options: SendMessageOptions, isGroup: boolean, key: string): Promise<RemoteMessageJobResponse>;
	getMessageJob?(jobId: string): Promise<RemoteMessageJobResponse>;
}

export interface OperatorDeliveryInput {
	id: string;
	instance: string;
	deliveryMode: "REMOTE" | "DIRECT";
	remoteJobId: string | null;
}

export interface OperatorDeliveryOutcome {
	status: "PENDING" | "SENT" | "FAILED" | "UNKNOWN";
	remoteJobId?: string;
	result?: Partial<WppMessage>;
	error?: string;
	failureCategory?: SendFailureCategory;
}

const SAFE_REMOTE_REQUEST_CODES = new Set([
	"ECONNABORTED", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND",
	"ERR_NETWORK", "ERR_BAD_REQUEST", "ERR_BAD_RESPONSE", "ERR_CANCELED",
]);

function remoteRequestFailure(error: unknown): { status?: number; detail: string } {
	const failure = error as { code?: unknown; response?: { status?: unknown } } | null;
	const rawStatus = failure?.response?.status;
	const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
		? rawStatus : undefined;
	// Provider messages, bodies and URLs may contain message content or credentials.
	const code = typeof failure?.code === "string" && SAFE_REMOTE_REQUEST_CODES.has(failure.code) ? failure.code : undefined;
	const details = [status ? `HTTP ${status}` : null, code].filter(Boolean);
	return { ...(status ? { status } : {}), detail: details.length ? ` (${details.join("; ")})` : "" };
}

/** Only provider identifiers may replace fields from the persisted operator message. */
export function operatorProviderResult(result: CreateMessageDto): Partial<WppMessage> {
	const ids: Partial<WppMessage> = {};
	for (const key of ["wwebjsId", "wwebjsIdStanza", "wabaId", "gupshupId"] as const) {
		if (typeof result[key] === "string" && result[key]!.length) ids[key] = result[key];
	}
	if (!Object.keys(ids).length) throw new Error("Provedor não retornou um identificador de mensagem.");
	return ids;
}

/** A confirmed WABA link replaces the pending attachment in both queued and direct sends. */
export function wabaDownloadLinkFields(
	options: SendMessageOptions,
	result: Partial<Pick<CreateMessageDto, "wabaId" | "type" | "body">>,
): ForwardedDownloadLink | undefined {
	if (typeof result.wabaId !== "string" || !result.wabaId.trim() || result.type !== "text" ||
		!options || typeof options !== "object" || !("fileId" in options) || !options.fileId ||
		typeof options.publicFileUrl !== "string" || !options.publicFileUrl.trim()) return;
	const body = [options.text, options.publicFileUrl].filter(Boolean).join("\n\n");
	if (result.body !== body) return;
	return { wabaId: result.wabaId, type: "text" as const, body, fileId: null, fileName: null, fileType: null, fileSize: null };
}

export async function deliverOperatorMessage(
	item: OperatorDeliveryInput,
	options: SendMessageOptions,
	client: OperatorDeliveryClient | undefined,
): Promise<OperatorDeliveryOutcome> {
	if (!client || client.instance !== item.instance) {
		return { status: item.deliveryMode === "DIRECT" ? "FAILED" : "PENDING", error: "Canal indisponível antes do envio.", failureCategory: "CHANNEL" };
	}
	if (item.deliveryMode === "DIRECT") {
		try {
			const result = await client.sendMessage({ ...options, preventAutomaticRetry: true }, false);
			const receipt = operatorProviderResult(result);
			return { status: "SENT", result: { ...receipt, ...wabaDownloadLinkFields(options, result) } };
		} catch (error) {
			if (error instanceof WabaDeliveryError) {
				return { status: error.deliveryStatus, error: error.message, failureCategory: sendFailureCategory(error) };
			}
			return { status: "UNKNOWN", error: "Não foi possível confirmar o resultado do envio. Não reenviar automaticamente." };
		}
	}
	if (!client.submitMessageJob || !client.getMessageJob) {
		return { status: "UNKNOWN", error: "Contrato de envio durável indisponível neste canal." };
	}
	try {
		const job = item.remoteJobId
			? await client.getMessageJob(item.remoteJobId)
			: await client.submitMessageJob(options, false, `operator-outbound:v1:${item.id}`);
		if (!job || typeof job !== "object" || Array.isArray(job) ||
			job.contractVersion !== 1 || typeof job.jobId !== "string" || !job.jobId ||
			job.idempotencyKey !== `operator-outbound:v1:${item.id}` ||
			(item.remoteJobId && item.remoteJobId !== job.jobId)) {
			return { status: "UNKNOWN", error: "Resposta de reconciliação inválida." };
		}
		const remoteJobId = job.jobId;
		if (job.status === "SENT") {
			if (!job.result) return { status: "UNKNOWN", remoteJobId, error: "Envio aceito sem identificador retornado." };
			try {
				return { status: "SENT", remoteJobId, result: operatorProviderResult(job.result) };
			} catch {
				return { status: "UNKNOWN", remoteJobId, error: "Envio aceito sem identificador válido retornado." };
			}
		}
		if (job.status === "FAILED") return { status: "FAILED", remoteJobId, error: "O provedor confirmou falha no envio.", failureCategory: sendFailureCategory(job.error) };
		if (job.status === "UNKNOWN") {
			const now = Date.now();
			const deadline = typeof job.confirmationDeadlineAt === "string" ? Date.parse(job.confirmationDeadlineAt) : Number.NaN;
			// Keep consulting this exact job while its bounded receipt window is
			// open. A pending local job never submits again once remoteJobId exists.
			if (job.confirmationStatus === "VERIFYING" && Number.isFinite(deadline) &&
				deadline > now && deadline <= now + 120_000) {
				return { status: "PENDING", remoteJobId, error: "Verificando envio. Não reenviar automaticamente." };
			}
			return {
				status: "UNKNOWN",
				remoteJobId,
				// Preserve only the reserved UUID-shaped identity so a later real
				// receipt can find this message without implying server acceptance.
				...(typeof job.providerMessageId === "string" && job.providerMessageId.length === 32 && /^[a-f0-9]{32}$/i.test(job.providerMessageId)
					? { result: { wwebjsIdStanza: job.providerMessageId } } : {}),
				error:
					job.confirmationStatus === "TIMED_OUT"
						? "Não foi possível confirmar o envio em dois minutos. A mensagem pode já ter chegado."
						: "Verificando envio. Não reenviar automaticamente.",
			};
		}
		if (job.status === "PENDING" || job.status === "PROCESSING") return { status: "PENDING", remoteJobId };
		return { status: "UNKNOWN", remoteJobId, error: "Estado remoto não reconhecido." };
	} catch (error) {
		const { status, detail } = remoteRequestFailure(error);
		// Missing routes, permissions and rejected requests cannot be repaired by
		// repeating submission. An earlier response may already have been lost.
		if (status && status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
			return { status: "UNKNOWN", error: `Tentativa não pôde ser reconciliada com segurança${detail}.` };
		}
		return { status: "PENDING", error: `Aguardando confirmação do serviço de mensagens${detail}.` };
	}
}
