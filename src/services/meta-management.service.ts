import { randomUUID } from "node:crypto";
import type { Prisma, WppClient } from "@prisma/client";
import type { SessionData } from "../sdk-local/types/auth.types";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import type { MetaTemplateCreateInput, TemplateVariableSource } from "../utils/meta-template-variable-sources";
import ProcessingLogger from "../utils/processing-logger";
import database, { type DatabaseClient } from "./prisma.service";
import parameters from "./parameters.service";
import { readMetaPricingOnlyCredential } from "./meta-pricing-only-credential";
import { MetaGraphError, MetaManagementGraph, type MetaPhoto, type MetaProfilePatch, type MetaTemplate, type MetaTemplateFilters } from "./meta-management.graph";
import { loadTemplateVariableSources, saveTemplateVariableSources } from "./meta-template-variables.service";
import { applyTemplateAction, managedTemplates, templateImpact } from "./meta-template-management";
import type { parseTemplateAction } from "./meta-management.validation";
import { editReplyRules, replyVersion } from "./meta-template-replies.service";
import { buildFlow, type TemplateMedia } from "./meta-flow-form";

const assetFields = { WABAAccountId: true, WABAPhoneId: true } as const;
const directoryFields = { id: true, name: true, phone: true, ...assetFields } as const;
const officialChannel = {
	type: "WABA", AND: [{ WABAToken: { not: null } }, { WABAToken: { not: "" } }]
} satisfies Prisma.WppClientWhereInput;
const pricingOnlyClient = { isActive: false, WABAToken: null, WABAAccountId: null, WABAPhoneId: null } as const;
type DirectoryRow = Pick<WppClient, keyof typeof directoryFields>;
type ConfiguredAssets = { WABAAccountId: string; WABAPhoneId: string };
type ChannelOperation = "costs" | "templates-read" | "templates-create" | "number-profile";
type ManagedMetaTemplate = MetaTemplate & { variableSources?: TemplateVariableSource[]; variableSourcesSaved?: false };

function eligibleAssets(row: DirectoryRow): row is DirectoryRow & ConfiguredAssets {
	const metaId = /^[1-9]\d{0,31}$/;
	return Boolean(row.WABAAccountId && metaId.test(row.WABAAccountId) && row.WABAPhoneId && metaId.test(row.WABAPhoneId));
}

function publicChannel(channel: DirectoryRow, isolated?: { templateCreationEnabled: boolean }) {
	return {
		clientId: channel.id, name: channel.name, phone: channel.phone,
		...(isolated ? { managementMode: "pricing-only" as const, ...isolated } : {})
	};
}

function unavailableChannel(): MetaGraphError {
	return new MetaGraphError(404, "META_CHANNEL_NOT_FOUND", "Canal oficial indisponível para esta instância.");
}

function inconsistentBinding(): MetaGraphError {
	return new MetaGraphError(409, "META_ASSET_MISMATCH", "Confira o vínculo entre o canal e a conta no WhatsApp Manager.");
}

export class MetaManagementService {
	constructor(
		private readonly db: Pick<DatabaseClient, "wppClient"> = database,
		private readonly createGraph = (token: string) => new MetaManagementGraph(token),
		private readonly pricingOnlyChannelId = (instance: string) => parameters.getMetaPricingOnlyChannelId(instance),
		private readonly pricingOnlyCredential = readMetaPricingOnlyCredential
	) {}

	public async sharedAccounts(instance: string, channels: ConfiguredAssets[]): Promise<Set<string | null>> {
		const accountIds = [...new Set(channels.map((channel) => channel.WABAAccountId))];
		if (!accountIds.length) return new Set();
		// A WABA's templates are visible from any of its numbers. Include inactive local links in the check.
		const localLinks = await this.db.wppClient.findMany({
			where: { instance, WABAAccountId: { in: accountIds }, WABAPhoneId: { not: null } }, select: assetFields
		});
		const links = [...channels, ...localLinks];
		const phoneIds = [...new Set(links.flatMap((link) => link.WABAPhoneId ? [link.WABAPhoneId] : []))];
		// The tenant SQL router otherwise binds the lookup to the authenticated tenant's database.
		// Read only the IDs needed for the collision check across prepared databases.
		const foreignClaims = await withDatabaseTenant(null, async () => this.db.wppClient.findMany({
			where: { instance: { not: instance }, OR: [{ WABAAccountId: { in: accountIds } }, { WABAPhoneId: { in: phoneIds } }] },
			select: assetFields
		}));
		const shared = new Set(foreignClaims.map((claim) => claim.WABAAccountId));
		const foreignPhones = new Set(foreignClaims.map((claim) => claim.WABAPhoneId));
		for (const link of links) if (foreignPhones.has(link.WABAPhoneId)) shared.add(link.WABAAccountId);
		return shared;
	}

