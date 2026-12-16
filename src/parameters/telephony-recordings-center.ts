export const TELEPHONY_RECORDINGS_CENTER_ACCESS = "feature_telephony_recordings_center_access";

export function telephonyRecordingsCenterEnabled(instance: string) {
	return Boolean(instance) && process.env["TELEPHONY_RECORDINGS_CENTRAL_INSTANCE"] === instance;
}
