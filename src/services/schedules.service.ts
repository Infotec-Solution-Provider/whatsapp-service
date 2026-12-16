import { Prisma, WppContact, WppSchedule } from "@prisma/client";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import prismaService from "./prisma.service";
import { CreateScheduleDTO, Customer, SessionData } from "../sdk-local";
import chatsService, { FETCH_CUSTOMERS_QUERY } from "./chats.service";
import cron from "node-cron";
import instancesService from "./instances.service";
import runIdleChatsJob from "../routines/idle-chats.routine";
import runSchedulesJob from "../routines/schedules.routine";
import localSyncService from "./local-sync.service";
import { InternalServerError, NotFoundError } from "@rgranatodutra/http-errors";
import scheduleCreationService from "./schedule-creation.service";
import parseScheduleEdit from "./schedule-edit.contract";
import positiveResourceId from "../utils/positive-resource-id";

interface ChatsFilters {
	userId?: string;
	sectorId?: string;
}

type PendingScheduleState = Pick<WppSchedule, "scheduleDate" | "description" | "contactId" | "scheduledBy" | "scheduledFor" | "sectorId">;

class SchedulesService {
	private isSchedulesJobRunning: boolean = false;
	private isIdleChatsJobRunning: boolean = false;

	constructor() {
		cron.schedule("*/1 * * * *", () => {
			if (!this.isSchedulesJobRunning) {
				this.isSchedulesJobRunning = true;
				runSchedulesJob().finally(() => {
					this.isSchedulesJobRunning = false;
				});
			}
		});
		cron.schedule("*/1 * * * *", () => {
			if (!this.isIdleChatsJobRunning) {
				this.isIdleChatsJobRunning = true;
				runIdleChatsJob().finally(() => {
					this.isIdleChatsJobRunning = false;
				});
			}
		});
	}

	public async getSchedulesBySession(session: SessionData, filters: ChatsFilters) {
		const whereClause: Prisma.WppScheduleWhereInput = {
			chat: null
		};

		whereClause.instance = session.instance;

		if (filters.userId) {
			whereClause.scheduledFor = +filters.userId;
		}

		if (filters.sectorId) {
			whereClause.sectorId = +filters.sectorId;
		}

		const schedules = await prismaService.wppSchedule.findMany({
			where: whereClause,
			include: {
				contact: true
			}
		});

		const detailedSchedules: Array<
			WppSchedule & {
				customer: Customer | null;
				contact: WppContact | null;
			}
		> = [];
		const customerIds = schedules
			.filter((chat) => typeof chat.contact?.customerId === "number")
			.map((c) => c.contact!.customerId!);

		const customers = customerIds.length
			? await instancesService.executeQuery<Array<Customer>>(session.instance, FETCH_CUSTOMERS_QUERY, [
					customerIds
				])
			: [];

		for (const schedule of schedules) {
			const { contact, ...s } = schedule;

			let customer: Customer | null = null;

			if (typeof contact?.customerId == "number") {
				customer = customers.find((c) => c.CODIGO === contact.customerId) || null;
			}

			detailedSchedules.push({
				...s,
				customer,
				contact: contact || null
			});
		}

		return detailedSchedules;
	}

	public async createSchedule(session: SessionData, data: CreateScheduleDTO, expected?: Parameters<typeof scheduleCreationService.create>[2]) {
		const { schedule: schedules, chat } = await scheduleCreationService.create(session, data, expected);
		await this.syncScheduleToLocal(schedules);
		if (chat) {
			const systemMsg = `Esse atendimento foi agendado para retorno em ${schedules.scheduleDate.toLocaleString('pt-BR')}.\nAgendado por ${session.name}.`;
			try { await chatsService.systemFinishChatById(chat.id, systemMsg, { instance: session.instance, contactId: chat.contactId, userId: chat.userId, sectorId: chat.sectorId }); }
			catch { throw new InternalServerError("Agendamento criado, mas não foi possível confirmar o encerramento do atendimento. Atualize a lista antes de tentar novamente."); }
		}

		return schedules;
	}

	public async getAllSchedules() {
		const schedules = await prismaService.wppSchedule.findMany({
			where: {
				chatId: null
			},
			include: {
				contact: true,
				sector: true,
				chat: true
			},
			orderBy: {
				scheduleDate: "asc"
			}
		});

		return schedules;
	}

	private mutationScope(session: SessionData, rawId: unknown) {
		return {
			id: positiveResourceId(rawId), instance: session.instance, AND: [{ chatId: null }],
			...(session.role === "ADMIN" ? {} : { OR: [{ scheduledBy: session.userId }, { scheduledFor: session.userId }] })
		};
	}

	public async getPendingSchedule(session: SessionData, rawId: unknown) {
		const schedule = await prismaService.wppSchedule.findFirst({ where: this.mutationScope(session, rawId) });
		if (!schedule) throw new NotFoundError("Agendamento pendente não encontrado.");
		return schedule;
	}

