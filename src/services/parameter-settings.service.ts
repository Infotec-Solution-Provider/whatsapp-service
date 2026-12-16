import { Prisma } from "@prisma/client";
import { BadRequestError, ConflictError } from "@rgranatodutra/http-errors";
import prisma from "./prisma.service";
import targets from "./parameter-settings-targets.service";
import { whatsappParameterSettings } from "../parameters/parameter-settings.catalog";
import { parseParameterChanges } from "../parameters/parameter-settings.contract";
import type { ParameterTarget } from "../parameters/parameter-settings.target";
import { isMonitorWaitThreshold, monitorWaitThresholdsError } from "../parameters/monitor-wait-thresholds";
import { TELEPHONY_RECORDINGS_CENTER_ACCESS, telephonyRecordingsCenterEnabled } from "../parameters/telephony-recordings-center";
import {
	CHAT_REASSIGN_ON_INBOUND, parseChatReassignOnInbound, parseChatReassignOnInboundDestination, serializeChatReassignOnInbound
} from "../parameters/chat-reassign-on-inbound";
import chatReassignDestinations from "./chat-reassign-destinations.service";

type ResolvedTarget = Awaited<ReturnType<typeof targets.resolve>>;

function targetWhere(instance: string, target: ParameterTarget): Prisma.ParameterWhereInput {
	if (target.scope === "SECTOR")
		return { scope: "SECTOR", sectorId: target.sectorId!, userId: null, OR: [{ instance }, { instance: null }] };
	if (target.scope === "USER") return { scope: "USER", instance, userId: target.userId! };
	return { scope: "INSTANCE", instance, sectorId: null, userId: null };
}

class ParameterSettingsService {
	private async snapshot(
		instance: string,
		target: ResolvedTarget,
		db: Pick<Prisma.TransactionClient, "parameter"> = prisma
	) {
		const catalog = whatsappParameterSettings.filter((setting) => setting.supportedScopes!.includes(target.scope) &&
			(setting.key !== TELEPHONY_RECORDINGS_CENTER_ACCESS || telephonyRecordingsCenterEnabled(instance)));
		const sectorId = "inheritedSectorId" in target ? target.inheritedSectorId : null;
		const [own, instanceRows, sectorRows] = await Promise.all([
			db.parameter.findMany({
				where: { ...targetWhere(instance, target), key: { in: catalog.map((setting) => setting.key) } },
				orderBy: { id: "asc" }
			}),
			target.scope !== "INSTANCE"
				? db.parameter.findMany({ where: targetWhere(instance, { scope: "INSTANCE" }), orderBy: { id: "asc" } })
				: [],
			target.scope === "USER" && sectorId
				? db.parameter.findMany({
						where: targetWhere(instance, { scope: "SECTOR", sectorId }),
						orderBy: { id: "asc" }
					})
				: []
		]);
		const toMap = (rows: { key: string; value: string }[]) =>
			Object.fromEntries(rows.map((row) => [row.key, row.value]));
		const instanceValues = toMap(instanceRows),
			sectorValues = toMap(sectorRows),
			ownValues = toMap(own.filter(row =>
				row.sectorId === null || ![CHAT_REASSIGN_ON_INBOUND, TELEPHONY_RECORDINGS_CENTER_ACCESS].includes(row.key)));
		const inherited = Object.fromEntries(
			catalog.map((setting) => [
				setting.key,
				setting.key === CHAT_REASSIGN_ON_INBOUND || setting.key === TELEPHONY_RECORDINGS_CENTER_ACCESS
					? { value: setting.defaultValue, source: "DEFAULT" } : {
					value: sectorValues[setting.key] ?? instanceValues[setting.key] ?? setting.defaultValue,
					source:
						sectorValues[setting.key] !== undefined
							? "SECTOR"
							: instanceValues[setting.key] !== undefined
								? "INSTANCE"
								: "DEFAULT"
				}
			])
		);
		return {
			target,
			catalog,
			values: Object.fromEntries(catalog.map((setting) => [setting.key, ownValues[setting.key] ?? null])),
			inherited
		};
	}

