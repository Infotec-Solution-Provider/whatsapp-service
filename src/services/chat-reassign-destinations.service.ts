import type { Prisma } from "@prisma/client";
import { BadRequestError } from "@rgranatodutra/http-errors";
import {
	CHAT_REASSIGN_ON_INBOUND, parseChatReassignOnInbound
} from "../parameters/chat-reassign-on-inbound";
import positiveResourceId from "../utils/positive-resource-id";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import instances from "./instances.service";
import prisma from "./prisma.service";
import { memberPreview, parseRules, type DirectoryUser } from "./wallet-membership";

type Operator = DirectoryUser & { ATIVO: string | null; hidden: number | string | boolean | null };
type Wallet = { id: number; name: string; memberRules: string | null; WppWalletUser: { userId: number }[] };
type Choice = { id: number; name: string; available: boolean };
const crmTimeout = { timeoutMs: 3000 };
const walletSelect = { id: true, name: true, memberRules: true, WppWalletUser: { select: { userId: true } } } as const;

async function directory(instance: string, userId?: number): Promise<Operator[]> {
	// Older CRM schemas may lack the optional visibility column. Discover it without reading full operator rows.
	const [visibility] = await instances.executeQuery<{ present: number | string }[]>(instance,
		"SELECT COUNT(*) AS present FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operadores' AND COLUMN_NAME='DESATIVAR_EXIBICAO_WHATS'",
		[], crmTimeout);
	const hidden = Number(visibility?.present) > 0 ? "DESATIVAR_EXIBICAO_WHATS" : "NULL";
	return instances.executeQuery<Operator[]>(instance,
		`SELECT CODIGO,NOME,SETOR,NIVEL,ATIVO,${hidden} AS hidden FROM operadores ${userId === undefined ? "WHERE CODIGO > 0 ORDER BY NOME,CODIGO" : "WHERE CODIGO = ? LIMIT 1"}`,
		userId === undefined ? [] : [userId], crmTimeout);
}

async function markedUsers(instance: string, db: Pick<Prisma.TransactionClient, "parameter">, userId?: number) {
	const rows = await db.parameter.findMany({
		where: { instance, scope: "USER", sectorId: null, key: CHAT_REASSIGN_ON_INBOUND, ...(userId === undefined ? {} : { userId }) },
		orderBy: { id: "asc" }, select: { userId: true, value: true }
	});
	const latest = new Map(rows.map(row => [row.userId, row.value]));
	return new Set([...latest].filter(([, value]) => parseChatReassignOnInbound(value)).map(([id]) => id));
}

function availableOperator(user: Operator, originId: number, marked: Set<number | null>) {
	const id = Number(user.CODIGO);
	return id > 0 && id !== originId && user.ATIVO === "SIM" && !marked.has(id) &&
		String(user.hidden) !== "true" && !(Number.isFinite(Number(user.hidden)) && Number(user.hidden) !== 0);
}

function availableWallet(wallet: Wallet, eligible: Operator[]) {
	try {
		const rules = wallet.memberRules ? parseRules(JSON.parse(wallet.memberRules)) : [];
		return memberPreview(eligible, wallet.WppWalletUser.map(member => member.userId), rules).length > 0;
	} catch {
		return false;
	}
}

export function walletMembershipFingerprint(wallet: Pick<Wallet, "memberRules" | "WppWalletUser">): string {
	const members = wallet.WppWalletUser.map(({ userId }) => userId).sort((left, right) => left - right);
	return JSON.stringify([wallet.memberRules, members]);
}

class ChatReassignDestinationsService {
	public async user(instance: string, originId: number, userId: number, db: Pick<Prisma.TransactionClient, "parameter"> = prisma) {
		return withDatabaseTenant(instance, async () => {
			const [[user], marked] = await Promise.all([directory(instance, userId), markedUsers(instance, db, userId)]);
			return user && Number(user.CODIGO) === userId && availableOperator(user, originId, marked)
				? { id: userId, name: user.NOME, isAdmin: user.NIVEL === "ADMIN" } : null;
		});
	}

	public async wallet(instance: string, originId: number, walletId: number, db: Pick<Prisma.TransactionClient, "parameter" | "wppWallet"> = prisma) {
		return withDatabaseTenant(instance, async () => {
			const wallet = await db.wppWallet.findFirst({ where: { instance, id: walletId }, select: walletSelect });
			if (!wallet) return null;
			const [users, marked] = await Promise.all([directory(instance), markedUsers(instance, db)]);
			return availableWallet(wallet, users.filter(user => availableOperator(user, originId, marked)))
				? { id: wallet.id, name: wallet.name, membershipFingerprint: walletMembershipFingerprint(wallet) } : null;
		});
	}

	public async list(instance: string, input: { userId?: unknown; type?: unknown; search?: unknown; selectedId?: unknown }) {
		const sourceId = positiveResourceId(input.userId);
		const { type, search = "" } = input;
		if (type !== "user" && type !== "wallet") throw new BadRequestError("Tipo de destino inválido.");
		if (typeof search !== "string" || search.length > 100) throw new BadRequestError("Busca inválida.");
		const selectedId = input.selectedId === undefined ? null : positiveResourceId(input.selectedId);
		const term = search.trim().toLocaleLowerCase("pt-BR");

		return withDatabaseTenant(instance, async () => {
			const [users, marked] = await Promise.all([directory(instance), markedUsers(instance, prisma)]);
			if (!users.some(user => Number(user.CODIGO) === sourceId))
				throw new BadRequestError("Usuário não encontrado nesta instância.");
			let choices: Choice[];
			if (type === "user") {
				choices = users.map(user => ({ id: Number(user.CODIGO), name: user.NOME, available: availableOperator(user, sourceId, marked) }));
			} else {
				const eligible = users.filter(user => availableOperator(user, sourceId, marked));
				const wallets = await prisma.wppWallet.findMany({ where: { instance }, select: walletSelect, orderBy: [{ name: "asc" }, { id: "asc" }] });
				choices = wallets.map(wallet => ({ id: wallet.id, name: wallet.name, available: availableWallet(wallet, eligible) }));
			}
			const matched = choices.filter(({ id, name, available }) => available && (String(id) === term || name.toLocaleLowerCase("pt-BR").includes(term)));
			return {
				options: matched.slice(0, 50).map(({ id, name }) => ({ id, name })),
				hasMore: matched.length > 50,
				selected: choices.find(choice => choice.id === selectedId) ?? null
			};
		});
	}
}

export default new ChatReassignDestinationsService();