	public async editSchedule(session: SessionData, input: unknown, rawId: unknown, expected?: PendingScheduleState) {
		const scheduleData = parseScheduleEdit(input);
		const where = this.mutationScope(session, rawId);
		if (!await prismaService.wppSchedule.findFirst({ where })) throw new NotFoundError("Agendamento pendente não encontrado.");
		const schedules = await prismaService.wppSchedule.update({
			where: { ...where, ...expected },
			data: scheduleData
		});

		await this.syncScheduleToLocal(schedules);

		return schedules;
	}

	public async deleteSchedule(session: SessionData, rawId: unknown, expected?: PendingScheduleState) {
		const where = this.mutationScope(session, rawId);
		if (!await prismaService.wppSchedule.findFirst({ where })) throw new NotFoundError("Agendamento pendente não encontrado.");
		const schedules = await prismaService.wppSchedule.delete({
			where: { ...where, ...expected }
		});

		await this.deleteScheduleFromLocal(schedules);

		return schedules;
	}

	public async syncScheduleToLocal(schedule: WppSchedule) {
		if (tenantSqlEnabled()) return;
		try {
			const scheduledAt = this.formatDateForMySQL(schedule.scheduledAt);
			const scheduleDate = this.formatDateForMySQL(schedule.scheduleDate);
			const query = `
				INSERT INTO wpp_schedules (
					id, instance, description, contact_id, chat_id, scheduled_at, schedule_date,
					scheduled_by, scheduled_for, sector_id
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON DUPLICATE KEY UPDATE
					description = VALUES(description),
					contact_id = VALUES(contact_id),
					chat_id = VALUES(chat_id),
					scheduled_at = VALUES(scheduled_at),
					schedule_date = VALUES(schedule_date),
					scheduled_by = VALUES(scheduled_by),
					scheduled_for = VALUES(scheduled_for),
					sector_id = VALUES(sector_id)
			`;

			await instancesService.executeQuery(schedule.instance, query, [
				schedule.id,
				schedule.instance,
				schedule.description,
				schedule.contactId,
				schedule.chatId,
				scheduledAt,
				scheduleDate,
				schedule.scheduledBy,
				schedule.scheduledFor,
				schedule.sectorId
			]);
		} catch (error: any) {
			const errMsg = String(error?.message || "");
			if (errMsg.includes("wpp_schedules") && errMsg.includes("doesn't exist")) {
				try {
					await localSyncService.ensureLocalTables(schedule.instance);
					const scheduledAt = this.formatDateForMySQL(schedule.scheduledAt);
					const scheduleDate = this.formatDateForMySQL(schedule.scheduleDate);
					const query = `
						INSERT INTO wpp_schedules (
							id, instance, description, contact_id, chat_id, scheduled_at, schedule_date,
							scheduled_by, scheduled_for, sector_id
						)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						ON DUPLICATE KEY UPDATE
							description = VALUES(description),
							contact_id = VALUES(contact_id),
							chat_id = VALUES(chat_id),
							scheduled_at = VALUES(scheduled_at),
							schedule_date = VALUES(schedule_date),
							scheduled_by = VALUES(scheduled_by),
							scheduled_for = VALUES(scheduled_for),
							sector_id = VALUES(sector_id)
					`;
					await instancesService.executeQuery(schedule.instance, query, [
						schedule.id,
						schedule.instance,
						schedule.description,
						schedule.contactId,
						schedule.chatId,
						scheduledAt,
						scheduleDate,
						schedule.scheduledBy,
						schedule.scheduledFor,
						schedule.sectorId
					]);
					return;
				} catch (retryError) {
					console.error("[syncScheduleToLocal] Erro ao sincronizar agendamento após criar tabelas:", retryError);
					return;
				}
			}

			console.error("[syncScheduleToLocal] Erro ao sincronizar agendamento:", error);
		}
	}

	private async deleteScheduleFromLocal(schedule: WppSchedule) {
		if (tenantSqlEnabled()) return;
		try {
			await instancesService.executeQuery(
				schedule.instance,
				"DELETE FROM wpp_schedules WHERE id = ?",
				[schedule.id]
			);
		} catch (error: any) {
			const errMsg = String(error?.message || "");
			if (errMsg.includes("wpp_schedules") && errMsg.includes("doesn't exist")) {
				try {
					await localSyncService.ensureLocalTables(schedule.instance);
					await instancesService.executeQuery(
						schedule.instance,
						"DELETE FROM wpp_schedules WHERE id = ?",
						[schedule.id]
					);
					return;
				} catch (retryError) {
					console.error("[deleteScheduleFromLocal] Erro ao remover agendamento local após criar tabelas:", retryError);
					return;
				}
			}

			console.error("[deleteScheduleFromLocal] Erro ao remover agendamento local:", error);
		}
	}

	private formatDateForMySQL(date: Date | null | undefined): string | null {
		if (!date) return null;
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, "0");
		const day = String(date.getDate()).padStart(2, "0");
		const hours = String(date.getHours()).padStart(2, "0");
		const minutes = String(date.getMinutes()).padStart(2, "0");
		const seconds = String(date.getSeconds()).padStart(2, "0");
		return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
	}
}

export default new SchedulesService();