	private async eligibleChannels(instance: string, purpose: "management" | "receipts") {
		const pricingOnlyId = await this.pricingOnlyChannelId(instance);
		// Historical receipts remain eligible even after a regular channel is disabled.
		const normal = purpose === "management"
			? { ...officialChannel, isActive: true }
			: { type: "WABA" as const, WABAAccountId: { not: null }, WABAPhoneId: { not: null } };
		const binding = pricingOnlyId === null ? null : await this.pricingOnlyCredential(instance, pricingOnlyId);
		const where: Prisma.WppClientWhereInput = pricingOnlyId === null
			? { instance, ...normal }
			: { instance, type: "WABA", OR: [
				{ ...normal, id: { not: pricingOnlyId } },
				...(binding ? [{ id: pricingOnlyId, ...pricingOnlyClient }] : [])
			] };
		const rows = await this.db.wppClient.findMany({
			where, select: directoryFields, orderBy: purpose === "management" ? [{ name: "asc" }, { id: "asc" }] : { id: "asc" }
		});
		const channels = rows.map(row => binding && row.id === pricingOnlyId
			? { ...row, WABAAccountId: binding.accountId, WABAPhoneId: binding.phoneId }
			: row).filter(eligibleAssets);
		const shared = await this.sharedAccounts(instance, channels);
		return channels.filter(channel => !shared.has(channel.WABAAccountId)).map(channel => ({
			channel,
			isolated: binding && channel.id === pricingOnlyId
				? { templateCreationEnabled: binding.allowTemplateCreation === true }
				: undefined
		}));
	}

	public async listChannels(instance: string) {
		const channels = await this.eligibleChannels(instance, "management");
		return channels.map(({ channel, isolated }) => publicChannel(channel, isolated));
	}

	public async listCostReceiptChannels(instance: string) {
		const channels = await this.eligibleChannels(instance, "receipts");
		return channels.map(({ channel }) => ({
			clientId: channel.id, phoneId: channel.WABAPhoneId
		}));
	}

	private async verifiedChannel(instance: string, clientId: number, operation: ChannelOperation = "number-profile") {
		const pricingOnly = clientId === await this.pricingOnlyChannelId(instance);
		// Profile management follows Meta access, independently of message delivery and template creation.
		const binding = pricingOnly ? await this.pricingOnlyCredential(instance, clientId) : null;
		if (pricingOnly && operation === "templates-create" && binding?.allowTemplateCreation !== true) {
			throw new MetaGraphError(403, "META_TEMPLATE_CREATION_DISABLED", "Cadastro de templates indisponível para este canal.");
		}
		const where: Prisma.WppClientWhereInput = pricingOnly
			? { id: clientId, instance, type: "WABA", ...pricingOnlyClient }
			: { id: clientId, instance, ...officialChannel, isActive: true };
		const row = await this.db.wppClient.findFirst({ where, select: { ...directoryFields, WABAToken: true } });
		const channel = row && binding
			? { ...row, WABAAccountId: binding.accountId, WABAPhoneId: binding.phoneId }
			: row;
		const token = pricingOnly ? binding?.token : row?.WABAToken;
		if (!channel || !eligibleAssets(channel) || !token || /\s/.test(token)
			|| (await this.sharedAccounts(instance, [channel])).has(channel.WABAAccountId)) {
			throw unavailableChannel();
		}
		const graph = this.createGraph(token);
		const number = (await graph.listNumbers(channel.WABAAccountId)).find((item) => item.id === channel.WABAPhoneId);
		if (!number) throw inconsistentBinding();
		return { graph, local: publicChannel(channel), accountId: channel.WABAAccountId, phoneId: channel.WABAPhoneId, number, pricingOnly };
	}

	public async getChannelPricing(instance: string, clientId: number, period: { start: Date; end: Date }) {
		const { graph, accountId, number } = await this.verifiedChannel(instance, clientId, "costs");
		return number.phone ? graph.getPricingAnalytics(accountId, number.phone, period.start, period.end) : null;
	}

	public async getNumber(instance: string, clientId: number) {
		const { local, number } = await this.verifiedChannel(instance, clientId);
		return {
			...local, phone: number.phone ?? local.phone,
			verifiedName: number.verifiedName, status: number.status, qualityRating: number.qualityRating
		};
	}

	public async listTemplates(instance: string, clientId: number, filters: MetaTemplateFilters): Promise<{ templates: ManagedMetaTemplate[]; nextCursor: string | null }> {
		const { graph, accountId } = await this.verifiedChannel(instance, clientId, "templates-read");
		const page = await managedTemplates(instance, accountId, graph, filters);
		const bindings = await loadTemplateVariableSources(instance, accountId, page.templates);
		return { ...page, templates: page.templates.map(template => {
			const variableSources = bindings.get(template.id);
			return variableSources ? { ...template, variableSources } : template;
		}) };
	}

	public async flows(instance: string, clientId: number) {
		const { graph, accountId } = await this.verifiedChannel(instance, clientId, "templates-read");
		return { flows: await graph.listPublishedFlows(accountId) };
	}

	public async createFlow(session: SessionData, clientId: number, input: unknown) {
		const form = buildFlow(input);
		const { graph, accountId, pricingOnly } = await this.verifiedChannel(session.instance, clientId, "templates-create");
		if (pricingOnly) throw unavailableChannel();
		return this.audit(session, "flow-publish", { clientId, accountId }, () => graph.publishFlow(accountId, form));
	}