	public async get(instance: string, input?: unknown) {
		return this.snapshot(instance, await targets.resolve(instance, input));
	}

	public async save(instance: string, body: unknown) {
		const changes = parseParameterChanges(body);
		const target = await targets.resolve(instance, (body as { target?: unknown } | null)?.target);
		for (const change of changes) {
			if (change.key === TELEPHONY_RECORDINGS_CENTER_ACCESS && !telephonyRecordingsCenterEnabled(instance))
				throw new BadRequestError("A Central de gravações está indisponível para esta empresa.");
			if (
				!whatsappParameterSettings
					.find((setting) => setting.key === change.key)!
					.supportedScopes!.includes(target.scope)
			)
				throw new BadRequestError("Esta configuração não permite o escopo selecionado.");
		}
		const handoffChange = changes.find(change => change.key === CHAT_REASSIGN_ON_INBOUND);
		const handoff = parseChatReassignOnInboundDestination(handoffChange?.value);
		// The CRM directory is served over HTTP. Keep that lookup outside the parameter transaction.
		if (handoff?.type === "user" && (handoff.userId === target.userId || !await chatReassignDestinations.user(instance, target.userId!, handoff.userId)))
			throw new BadRequestError("Selecione outro usuário ativo e disponível nesta empresa.");
		if (handoff?.type === "wallet" && !await chatReassignDestinations.wallet(instance, target.userId!, handoff.walletId))
			throw new BadRequestError("Selecione uma carteira com operadores disponíveis nesta empresa.");
		try {
			return await prisma.$transaction(
				async (tx) => {
					if (handoff?.type === "user") {
						const destination = await tx.parameter.findMany({
							where: { instance, scope: "USER", sectorId: null, userId: handoff.userId, key: CHAT_REASSIGN_ON_INBOUND },
							orderBy: { id: "asc" }, select: { value: true }
						});
						if (parseChatReassignOnInbound(destination.at(-1)?.value))
							throw new ConflictError("O usuário de destino foi marcado para encaminhamento. Escolha outro destino.");
					}
					for (const change of changes) {
						const where = {
							...targetWhere(instance, target), key: change.key,
							...([CHAT_REASSIGN_ON_INBOUND, TELEPHONY_RECORDINGS_CENTER_ACCESS].includes(change.key) ? { sectorId: null } : {})
						};
						const existing = await tx.parameter.findMany({ where, orderBy: { id: "asc" } });
						if ((existing.at(-1)?.value ?? null) !== change.previousValue)
							throw new ConflictError(
								"As configurações foram alteradas por outra pessoa. Recarregue antes de salvar."
							);
						const value = change.key === CHAT_REASSIGN_ON_INBOUND && handoff
							? serializeChatReassignOnInbound(handoff, change.previousValue) : change.value;
						if (value === null) await tx.parameter.deleteMany({ where });
						else if (existing.length)
							await tx.parameter.updateMany({ where, data: { value } });
						else
							await tx.parameter.create({
								data: {
									scope: target.scope,
									instance,
									sectorId: target.scope === "SECTOR" ? target.sectorId! : null,
									userId: target.scope === "USER" ? target.userId! : null,
									key: change.key,
									value
								}
							});
					}
					const saved = await this.snapshot(instance, target, tx);
					if (changes.some((change) => isMonitorWaitThreshold(change.key))) {
						const effective = Object.fromEntries(saved.catalog.map((setting) => [setting.key,
							saved.values[setting.key] ?? saved.inherited[setting.key]?.value]));
						const error = monitorWaitThresholdsError(effective);
						if (error) throw new BadRequestError(error);
					}
					return saved;
				},
				{ isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
			);
		} catch (error) {
			if ((error as { code?: string })?.code === "P2034")
				throw new ConflictError("Houve uma alteração simultânea. Recarregue as configurações antes de salvar.");
			throw error;
		}
	}
}
export default new ParameterSettingsService();
