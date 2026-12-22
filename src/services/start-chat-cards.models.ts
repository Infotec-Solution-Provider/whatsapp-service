export const startChatCardModels = [
	"team", "compact", "agenda", "profile", "timeline", "channels", "purchases", "message", "portfolio", "details"
] as const;

export type StartChatCardModel = typeof startChatCardModels[number];
