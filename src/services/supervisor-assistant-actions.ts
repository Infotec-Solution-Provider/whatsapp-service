import type { WppChat } from "@prisma/client";
import { BadRequestError, ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import chatsService from "./chats.service";
import { listChatTransferSectors } from "./chat-sector-transfer";
import { chatMutationState } from "./chat-mutation-state";
import { transferReasonMode, validateTransferReason } from "../parameters/transfer-reason";
import parametersService from "./parameters.service";
import prismaService from "./prisma.service";
import scheduleCreationService from "./schedule-creation.service";
import schedulesService from "./schedules.service";
import { executeInternalNotice, prepareInternalNotice } from "./supervisor-assistant-notice";
import type { AssistantAction, AssistantPreview } from "./supervisor-assistant-contract";
import { prepareAssistantText } from "./supervisor-assistant-send";
import type { AssistantReceiptSeed } from "./supervisor-assistant-receipts";
import whatsappService from "./whatsapp.service";
import walletsService from "./wallets.service";

type PreparedAction = {
	scope: unknown;
	preview: AssistantPreview;
	run: (operationId: string) => Promise<Record<string, unknown>>;
	receiptSeed?: AssistantReceiptSeed;
};

const target = (kind: string, id: number) => ({ kind, id });
const detail = (label: string, value: string | number) => ({ label, value: String(value) });

async function contactForActor(session: SessionData, contactId: number) {
	const contact = await prismaService.wppContact.findFirst({
		where: {
			id: contactId, instance: session.instance, isDeleted: false,
			...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false })
		}
	});
	if (!contact) throw new NotFoundError("Contato ativo indisponível.");
	return contact;
}

async function checkChatVisibility(session: SessionData, chat: WppChat) {
	if (session.role !== "ADMIN" && chat.userId !== session.userId &&
		chat.sectorId !== session.sectorId && !chat.walletId) {
		throw new NotFoundError("Atendimento indisponível.");
	}
	if (chat.contactId) await contactForActor(session, chat.contactId);
	await walletsService.assertChatMember(session, chat);
}

async function activeChat(session: SessionData, chatId: number) {
	const chat = await prismaService.wppChat.findFirst({ where: { instance: session.instance, id: chatId, isFinished: false } });
	if (!chat) throw new NotFoundError("Atendimento indisponível.");
	await checkChatVisibility(session, chat);
	return chat;
}

