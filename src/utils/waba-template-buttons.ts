import { BadRequestError } from "@rgranatodutra/http-errors";
import type { TemplateVariables, WABAMessageTemplate } from "../types/whatsapp-api.types";

interface ButtonComponent {
	type: "button";
	sub_type: "quick_reply" | "url" | "flow";
	index: string;
	parameters: Array<{ type: "payload"; payload: string } | { type: "text"; text: string } | { type: "action"; action: { flow_token: string } }>;
}

export function parseUrlValues(value: unknown): Record<string, string> {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new BadRequestError("Informe os valores dos links por índice de botão.");
	}
	const parsed: Record<string, string> = {};
	for (const [index, text] of Object.entries(value)) {
		if (!/^[0-9]$/.test(index) || typeof text !== "string" || !text.trim() || text.length > 2000) {
			throw new BadRequestError("Informe um valor válido para cada link dinâmico.");
		}
		parsed[index] = text.trim();
	}
	return parsed;
}

/** Static CTA buttons need no send parameters. Use the actual index, including other types. */
export function templateButtonComponents(
	template: Pick<WABAMessageTemplate, "components">,
	urlValues: unknown,
	quickReplies?: Record<number, string>,
	flowToken?: string,
): ButtonComponent[] {
	const variables = parseUrlValues(urlValues);
	const buttons = template.components.find(component => component.type === "BUTTONS")?.buttons ?? [];
	const components: ButtonComponent[] = [];
	for (const [position, button] of buttons.entries()) {
		const index = String(position);
		if (button.type === "FLOW" && quickReplies !== undefined) {
			if (!flowToken) throw new BadRequestError("O formulário precisa de um identificador de envio.");
			components.push({ type: "button", sub_type: "flow", index,
				parameters: [{ type: "action", action: { flow_token: flowToken } }] });
		}
		if (button.type === "QUICK_REPLY" && quickReplies !== undefined) {
			const payload = quickReplies[position];
			if (!payload) throw new BadRequestError("Não foi possível identificar a resposta rápida deste template.");
			components.push({ type: "button", sub_type: "quick_reply", index, parameters: [{ type: "payload", payload }] });
		}
		if (button.type !== "URL" || !button.url.includes("{{")) continue;
		const suffix = variables[index];
		if (!suffix) throw new BadRequestError(`Falta o valor do link “${button.text}”. Confira a variável configurada para o botão.`);
		const base = button.url.replace(/\{\{1\}\}$/, "");
		if (base.includes("{{") || suffix === "." || suffix === "..") {
			throw new BadRequestError("Confira o formato do link dinâmico do template.");
		}
		let encoded: string;
		try {
			encoded = encodeURIComponent(suffix);
			const url = new URL(base + encoded);
			if (!["http:", "https:"].includes(url.protocol) || url.origin !== new URL(base).origin || url.href.length > 2000) throw new Error();
		} catch {
			throw new BadRequestError(`Valor inválido para o link “${button.text}”.`);
		}
		delete variables[index];
		components.push({ type: "button", sub_type: "url", index, parameters: [{ type: "text", text: encoded }] });
	}
	if (Object.keys(variables).length) throw new BadRequestError("O valor informado não corresponde a um link dinâmico do template.");
	return components;
}

export function parseCardValues(value: unknown): NonNullable<TemplateVariables["cards"]> {
	if (!Array.isArray(value) || value.length < 2 || value.length > 10) {
		throw new BadRequestError("O carrossel precisa de 2 a 10 cartões.");
	}
	return Array.from(value, (card, index) => {
		if (typeof card?.mediaId !== "string" || !/^[1-9]\d{0,31}$/.test(card.mediaId)) {
			throw new BadRequestError(`Informe o ID da mídia de envio do cartão ${index + 1}.`);
		}
		const bodyValues: unknown = card.bodyValues ?? [];
		if (!Array.isArray(bodyValues) || bodyValues.length > 160 ||
			Array.from(bodyValues).some(value => typeof value !== "string" || !value.trim() || value.length > 1024)) {
			throw new BadRequestError(`Confira as variáveis do cartão ${index + 1}.`);
		}
		return { mediaId: card.mediaId as string, bodyValues: bodyValues as string[], urlValues: parseUrlValues(card.urlValues) };
	});
}

/** Approval header handles are not media IDs. Only the explicitly supplied, verified media can be used. */
export function templateCarouselComponents(
	template: WABAMessageTemplate, values: unknown, cardPayloads?: Record<number, Record<number, string>>
) {
	const carousel = template.components.find(component => component.type === "CAROUSEL");
	if (!carousel && values === undefined) return [];
	const inputs = parseCardValues(values);
	if (!carousel || inputs.length !== carousel.cards?.length) {
		throw new BadRequestError("Os cartões devem corresponder ao carrossel selecionado.");
	}
	const cards = carousel.cards.map((card, index) => {
		const header = card.components.find(item => item.type === "HEADER");
		const body = card.components.find(item => item.type === "BODY")?.text ?? "";
		const input = inputs[index]!;
		if (header?.format !== "IMAGE" && header?.format !== "VIDEO") {
			throw new BadRequestError(`Formato da mídia do cartão ${index + 1} indisponível.`);
		}
		const format = header.format === "IMAGE" ? "image" : "video";
		const positions = new Set(Array.from(body.matchAll(/\{\{([1-9]\d*)\}\}/g), match => Number(match[1])));
		if (positions.size !== input.bodyValues.length || [...positions].some(position => position > positions.size) ||
			body.replace(/\{\{[1-9]\d*\}\}/g, "").includes("{{")) {
			throw new BadRequestError(`Confira a quantidade e a ordem das variáveis do cartão ${index + 1}.`);
		}
		const components = [
			{ type: "header", parameters: [{ type: format, [format]: { id: input.mediaId } }] },
			...(positions.size ? [{ type: "body", parameters: input.bodyValues.map(text => ({ type: "text", text })) }] : []),
			...templateButtonComponents(card, input.urlValues, cardPayloads && (cardPayloads[index] ?? {}))
		];
		return { card_index: index, components };
	});
	return [{ type: "carousel", cards }];
}
