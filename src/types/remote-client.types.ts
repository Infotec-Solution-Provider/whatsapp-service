import type { MentionEntity } from "../utils/message-mention-metadata";

export type MessageStatus = "PENDING" | "SENT" | "RECEIVED" | "READ" | "DOWNLOADED" | "ERROR" | "REVOKED";
export type RemoteMessageJobStatus = "PENDING" | "PROCESSING" | "SENT" | "FAILED" | "UNKNOWN";

export interface RemoteMessageJobResponse {
	contractVersion: 1;
	jobId: string;
	idempotencyKey: string;
	status: RemoteMessageJobStatus;
	result: MessageDto | null;
	error: string | null;
	attempts: number;
	createdAt: string;
	updatedAt: string;
	confirmationStatus?: "NOT_APPLICABLE" | "VERIFYING" | "TIMED_OUT";
	confirmationDeadlineAt?: string | null;
	/** Reserved attempt identity for receipt correlation; it does not prove delivery. */
	providerMessageId?: string | null;
	created?: boolean;
	// Diagnostic fields added by newer wwebjs-api builds (contractVersion stays 1).
	// All optional: older builds omit them and unknown fields are ignored.
	firstAttemptAt?: string | null;
	lastAttemptAt?: string | null;
	nextAttemptAt?: string | null;
	processingStartedAt?: string | null;
	processedAt?: string | null;
	sendDurationMs?: number | null;
	sendSessionId?: string | null;
	sendLibrary?: "BAILEYS" | "ZAPO" | null;
	fallback?: boolean;
	/** Only meaningful when status === "FAILED". NOT_SENT means the provider provably never received it. */
	failureKind?: "NOT_SENT" | "ERROR" | null;
	retry?: RemoteMessageJobRetry | null;
}

export interface RemoteMessageJobRetry {
	reason: "CONNECTION_LOST";
	count: number;
	max: number;
	deadlineAt: string;
}

/** Diagnostic subset of a remote job response, validated field by field (tolerant reader). */
export interface RemoteMessageJobDiagnostics {
	firstAttemptAt: string | null;
	processedAt: string | null;
	sendDurationMs: number | null;
	sendSessionId: string | null;
	sendLibrary: "BAILEYS" | "ZAPO" | null;
	fallback: boolean | null;
	failureKind: "NOT_SENT" | "ERROR" | null;
}

export interface MessageIdentity {
	addressingMode: "pn" | "lid";
	phone: string | null;
	lid: string | null;
	phoneResolved: boolean;
}

export default interface MessageDto {
	instance: string;
	from: string;
	to: string;
	body: string;
	mentionEntities?: MentionEntity[];
	type: string;
	timestamp: string;
	sentAt: Date;
	status: MessageStatus;
	quotedId?: null | number | string;
	chatId?: null | number;
	contactId?: null | number;
	userId?: number;
	wwebjsId?: null | string;
	wwebjsIdStanza?: null | string;
	gupshupId?: null | string;
	wabaId?: null | string;
	fileId?: null | number;
	fileName?: null | string;
	fileType?: null | string;
	fileSize?: null | string;
	isForwarded?: false | boolean;
	isGroup: boolean;
	authorName?: null | string;
	contactName?: null | string;
	groupId?: null | string;
	sender?: MessageIdentity | null;
	recipient?: MessageIdentity | null;
	participant?: MessageIdentity | null;
	clientId: number | null;
	isEdit?: boolean;
	editedTargetMessageId?: string | null;
	editContentAvailable?: boolean;
	isEphemeral?: boolean;
	isViewOnce?: boolean;
}

export interface QRReceivedEvent {
	type: "qr-received";
	clientId: number;
	qr: string;
}

export interface AuthSuccessEvent {
	type: "auth-success";
	clientId: number;
	phoneNumber: string;
}

export interface AuthLogoutEvent {
	type: "auth-logout";
	clientId: number;
	reason?: string;
}

export type RemoteSessionOperationalState =
	| "STARTING"
	| "QR_PENDING"
	| "CONNECTING"
	| "CONNECTED"
	| "RECONNECTING"
	| "DISCONNECTED"
	| "LOGGED_OUT"
	| "ERROR";

