import { Prisma } from "@prisma/client";

export interface FlowField {
	path: string;
	label: string;
	type: string;
	optional?: boolean;
}

const labels = {
	WppContact: {
		id: "Código do contato",
		name: "Nome do contato",
		phone: "Telefone",
		whatsappId: "Identificador do contato no WhatsApp",
		customerId: "Código do cliente vinculado",
		instance: "Empresa do contato",
		isDeleted: "Contato excluído",
		isBlocked: "Contato bloqueado",
		isOnlyAdmin: "Contato exclusivo da supervisão",
		avatarUrl: "Endereço da foto do contato",
		createdAt: "Data de criação do contato",
		updatedAt: "Data de atualização do contato",
		lastOutOfHoursReplySentAt: "Última resposta fora do horário",
		conversationExpiration: "Expiração da janela de conversa"
	},
	WppMessage: {
		id: "Código da mensagem",
		instance: "Empresa da mensagem",
		wwebjsId: "Identificador da mensagem no WhatsApp Web",
		wwebjsIdStanza: "Identificador da mensagem no protocolo WhatsApp",
		wabaId: "Identificador da mensagem na Meta",
		gupshupId: "Identificador da mensagem na Gupshup",
		gupshupRequestId: "Identificador da solicitação na Gupshup",
		from: "Remetente",
		to: "Destinatário",
		type: "Tipo da mensagem ou ligação",
		quotedId: "Código da mensagem citada",
		chatId: "Código do atendimento",
		contactId: "Código do contato da mensagem",
		isForwarded: "Mensagem encaminhada",
		isEdited: "Mensagem editada",
		body: "Texto da mensagem",
		mentionMetadata: "Metadados de menções",
		timestamp: "Horário informado pelo canal",
		statusTimestamp: "Horário da situação da mensagem",
		sentAt: "Data de envio",
		status: "Situação da mensagem",
		fileId: "Código do arquivo",
		fileName: "Nome do arquivo",
		fileType: "Tipo do arquivo",
		fileSize: "Tamanho do arquivo",
		userId: "Código do operador",
		agentId: "Código do agente de IA",
		billingCategory: "Categoria de cobrança",
		clientId: "Código do canal"
	}
} satisfies Record<string, Record<string, string>>;

const scalarTypes: Record<string, string> = {
	String: "string", Boolean: "boolean", Int: "integer", BigInt: "integer", Float: "number",
	Decimal: "number", DateTime: "date", Json: "json", Bytes: "binary"
};

export const flowFieldCatalog: FlowField[] = [
	{ model: "WppContact", prefix: "contact" },
	{ model: "WppMessage", prefix: "message" }
].flatMap(({ model, prefix }) => {
	const modelFields = Prisma.dmmf.datamodel.models.find(candidate => candidate.name === model)?.fields ?? [];
	const modelLabels: Record<string, string> = labels[model as keyof typeof labels];
	return modelFields.filter(field => field.kind === "scalar" || field.kind === "enum").map(field => {
		const path = `${prefix}.${field.name}`;
		return {
			path,
			label: modelLabels[field.name] ?? path,
			type: field.isList ? "array" : field.kind === "enum" ? "string" : scalarTypes[field.type] ?? field.type,
			...(!field.isRequired && { optional: true })
		};
	});
});
