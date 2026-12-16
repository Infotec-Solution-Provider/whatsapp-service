import { NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import internalChatsService from "./internal-chats.service";
import getUsersClient from "./users.service";

type InternalNoticeInput = { chatId: number; text: string };

async function directRecipientLabel(session: SessionData, token: string, participantIds: number[]) {
	const recipientId = participantIds.find(id => id !== session.userId);
	if (recipientId === undefined) throw new NotFoundError("Destinatário interno indisponível.");
	const client = getUsersClient();
	client.setAuth(token);
	let recipient;
	try {
		recipient = await client.getUserById(recipientId);
	} catch (error) {
		const status = (error as { cause?: { response?: { status?: number } } })?.cause?.response?.status;
		if (status === 404 || status === 403) throw new NotFoundError("Destinatário interno indisponível.");
		throw error;
	}
	if (Number(recipient?.CODIGO) !== recipientId) throw new NotFoundError("Destinatário interno indisponível.");
	const name = recipient.NOME_EXIBICAO?.trim() || recipient.NOME?.trim();
	return name ? `${name} (#${recipientId})` : `Operador #${recipientId}`;
}

export async function prepareInternalNotice(session: SessionData, input: InternalNoticeInput, token: string) {
	const scope = await internalChatsService.getInternalNoticeTarget(session, input.chatId);
	const targetDetails = scope.isGroup
		? [{ label: "Grupo", value: scope.groupName?.trim() || `Grupo #${input.chatId}` },
			{ label: "Participantes", value: String(scope.participantIds.length) }]
		: [{ label: "Destinatário", value: await directRecipientLabel(session, token, scope.participantIds) }];
	return {
		scope,
		preview: {
			title: "Enviar aviso interno",
			details: [
				...targetDetails,
				{ label: "Mensagem", value: input.text }
			],
			target: { kind: "internal-chat", id: input.chatId }
		}
	};
}

export async function executeInternalNotice(
	session: SessionData,
	input: InternalNoticeInput,
	expectedScope?: unknown
): Promise<Record<string, unknown>> {
	const message = await internalChatsService.sendMessage(
		session,
		{ chatId: String(input.chatId), text: input.text },
		{ expectedScope }
	);
	if (!message) throw new Error("O envio interno não retornou um recibo.");
	return { chatId: input.chatId, messageId: message.id };
}