	public async templateMedia(session: SessionData, clientId: number, media: TemplateMedia) {
		const { graph, accountId } = await this.verifiedChannel(session.instance, clientId, "templates-create");
		return this.audit(session, "template-media", { clientId, accountId }, async () => ({
			handle: await graph.uploadAsset(media, "template")
		}));
	}

	public async templateReplies(session: SessionData, clientId: number, id: unknown, input: unknown, save: boolean) {
		const version = replyVersion(id, input);
		const { graph, accountId, pricingOnly } = await this.verifiedChannel(session.instance, clientId, "templates-read");
		if (pricingOnly) throw unavailableChannel();
		const template = await graph.findAccountTemplate(accountId, version.id, version.name, version.language);
		if (!save) return editReplyRules(session.instance, clientId, accountId, template);
		return this.audit(session, "template-replies", { clientId, accountId, ...version }, () =>
			editReplyRules(session.instance, clientId, accountId, template, {
				userId: session.userId, rules: (input as Record<string, unknown>)["rules"]
			}));
	}

	public async templateAction(session: SessionData, clientId: number, input: ReturnType<typeof parseTemplateAction>,
		apply: boolean, authorization?: string) {
		const { instance } = session;
		const { graph, accountId, pricingOnly, local } = await this.verifiedChannel(instance, clientId, "templates-read");
		const channels = await this.db.wppClient.findMany({
			where: { instance, type: "WABA", WABAAccountId: accountId },
			select: { id: true, name: true, phone: true }, orderBy: { id: "asc" }
		});
		if (pricingOnly) channels.push({ id: clientId, name: local.name, phone: local.phone });
		if (!channels.some(channel => channel.id === clientId)) throw unavailableChannel();
		const account = { graph, accountId, channels, pricingOnly };
		if (!apply) return templateImpact(session, account, input, authorization);
		return this.audit(session, `template-${input.action}`, {
			accountId, clientId, templateId: input.templateId, templateName: input.name,
			language: input.language, acceptedPossibleUsage: input.acceptPossible
		}, async () => {
			await applyTemplateAction(session, account, input, authorization);
			return { success: true };
		});
	}

	public async createTemplate(session: SessionData, clientId: number, input: MetaTemplateCreateInput): Promise<ManagedMetaTemplate> {
		const { graph, accountId } = await this.verifiedChannel(session.instance, clientId, "templates-create");
		return this.audit(session, "template-create", { accountId, clientId, templateName: input.name, language: input.language },
			async () => {
				const { variableSources, ...providerInput } = input;
				const flow = input.buttons?.find(button => button.type === "FLOW");
				if (flow && !(await graph.listPublishedFlows(accountId)).some(item => item.id === flow.flow_id)) {
					throw new MetaGraphError(409, "META_FLOW_UNAVAILABLE", "Selecione um formulário publicado nesta conta.");
				}
				const template = await graph.createTemplate(accountId, providerInput);
				if (!variableSources?.length) return template;
				const saved = await saveTemplateVariableSources(session.instance, accountId, template.id, template.body, variableSources);
				return saved ? { ...template, variableSources } : { ...template, variableSourcesSaved: false as const };
			});
	}

	public async getProfile(instance: string, clientId: number) {
		const { graph, phoneId } = await this.verifiedChannel(instance, clientId);
		return graph.getProfile(phoneId);
	}

	public async updateProfile(session: SessionData, clientId: number, input: MetaProfilePatch) {
		const { graph, accountId, phoneId } = await this.verifiedChannel(session.instance, clientId);
		return this.audit(session, "profile-update", { accountId, clientId, phoneId, fields: Object.keys(input) },
			() => graph.updateProfile(phoneId, input));
	}

	public async updatePhoto(session: SessionData, clientId: number, input: MetaPhoto) {
		const { graph, accountId, phoneId } = await this.verifiedChannel(session.instance, clientId);
		return this.audit(session, "photo-update", { accountId, clientId, phoneId }, () => graph.updatePhoto(phoneId, input));
	}

	private async audit<T>(session: SessionData, action: string, metadata: object, run: () => Promise<T>): Promise<T> {
		const log = new ProcessingLogger(session.instance, `meta-management-${action}`, randomUUID(), { actorUserId: session.userId, ...metadata });
		try {
			const result = await run();
			log.success({ outcome: "confirmed" });
			return result;
		} catch (error) {
			if (error instanceof MetaGraphError && error.code === "META_REFRESH_REQUIRED") {
				log.success({ outcome: "accepted_refresh_required" });
			} else {
				const code = error instanceof MetaGraphError ? error.code : "META_MANAGEMENT_FAILED";
				const traceId = error instanceof MetaGraphError ? error.traceId : undefined;
				log.failed({
					outcome: code === "META_WRITE_UNCERTAIN" ? "uncertain" : "failed",
					code,
					...(traceId && /^[A-Za-z0-9_-]{1,100}$/.test(traceId) ? { traceId } : {})
				});
			}
			throw error;
		}
	}
}

export default new MetaManagementService();
