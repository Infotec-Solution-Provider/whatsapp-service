import { MetaGraphError, type MetaPhoto } from "./meta-management.graph";
import { parseMetaPhoto } from "./meta-management.validation";

type FormInput = { key: string; label: string; kind: "text" | "number" | "email" | "phone" | "textarea"; required: boolean };
type FormScreen = { title: string; fields: FormInput[] };

function fail(message: string): never {
	throw new MetaGraphError(400, "META_INVALID_FLOW", message);
}

const labels = ["INICIO", "SEGUNDA", "TERCEIRA", "QUARTA", "QUINTA", "SEXTA"];
const types = new Set(["text", "number", "email", "phone", "textarea"]);

export function buildFlow(value: unknown) {
	const input = (value ?? {}) as { name: string; screens: FormScreen[]; category: string };
	const { screens, category } = input;
	if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 100 ||
		!["APPOINTMENT_BOOKING", "LEAD_GENERATION", "CONTACT_US", "OTHER"].includes(category)) fail("Confira nome e categoria do formulário.");
	if (!Array.isArray(screens) || screens.length < 1 || screens.length > labels.length) fail("Crie de uma a seis telas.");
	const payload: Record<string, string> = {};
	const documents = screens.map((screen, idx) => {
		if (typeof screen?.title !== "string" || !screen.title.trim() || screen.title.trim().length > 30 ||
			!Array.isArray(screen.fields) || screen.fields.length < 1 || screen.fields.length > 8) fail("Use título de até 30 caracteres e um a oito campos em cada tela.");
		const id = labels[idx]!;
		const terminal = idx === screens.length - 1;
		const children = screen.fields.map(field => {
			if (!field || typeof field.key !== "string" || !/^[a-z][a-z0-9_]{0,47}$/.test(field.key) ||
				field.key === "flow_token" || field.key === "prototype" || field.key in payload || typeof field.label !== "string" ||
				!field.label.trim() || field.label.trim().length > 20 || !types.has(field.kind) || typeof field.required !== "boolean") {
				fail("Confira as identificações únicas e os rótulos dos campos de até 20 caracteres.");
			}
			payload[field.key] = terminal ? "${form." + field.key + "}" : "${screen." + id + ".form." + field.key + "}";
			return {
				...(field.kind === "textarea" ? { type: "TextArea" } : { type: "TextInput", "input-type": field.kind }),
				name: field.key, label: field.label.trim(), required: field.required
			};
		});
		const footer = {
			type: "Footer", label: terminal ? "Enviar" : "Continuar",
			"on-click-action": terminal ? { name: "complete", payload } : { name: "navigate", next: { type: "screen", name: labels[idx + 1] }, payload: {} }
		};
		return { id, title: screen.title.trim(), terminal,
			layout: { type: "SingleColumnLayout", children: [{ type: "Form", name: "form", children: [...children, footer] }] } };
	});
	return { name: input.name.trim(), categories: [category], flow_json: JSON.stringify({ version: "7.1", screens: documents }) };
}

export const MAX_TEMPLATE_MEDIA = 16 * 1024 * 1024;
export type TemplateMedia = MetaPhoto | { bytes: Buffer; contentType: "video/mp4" };

export function parseTemplateMedia(file?: { buffer: Buffer; mimetype: string }): TemplateMedia {
	if (file?.mimetype === "video/mp4") {
		if (file.buffer.length < 16 || file.buffer.length > MAX_TEMPLATE_MEDIA ||
			file.buffer.toString("ascii", 4, 8) !== "ftyp") fail("Envie um vídeo MP4 válido de até 16 MB.");
		return { bytes: file.buffer, contentType: "video/mp4" };
	}
	return parseMetaPhoto(file);
}
