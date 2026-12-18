import type { WppClient } from "@prisma/client";
import { MetaGraphError, MetaManagementGraph } from "./meta-management.graph";
import type { DatabaseClient } from "./prisma.service";

const fields = {
	id: true, name: true, phone: true, isActive: true, WABAAccountId: true, WABAPhoneId: true
} as const;

const conflict = () => new MetaGraphError(409, "META_CHANNEL_CONFLICT",
	"Nome ou número indisponível. Atualize a lista e confira os dados.");
const invalid = (message: string) => new MetaGraphError(400, "META_CHANNEL_INVALID", message);

function parse(input: unknown) {
	if (!input || typeof input !== "object") throw invalid("Informe os dados do canal.");
	const { name, accountId, phoneId, token, isActive } = input as Record<string, unknown>;
	const metaId = /^[1-9]\d{0,31}$/;
	if (typeof name !== "string" || !name.trim() || name.length > 191 || typeof isActive !== "boolean")
		throw invalid("Confira o nome e a ativação do canal.");
	if (typeof accountId !== "string" || !metaId.test(accountId) || typeof phoneId !== "string" || !metaId.test(phoneId))
		throw invalid("Informe os IDs numéricos da conta WABA e do telefone.");
	if (token !== undefined && (typeof token !== "string" || !token || token.length > 191 || /\s/.test(token)))
		throw invalid("Informe um token sem espaços, com até 191 caracteres.");
	return { name: name.trim(), WABAAccountId: accountId, WABAPhoneId: phoneId, isActive, token };
}

export class MetaChannels {
	constructor(
		private db: Pick<DatabaseClient, "wppClient" | "$transaction">,
		private reservedId: (instance: string) => Promise<number | null>,
		private sharedAccounts: (instance: string, assets: { WABAAccountId: string; WABAPhoneId: string }[]) => Promise<Set<string | null>>,
		private reload: (instance: string, id: number) => Promise<void>,
		private graph = (token: string) => new MetaManagementGraph(token)
	) {}

	async list(instance: string) {
		const reserved = await this.reservedId(instance);
		return this.db.wppClient.findMany({
			where: { instance, type: "WABA", ...(reserved !== null && { id: { not: reserved } }) },
			select: fields, orderBy: { name: "asc" }
		});
	}

	async save(instance: string, id: number | null, input: unknown) {
		const { token, ...data } = parse(input);
		const reserved = await this.reservedId(instance);
		const current = id === null || id === reserved ? null :
			await this.db.wppClient.findFirst({ where: { instance, id, type: "WABA" } });
		if (id !== null && !current)
			throw new MetaGraphError(404, "META_CHANNEL_NOT_FOUND", "Canal oficial indisponível.");
		// Never redirect an existing channel's conversations or credentials to a different asset.
		if ((current?.WABAAccountId && current.WABAAccountId !== data.WABAAccountId) ||
			(current?.WABAPhoneId && current.WABAPhoneId !== data.WABAPhoneId))
			throw invalid("Para usar outra conta ou número, cadastre um novo canal.");
		const credential = token ?? current?.WABAToken;
		let phone = current?.phone ?? null;
		// Allow disabling even if Meta is unreachable or the previous token expired.
		if (!current || token || data.isActive || !current.WABAAccountId || !current.WABAPhoneId) {
			if (!credential || (!token && (!current?.WABAAccountId || !current.WABAPhoneId)))
				throw invalid("Informe o token de acesso da Meta.");
			if ((await this.sharedAccounts(instance, [data])).has(data.WABAAccountId)) throw conflict();
			const numbers = await this.graph(credential).listNumbers(data.WABAAccountId);
			const number = numbers.find(item => item.id === data.WABAPhoneId);
			phone = number?.phone?.replace(/\D/g, "") ?? null;
			if (!phone || !/^[1-9]\d{6,14}$/.test(phone))
				throw invalid("O telefone não foi localizado nessa conta da Meta.");
			if (data.isActive && number?.status !== "CONNECTED")
				throw invalid("O número ainda não está conectado na Meta. Salve o canal inativo.");
		}

		let saved: Pick<WppClient, "id">;
		try {
			saved = await this.db.$transaction(async tx => {
				const duplicate = await tx.wppClient.findFirst({
					where: { instance, ...(id !== null && { id: { not: id } }),
						OR: [{ name: data.name }, { WABAPhoneId: data.WABAPhoneId }] },
					select: { id: true }
				});
				if (duplicate) throw conflict();
				const values = { ...data, phone, ...(token && { WABAToken: token }) };
				if (!current) {
					const created = await tx.wppClient.create({
						data: { ...values, instance, type: "WABA" }, select: { id: true }
					});
					if (created.id === reserved) throw conflict();
					return created;
				}
				const live = await tx.wppClient.findFirst({ where: { instance, id: current.id, type: "WABA" } });
				if (!live || live.WABAToken !== current.WABAToken || live.WABAPhoneId !== current.WABAPhoneId ||
					live.WABAAccountId !== current.WABAAccountId || live.name !== current.name || live.isActive !== current.isActive)
					throw conflict();
				await tx.wppClient.update({ where: { id: current.id }, data: values, select: { id: true } });
				return { id: current.id };
			}, { isolationLevel: "Serializable" });
		} catch (error) {
			if (error instanceof Error && "code" in error && ["P2002", "P2034", "ER_DUP_ENTRY", "ER_LOCK_DEADLOCK"].includes(String(error.code)))
				throw conflict();
			throw error;
		}
		try {
			await this.reload(instance, saved.id);
			return { id: saved.id, applied: true };
		} catch {
			return { id: saved.id, applied: false };
		}
	}
}
