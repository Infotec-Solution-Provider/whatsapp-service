import { distributionReads, FlowDistributionReads } from "../distribution-reads";
import type { UserOnlineSession } from "../../sdk-local";
import { BaseStep, StepConfig, StepContext, StepResult } from "../base/base.step";

interface UserChatCount {
	userId: number;
	chats: number;
}

export default class CheckAvailableUsersStep extends BaseStep {
	private readonly excludedUserIds = new Set<number>();

	constructor(config: StepConfig, private readonly reads: FlowDistributionReads = distributionReads) {
		super(config);
		const ids: unknown = this.config["excludedUserIds"];
		if (ids === undefined) return;
		const error = "CHECK_AVAILABLE_USERS excludedUserIds must be an array of unique positive integer user IDs";
		if (!Array.isArray(ids)) throw new Error(error);
		for (const id of ids) {
			if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647 || this.excludedUserIds.has(id)) throw new Error(error);
			this.excludedUserIds.add(id);
		}
	}

	/**
	 * Obtém a contagem de chats por usuário.
	 */
	private async getUserChatsCount(
		sessions: UserOnlineSession[]
	): Promise<UserChatCount[]> {
		const userIds = sessions.map((session) => session.data.userId);

		const counts = await this.reads.chatCounts(this.instance, userIds);

		return sessions
			.map((session) => {
				const userId = session.data.userId;
				const chats = counts.get(userId) ?? 0;
				return { userId, chats };
			})
			.sort((a, b) => a.chats - b.chats);
	}

	/**
	 * Obtém as sessões online filtradas pelo setor.
	 */
	private async getSectorOnlineSessions(): Promise<UserOnlineSession[]> {
		const sessions = await this.reads.sessions(this.instance);
		const sectorSessions = sessions.filter(({ data }) => data.sectorId === this.sectorId && !this.excludedUserIds.has(data.userId));
		if (sectorSessions.length === 0) return [];
		const eligible = await this.reads.eligible(this.instance, sectorSessions.map(session => session.data.userId));
		return sectorSessions.filter(session => eligible.has(session.data.userId));
	}

	/**
	 * Executa o passo.
	 */
	public async execute(ctx: StepContext): Promise<StepResult> {
		ctx.logger.log("Verificando usuários disponíveis...");

		const sessions = await this.getSectorOnlineSessions();
		ctx.logger.log(`Encontradas ${sessions.length} sessões online`);

		if (sessions.length === 0) {
			ctx.logger.log("Nenhum usuário disponível encontrado.");
			return this.continue(ctx, undefined, "Nenhum operador disponível no setor.");
		}

		const usersChats = await this.getUserChatsCount(sessions);

		if (usersChats.length === 0) {
			ctx.logger.log("Nenhum usuário disponível encontrado.");
			return this.continue(ctx);
		}

		const { userId, chats } = usersChats[0]!;
		const tied = usersChats.some(other => other.userId !== userId && other.chats === chats);

		const chatData = {
			instance: this.instance,
			userId,
			sectorId: this.sectorId,
			type: "RECEPTIVE" as const,
			contactId: ctx.contact.id
		};

		ctx.logger.log(`Usuário ${userId} será atribuído ao chat.`, chatData);

		return this.finalize(chatData, tied ? "Menor carga empatada. Escolhido pela ordem das sessões consultadas." : "Operador elegível com o menor número de atendimentos abertos.");
	}
}
