import type { Request, Response } from "express";
import { BadRequestError } from "@rgranatodutra/http-errors";
import { listLocalArchivesByName } from "../services/meta-template-archive.service";
import { selectableWabaTemplates } from "../services/meta-template-selection.service";
import database from "../services/prisma.service";

function parseChannel(input: unknown): number | null {
	if (input === undefined) return null;
	if (typeof input !== "string" || !/^[1-9]\d{0,9}$/.test(input) || Number(input) > 2147483647) {
		throw new BadRequestError("Canal inválido.");
	}
	return Number(input);
}

// Resolve only server-derived scopes. The user session always supplies the tenant.
// An unrestricted trigger can run on any account. Never return the archive catalog.
export async function templateAvailability(req: Request, res: Response) {
	const { instance } = req.session;
	const { name, language, channelId, templateId, savedId } = req.query;
	if (typeof name !== "string" || !name.trim() || name.length > 512 ||
		(language !== undefined && (typeof language !== "string" || language.length > 32))) {
		throw new BadRequestError("Informe o nome e o idioma do template.");
	}
	const id = parseChannel(channelId);
	if (savedId !== undefined && (typeof savedId !== "string" || !/^[1-9]\d{0,31}$/.test(savedId) || id || templateId)) {
		throw new BadRequestError("Versão salva inválida.");
	}
	if (templateId !== undefined && (typeof templateId !== "string" || !/^[a-zA-Z0-9_-]{1,191}$/.test(templateId) ||
		!id || !language)) throw new BadRequestError("Informe o canal e a versão selecionada.");
	res.set("Cache-Control", "no-store");
	const matches = await listLocalArchivesByName(instance, name.trim(), language?.trim() || null);
	let archived = savedId ? matches.some(row => row.templateId === savedId) : matches.length > 0;
	if (id && (archived || templateId)) {
		const channel = await database.wppClient.findFirst({
			where: { instance, id }, select: { id: true, type: true, WABAAccountId: true, WABAToken: true, isActive: true }
		});
		if (!channel || (channel.type === "WABA" && !channel.WABAAccountId)) {
			throw new BadRequestError("Não foi possível identificar a conta do canal selecionado.");
		}
		archived = channel.type === "WABA" && matches.some(row => row.accountId === channel.WABAAccountId);
		// On a new agent binding validate the selected ID using the channel's
		// own catalog. A deleted version can be replaced under the same name.
		if (templateId && channel?.type === "GUPSHUP" && channel.isActive) {
			// Gupshup keeps its existing name/language contract. Do not accept
			// the client-supplied provider as proof: verify the native catalog.
			const whatsapp = (require("../services/whatsapp.service") as typeof import("../services/whatsapp.service")).default;
			const templates = await whatsapp.getTemplates(channel.id, instance);
			const found = templates.some(item => item.source === "gupshup" && item.id === templateId &&
				item.name === name.trim() && item.language === language);
			res.json({ instance, archived: false, provider: "GUPSHUP", templateId, unavailable: !found });
			return;
		}
		if (channel.type === "WABA" && channel.WABAAccountId &&
			channel.WABAToken && channel.isActive && (templateId || archived)) {
			if (templateId && matches.some(row => row.templateId === templateId && row.accountId === channel.WABAAccountId)) {
				res.json({ instance, archived: true });
				return;
			}
			const templates = await selectableWabaTemplates(instance, channel.WABAAccountId, channel.WABAToken, "manual", name.trim());
			const version = templates.find(item => (!language || item.language === language) && (!templateId || item.raw.id === templateId));
			if (templateId) {
				res.json(version ? { instance, archived: false, accountId: channel.WABAAccountId, templateId: version.raw.id }
					: { instance, archived: false, unavailable: true });
				return;
			}
			if (version) archived = false;
		}
	}
	res.json({ instance, archived, ...(templateId && { unavailable: true }) });
}
