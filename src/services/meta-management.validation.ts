import { isTemplateVariableSources, type MetaTemplateCreateInput } from "../utils/meta-template-variable-sources";
import { MetaGraphError, MetaPhoto, MetaProfilePatch, MetaTemplateFilters, type MetaButton } from "./meta-management.graph";

export const META_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const VERTICALS = new Set([
	"OTHER", "AUTO", "BEAUTY", "APPAREL", "EDU", "ENTERTAIN", "EVENT_PLAN", "FINANCE", "GROCERY", "GOVT",
	"HOTEL", "HEALTH", "NONPROFIT", "PROF_SERVICES", "RETAIL", "TRAVEL", "RESTAURANT"
]);
const PROFILE_TEXT_LIMITS = { about: 139, description: 256, email: 128, address: 256 } as const;

function invalid(message: string): never {
	throw new MetaGraphError(400, "META_INVALID_INPUT", message);
}

function object(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Informe os campos solicitados.");
	return value as Record<string, unknown>;
}

function requiredText(value: unknown, limit: number, message: string) {
	if (typeof value !== "string" || !value.trim() || [...value.trim()].length > limit) invalid(message);
	return value.trim();
}

function parseUrlButton(button: Record<string, unknown>, text: string): MetaButton {
	const url = requiredText(button["url"], 2000, "Informe um link com até 2.000 caracteres.");
	const dynamic = url.endsWith("{{1}}");
	const base = dynamic ? url.slice(0, -5) : url;
	if (!/^https?:\/\//i.test(base) || /[{}\\\s\u0000-\u001f]/.test(base) || !validWebsite(base)) {
		invalid("Use um endereço HTTP ou HTTPS e no máximo uma variável {{1}} no fim do link.");
	}
	if (!dynamic) {
		if (button["example"] !== undefined) invalid("Use um exemplo apenas em links com variável.");
		return { type: "URL", text, url };
	}
	// The value must never become part of the destination host or port.
	if (!/^https?:\/\/[^/?#]+[/?#]/i.test(base)) invalid("Informe um caminho ou uma consulta antes de {{1}}.");
	const example = requiredText(button["example"], 2000, "Informe um exemplo para a variável do link.");
	let encoded: string;
	try { encoded = encodeURIComponent(example); } catch { return invalid("Exemplo de link inválido."); }
	if ([...base].length + encoded.length > 2000) invalid("O link com o exemplo deve ter até 2.000 caracteres.");
	return { type: "URL", text, url, example };
}

export function parseTemplateButtons(value: unknown): MetaButton[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 10) invalid("Use até 10 botões no template.");
	let quick: boolean | undefined;
	let groups = 0, phones = 0, links = 0;
	return value.map((raw): MetaButton => {
		const button = object(raw);
		const type = button["type"];
		const text = requiredText(button["text"], 25, "Informe um texto com até 25 caracteres para cada botão.");
		if (/[\r\n]/.test(text)) invalid("Use uma única linha no texto do botão.");
		if (quick !== (type === "QUICK_REPLY")) groups++;
		quick = type === "QUICK_REPLY";
		if (groups > 2) invalid("Mantenha as respostas rápidas juntas, antes ou depois dos links e do telefone.");
		if (type === "QUICK_REPLY") return { type, text };
		if (type === "FLOW") {
			if (value.length !== 1) invalid("Use apenas o botão do formulário neste template.");
			const id = button["flow_id"];
			const action = button["flow_action"];
			if (typeof id !== "string" || !/^[1-9]\d{0,31}$/.test(id)) invalid("Selecione um formulário publicado.");
			if (action !== "navigate" && action !== "data_exchange") invalid("Escolha como abrir o formulário.");
			const screen = button["navigate_screen"] === undefined ? "" :
				requiredText(button["navigate_screen"], 256, "Informe a tela inicial.");
			if (screen && (action !== "navigate" || /\s/.test(screen))) invalid("Tela inicial inválida para esta ação.");
			return { type, text, flow_id: id, flow_action: action, ...(screen ? { navigate_screen: screen } : {}) };
		}
		if (type === "URL") {
			if (++links > 2) invalid("Use no máximo dois links.");
			return parseUrlButton(button, text);
		}
		if (type === "PHONE_NUMBER") {
			if (++phones > 1) invalid("Use apenas um botão de ligação.");
			const phone = requiredText(button["phone_number"], 40, "Informe o número de telefone.").replace(/[ ()-]/g, "");
			if (!/^\+?[1-9]\d{5,19}$/.test(phone) || phone.length > 20) invalid("Informe o telefone com o código do país e até 20 caracteres.");
			return { type, text, phone_number: phone };
		}
		return invalid("Tipo de botão inválido.");
	});
}

function parseTemplateCards(value: unknown, category: string, buttons: MetaButton[]) {
	if (value === undefined) return [];
	if (category !== "MARKETING" || buttons.length) invalid("Carrosséis são exclusivos de marketing e usam botões nos cartões.");
	if (!Array.isArray(value) || value.length < 2 || value.length > 10) invalid("Inclua de 2 a 10 cartões no carrossel.");
	let structure: string | undefined;
	return value.map((entry): NonNullable<MetaTemplateCreateInput["cards"]>[number] => {
		const card = object(entry);
		const format = card["format"];
		if (format !== "IMAGE" && format !== "VIDEO") invalid("Escolha imagem ou vídeo para os cartões.");
		const handle = requiredText(card["handle"], 4096, "Informe a referência da mídia de cada cartão.");
		if (/\s|:\/\//.test(handle) || /^data:/i.test(handle)) invalid("Use a referência de aprovação da Meta para a mídia.");
		const body = card["body"];
		if (typeof body !== "string" || [...body.trim()].length > 1024 || /[{}]{2}/.test(body)) {
			invalid("Use texto fixo de até 1.024 caracteres em cada cartão.");
		}
		const actions = parseTemplateButtons(card["buttons"]);
		if (actions.length > 2 || actions.some(action => action.type === "FLOW")) {
			invalid("Use até dois botões de resposta rápida, link ou ligação em cada cartão.");
		}
		const key = JSON.stringify([format, !!body.trim(), ...actions.map(action => action.type)]);
		if (structure && structure !== key) invalid("Os cartões devem usar o mesmo tipo de mídia, presença de texto e sequência de botões.");
		structure = key;
		return { format, handle, body: body.trim(), buttons: actions };
	});
}

export function parseMetaTemplateInput(value: unknown): MetaTemplateCreateInput {
	const input = object(value);
	const name = requiredText(input["name"], 512, "Informe um nome válido para o template.");
	if (!/^[a-z0-9_]+$/.test(name)) invalid("Use letras minúsculas, números e sublinhados no nome do template.");
	const language = input["language"];
	if (typeof language !== "string" || !LANGUAGE.test(language)) invalid("Selecione um idioma válido.");
	const category = input["category"];
	if (category !== "UTILITY" && category !== "MARKETING") invalid("Selecione uma categoria válida.");
	const body = requiredText(input["body"], 1024, "Informe o texto do template com até 1.024 caracteres.");
	const placeholders = [...body.matchAll(/\{\{([1-9]\d*)\}\}/g)];
	const withoutPlaceholders = body.replace(/\{\{[1-9]\d*\}\}/g, "");
	const positions = new Set(placeholders.map(([, number]) => Number(number)));
	if (/[{}]{2}/.test(withoutPlaceholders) || [...positions].some((position) => position > positions.size)) {
		invalid("Use variáveis posicionais em sequência, como {{1}} e {{2}}.");
	}
	const examples = input["examples"];
	if (!Array.isArray(examples) || examples.length !== positions.size) invalid("Preencha um exemplo para cada variável do template.");
	const variableSources = input["variableSources"];
	if (variableSources !== undefined && !isTemplateVariableSources(variableSources, positions.size)) {
		invalid("Selecione uma fonte válida para cada variável do template.");
	}
	const buttons = parseTemplateButtons(input["buttons"]);
	const cards = parseTemplateCards(input["cards"], category, buttons);
	return {
		name, language, category, body,
		...(buttons.length ? { buttons } : {}),
		...(cards.length ? { cards } : {}),
		examples: examples.map((example) => requiredText(example, 1024, "Preencha um exemplo válido para cada variável.")),
		...(variableSources !== undefined ? { variableSources } : {})
	};
}

export function parseMetaTemplateFilters(input: Record<string, unknown>): MetaTemplateFilters {
	const { after, language, status, view } = input;
	if (view !== undefined && view !== "active" && view !== "archived") invalid("Selecione uma lista de templates válida.");
	if (after !== undefined && (typeof after !== "string" || !after || after.length > 2048 || /\s/.test(after))) invalid("Cursor de paginação inválido.");
	if (language !== undefined && (typeof language !== "string" || !LANGUAGE.test(language))) invalid("Selecione um idioma válido.");
	if (status !== undefined && (typeof status !== "string" || !/^[A-Z_]{1,32}$/.test(status))) invalid("Selecione um status válido.");
	return {
		...(view === undefined ? {} : { view }),
		...(after === undefined ? {} : { after }),
		...(language === undefined ? {} : { language }),
		...(status === undefined ? {} : { status })
	};
}

export function parseTemplateAction(templateId: unknown, value: unknown) {
	const input = object(value);
	const action = input["action"];
	if (action !== "archive-local" && action !== "restore-local" && action !== "archive-meta"
		&& action !== "restore-meta" && action !== "delete") invalid("Selecione uma ação válida.");
	if (typeof templateId !== "string" || !/^[1-9]\d{0,31}$/.test(templateId)) invalid("Selecione uma versão válida.");
	const name = requiredText(input["name"], 512, "Informe o nome do template.");
	const language = requiredText(input["language"], 32, "Informe o idioma do template.");
	if (!/^[a-z0-9_]+$/.test(name) || !/^[a-zA-Z]{2,3}(?:_[a-zA-Z]{2,8})?$/.test(language)) invalid("Nome ou idioma inválido.");
	const confirmation = input["confirmation"];
	if (confirmation !== undefined && (typeof confirmation !== "string" || !/^[a-f0-9]{64}$/.test(confirmation))) invalid("Confirmação inválida.");
	return { action, templateId, name, language, confirmation, acceptPossible: input["acceptPossible"] === true } as const;
}

function validWebsite(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 256 || !/^https?:\/\//i.test(value) || /\s/.test(value)) return false;
	try {
		const url = new URL(value);
		return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
	} catch {
		return false;
	}
}

export function parseMetaProfilePatch(value: unknown): MetaProfilePatch {
	const input = object(value);
	const allowed = new Set([...Object.keys(PROFILE_TEXT_LIMITS), "websites", "vertical"]);
	if (Object.keys(input).length === 0 || Object.keys(input).some((field) => !allowed.has(field))) {
		invalid("Informe somente os campos editáveis do perfil comercial.");
	}
	const profile: MetaProfilePatch = {};
	for (const field of Object.keys(PROFILE_TEXT_LIMITS) as Array<keyof typeof PROFILE_TEXT_LIMITS>) {
		const fieldValue = input[field];
		if (fieldValue === undefined) continue;
		const text = fieldValue === null ? "" : fieldValue;
		if (typeof text !== "string" || [...text.trim()].length > PROFILE_TEXT_LIMITS[field]) invalid("Um dos campos do perfil excede o limite permitido.");
		profile[field] = text.trim();
	}
	if (profile.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) invalid("Informe um e-mail válido.");
	if ("websites" in input) {
		const sites = input["websites"];
		if (!Array.isArray(sites) || sites.length > 2 || !sites.every(validWebsite)) invalid("Informe até dois sites com endereço HTTP ou HTTPS válido.");
		profile.websites = sites;
	}
	if ("vertical" in input) {
		const vertical = input["vertical"];
		if (typeof vertical !== "string" || !VERTICALS.has(vertical)) invalid("Selecione uma categoria comercial válida.");
		profile.vertical = vertical;
	}
	return profile;
}

export function parseMetaPhoto(file: { buffer: Buffer; mimetype: string } | undefined): MetaPhoto {
	if (!file || file.buffer.length === 0 || file.buffer.length > META_PHOTO_MAX_BYTES) invalid("Envie uma imagem JPEG ou PNG de até 5 MB.");
	if (file.mimetype === "image/png" && file.buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		return { bytes: file.buffer, contentType: "image/png" };
	}
	if (file.mimetype === "image/jpeg" && file.buffer.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) {
		return { bytes: file.buffer, contentType: "image/jpeg" };
	}
	return invalid("Envie um arquivo de imagem JPEG ou PNG válido.");
}
