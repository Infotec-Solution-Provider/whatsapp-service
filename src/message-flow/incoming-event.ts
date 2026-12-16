import type { WppContact, WppMessage } from "@prisma/client";

export const INCOMING_CALL_TYPE = "call_log:incoming";
export const INCOMING_CALL_OPENING_PREFIX = "call-incoming:v1:";
export type FlowEntryType = "message" | "call";

export function createFlowEntry(contact: WppContact, body: string, time: Date, entryType: FlowEntryType): WppMessage {
	return {
		id: 0, instance: contact.instance, contactId: contact.id, from: contact.whatsappId ?? contact.phone ?? "", to: "",
		body, type: entryType === "call" ? INCOMING_CALL_TYPE : "chat",
		chatId: null, clientId: null, isForwarded: false, isEdited: false, agentId: null,
		timestamp: String(Math.floor(time.getTime() / 1000)), sentAt: time, status: "RECEIVED", statusTimestamp: null,
		wwebjsId: null, wwebjsIdStanza: null, wabaId: null, gupshupId: null, gupshupRequestId: null, userId: null,
		quotedId: null, mentionMetadata: null, fileId: null, fileName: null, fileType: null, fileSize: null, billingCategory: null
	};
}
