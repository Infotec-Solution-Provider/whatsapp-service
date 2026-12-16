import prismaService from "../services/prisma.service";
import ProcessingLogger from "../utils/processing-logger";
import chatsService from "../services/chats.service";
import schedulesService from "../services/schedules.service";
import type { WppContact, WppSchedule } from "@prisma/client";

export default async function runSchedulesJob() {
	const process = new ProcessingLogger("system", "schedules-job", Date.now().toString(), null);
	try {
		const schedules = await getPendingSchedules(process);

		for (const schedule of schedules) {
			try {
				await startScheduledReturn(process, schedule);
			} catch (err: any) {
				process.log(`Erro ao processar agendamento id: ${schedule.id}: ` + err.message);
			}
		}
	} catch (err: any) {
		process.log("Erro ao executar rotina de agendamentos: " + err.message);
		process.failed(err);
	}
}

async function getPendingSchedules(process: ProcessingLogger) {
	try {
		process.log("Fetching pending schedules...");
		const schedules = await prismaService.wppSchedule.findMany({
			where: {
				chatId: null,
				scheduleDate: {
					lte: new Date()
				}
			},
			include: {
				contact: true
			}
		});
		process.log(`Found ${schedules.length} pending schedules.`);

		return schedules;
	} catch (err: any) {
		throw new Error("Erro ao buscar agendamentos pendentes: " + err.message, { cause: err });
	}
}

async function startScheduledReturn(process: ProcessingLogger, schedule: WppSchedule & { contact: WppContact }) {
	const { id, instance, contactId, scheduleDate, contact, sectorId, scheduledFor, scheduledBy } = schedule;
	const current = { id, instance, contactId, scheduleDate };
	const ongoingChat = await prismaService.wppChat.findFirst({ where: { contactId, instance, isFinished: false } });
	if (ongoingChat) {
		const linked = await prismaService.wppSchedule.update({
			where: { ...current, AND: [{ chatId: null }] },
			data: { chatId: ongoingChat.id }
		});
		await schedulesService.syncScheduleToLocal(linked);
		process.log(`Atendimento ${ongoingChat.id} reutilizado para o agendamento ${id}.`);
		return;
	}
	try {
		await chatsService.systemStartNewChat({
			instance, contact, sectorId, userId: scheduledFor || scheduledBy,
			systemMessage: "Atendimento iniciado por um agendamento.",
			pendingSchedule: { id, scheduleDate }
		});
	} finally {
		// A abertura e o vínculo são confirmados antes das notificações do atendimento.
		const linked = await prismaService.wppSchedule.findFirst({ where: { ...current, chatId: { not: null } } });
		if (linked) await schedulesService.syncScheduleToLocal(linked);
	}
}