export interface RemoteSessionOperation {
	id: string;
	type: "RESTART" | "RESET_AUTH";
	startedAt: string;
}

export interface RemoteSessionInfo {
	contractVersion: 1;
	sessionId: string;
	phone: string;
	status: "open" | "close" | "connecting";
	state: RemoteSessionOperationalState;
	processStartedAt: string;
	stateChangedAt: string;
	observedAt: string;
	lastActivityAt: string | null;
	connectedSince: string | null;
	lastConnectedAt: string | null;
	lastDisconnectedAt: string | null;
	lastDisconnectReason: string | null;
	reconnectAttempts: number;
	lastReconnectAt: string | null;
	qrGeneratedAt: string | null;
	currentOperation: RemoteSessionOperation | null;
}

export type RemoteAuthBatchStatus = "ACTIVE" | "COMPLETED" | "CANCELED" | "FAILED";
export type RemoteAuthItemStatus =
	| "WAITING"
	| "READY"
	| "ACTIVATING"
	| "QR_PENDING"
	| "CONNECTED"
	| "FAILED"
	| "CANCELED";

export interface RemoteAuthBatchItem {
	id: number;
	batchId: string;
	sessionId: string;
	clientId: number;
	instance: string;
	library: "BAILEYS" | "ZAPO" | "WHATSMEOW";
	role: "PRIMARY" | "SHADOW";
	position: number;
	status: RemoteAuthItemStatus;
	attempts: number;
	lastError: string | null;
	activatedAt: string | null;
	connectedAt: string | null;
	updatedAt: string;
}

export interface RemoteAuthBatch {
	id: string;
	groupId: string;
	groupName: string;
	expectedPhone: string;
	status: RemoteAuthBatchStatus;
	createdBy: string | null;
	createdAt: string;
	updatedAt: string;
	completedAt: string | null;
	items: RemoteAuthBatchItem[];
}

export interface RemoteSessionDirectoryItem {
	sessionId: string;
	clientId: number;
	instance: string;
	library: "BAILEYS" | "ZAPO" | "WHATSMEOW" | "SIMULATOR";
	monitorGroupId: string | null;
	monitorRole: "PRIMARY" | "SHADOW";
	authBatchId: string | null;
	authQueueStatus: "WAITING" | "READY" | "ACTIVATING" | "QR_PENDING" | "FAILED" | null;
	isDefault?: boolean;
	enabled?: boolean;
	available?: boolean;
	connectionState?: RemoteSessionOperationalState | null;
	enrollmentPending?: boolean;
}

export interface SessionStatusChangedEvent {
	type: "session-status-changed";
	clientId: number;
	sessionId: string;
	traceId: string;
	occurredAt: string;
	session: RemoteSessionInfo;
}

export interface MessageReceivedEvent {
	type: "message-received";
	clientId: number;
	message: MessageDto;
}

export interface MessageEditedEvent {
	type: "message-edited";
	clientId: number;
	message: MessageDto;
}

export interface MessageReactionEvent {
	type: "message-reaction";
	clientId: number;
	targetMessageId: string;
	reaction: string;
	removed: boolean;
	isGroup: boolean;
	groupId: string | null;
	actorId?: string;
	fromMe?: boolean;
	timestamp?: number;
	reactionId?: string;
}

export interface MessageRevokedEvent {
	type: "message-revoked";
	clientId: number;
	targetMessageId: string;
	isGroup: boolean;
	groupId: string | null;
}

export interface MessageStatusReceivedEvent {
	type: "message-status-received";
	clientId: number;
	messageId: string;
	status: string;
	timestamp: number;
}

export type RemoteClientEvent =
	| QRReceivedEvent
	| AuthSuccessEvent
	| AuthLogoutEvent
	| SessionStatusChangedEvent
	| MessageReceivedEvent
	| MessageEditedEvent
	| MessageReactionEvent
	| MessageRevokedEvent
	| MessageStatusReceivedEvent;