export async function prepareAssistantAction(session: SessionData, token: string, action: AssistantAction): Promise<PreparedAction> {
	switch (action.type) {
		case "START_WHATSAPP_CHAT": {
			const { contactId } = action.input;
			const contact = await contactForActor(session, contactId);
			const existing = await prismaService.wppChat.findFirst({ where: { instance: session.instance, contactId, isFinished: false } });
			if (existing) {
				await checkChatVisibility(session, existing);
				return {
					scope: chatMutationState(existing),
					preview: {
						title: "Abrir atendimento existente",
						details: [detail("Contato", contact.name || `#${contactId}`), detail("Atendimento", existing.id)],
						target: target("whatsapp-chat", existing.id)
					},
					run: async () => ({ contactId, chatId: existing.id, status: "already_exists" })
				};
			}
			const sector = await prismaService.wppSector.findFirst({ where: { id: session.sectorId, instance: session.instance } });
			const client = sector?.defaultClientId ? whatsappService.getClient(sector.defaultClientId) : null;
			if (!sector || !client || client.instance !== session.instance) {
				throw new BadRequestError("Configure o canal padrão de WhatsApp para este setor.");
			}
			const parameters = await parametersService.getSessionParams(session);
			const asSupervision = parameters["start_chats_as_admin"] === "true";
			return {
				scope: { name: contact.name, clientId: client.id, sectorId: sector.id, asSupervision },
				preview: {
					title: "Iniciar atendimento WhatsApp",
					details: [detail("Contato", contact.name || `#${contactId}`), detail("Setor", sector.name),
						detail("Destino", asSupervision ? "Fila de supervisão" : session.name), detail("Mensagem ao cliente", "Sem mensagem inicial")],
					target: target("whatsapp-contact", contactId)
				},
				run: async () => {
					const chat = await chatsService.startChatByContactId(session, token, contactId, undefined, undefined,
						{ clientId: client.id, asSupervision });
					return { contactId, chatId: chat.id, status: "created" };
				}
			};
		}
		case "TRANSFER_WHATSAPP_CHAT": {
			const input = action.input;
			const { chatId } = input;
			const reason = validateTransferReason(transferReasonMode(await parametersService.getTransferReason(session.instance)), input.reason);
			const reasonDetails = reason ? [detail("Motivo", reason)] : [];
			if ("toUserId" in input) {
				const { toUserId } = input;
				const { chats, destination } = await chatsService.getTransferAttendanceContext(token, session, chatId, toUserId);
				await checkChatVisibility(session, chats);
				if (chats.userId === toUserId && !chats.agentId && !chats.botId && !chats.walletId) {
					throw new ConflictError("O atendimento já está com este operador.");
				}
				const state = chatMutationState(chats);
				return {
					scope: { state, reason, operator: destination?.NOME ?? null, operatorSector: destination?.SETOR ?? null },
					preview: {
						title: "Transferir atendimento para operador",
						details: [detail("Atendimento", chatId), detail("Operador", destination?.NOME || `#${toUserId}`), ...reasonDetails],
						target: target("whatsapp-chat", chatId)
					},
					run: async () => {
						await chatsService.transferAttendance(token, session, chatId, toUserId, state, reason);
						return { chatId, toUserId };
					}
				};
			}
			const { toSectorId } = input;
			const chat = await activeChat(session, chatId);
			const sectors = await listChatTransferSectors(session, chatId);
			const sector = sectors.find(item => item.id === toSectorId);
			if (!sector) throw new BadRequestError("O setor de destino precisa receber atendimentos neste número.");
			const state = chatMutationState(chat);
			return {
				scope: { state, sector, reason },
				preview: {
					title: "Transferir atendimento para fila de setor",
					details: [detail("Atendimento", chatId), detail("Setor de destino", sector.name), ...reasonDetails],
					target: target("whatsapp-chat", chatId)
				},
				run: async () => {
					await chatsService.transferToSectorQueue(session, chatId, toSectorId, state, reason);
					return { chatId, toSectorId };
				}
			};
		}
		case "FINISH_WHATSAPP_CHAT": {
			const { chatId, resultId, scheduleDate } = action.input;
			const chat = await activeChat(session, chatId);
			const [result] = await chatsService.getFinishResult(session.instance, resultId);
			if (!result) throw new NotFoundError("Resultado indisponível.");
			const state = chatMutationState(chat);
			const triggersSurvey = session.instance === "exatron" && result.WHATS_ACAO === "trigger-survey";
			if (triggersSurvey && chat.resultId === resultId) throw new ConflictError("A pesquisa já foi indicada neste atendimento.");
			return {
				scope: { state, result },
				preview: {
					title: triggersSurvey ? "Iniciar pesquisa de satisfação" : "Finalizar atendimento WhatsApp",
					details: [detail("Atendimento", chatId), detail("Resultado", result.NOME),
						...(triggersSurvey ? [detail("Efeito", "Envia pesquisa ao contato e mantém o atendimento aberto")] : []),
						...(chat.contactId ? [detail("CRM", "Aplica as regras de histórico e retorno do resultado escolhido")] : []),
						...(scheduleDate ? [detail("Data de retorno", scheduleDate)] : [])],
					target: target("whatsapp-chat", chatId)
				},
				run: async () => {
					await chatsService.finishChatById(token, session, chatId, resultId, scheduleDate ? new Date(scheduleDate) : null,
						undefined, { expectedState: state, expectedResult: result });
					return { chatId, resultId, outcome: triggersSurvey ? "survey_started" : "closed" };
				}
			};
		}
		case "CREATE_WHATSAPP_SCHEDULE": {
			const input = action.input;
			const { contact, sector, chat, operatorName } = await scheduleCreationService.preview(session, input);
			if (chat) await checkChatVisibility(session, chat);
			const state = chat && chatMutationState(chat);
			return {
				scope: { contact: [contact.id, contact.name], sector: [sector.id, sector.name], chat: state, operatorName },
				preview: {
					title: "Agendar retorno WhatsApp",
					details: [detail("Contato", contact.name || `#${contact.id}`), detail("Setor", sector.name),
						detail("Operador", operatorName), detail("Data de retorno", input.date),
						...(chat ? [detail("Efeito", `Encerra o atendimento #${chat.id}`)] : [])],
					target: target("whatsapp-contact", contact.id)
				},
				run: async () => {
					const schedule = await schedulesService.createSchedule(session, { ...input, date: new Date(input.date) },
						{ chat: state });
					return { scheduleId: schedule.id, ...(chat ? { chatId: chat.id } : {}) };
				}
			};
		}
		case "UPDATE_WHATSAPP_SCHEDULE":
		case "CANCEL_WHATSAPP_SCHEDULE": {
			const { scheduleId } = action.input;
			const schedule = await schedulesService.getPendingSchedule(session, scheduleId);
			const contact = await contactForActor(session, schedule.contactId);
			const { scheduleDate: currentDate, description, contactId, scheduledBy, scheduledFor, sectorId } = schedule;
			const expected = { scheduleDate: currentDate, description, contactId, scheduledBy, scheduledFor, sectorId };
			const scheduleDate = action.type === "UPDATE_WHATSAPP_SCHEDULE" ? action.input.scheduleDate : null;
			return {
				scope: { schedule, contactName: contact.name },
				preview: {
					title: scheduleDate ? "Alterar data de retorno WhatsApp" : "Cancelar retorno WhatsApp",
					details: [detail("Contato", contact.name || `#${contact.id}`), detail("Data atual", schedule.scheduleDate.toISOString()),
						...(scheduleDate ? [detail("Nova data", scheduleDate)] : [])],
					target: target("whatsapp-schedule", scheduleId)
				},
				run: async () => {
					if (scheduleDate) await schedulesService.editSchedule(session, { scheduleDate }, scheduleId, expected);
					else await schedulesService.deleteSchedule(session, scheduleId, expected);
					return { scheduleId };
				}
			};
		}
		case "SEND_WHATSAPP_TEXT":
			return prepareAssistantText(session, action.input);
		case "SEND_INTERNAL_NOTICE": {
			const input = action.input;
			const { scope, preview } = await prepareInternalNotice(session, input, token);
			return { scope, preview, run: () => executeInternalNotice(session, input, scope) };
		}
	}
}
