export const MONITOR_WAIT_WARNING_KEY = "monitor:wait_warning_minutes";
export const MONITOR_WAIT_CRITICAL_KEY = "monitor:wait_critical_minutes";
export const MONITOR_WAIT_DEFAULTS = {
	[MONITOR_WAIT_WARNING_KEY]: 30,
	[MONITOR_WAIT_CRITICAL_KEY]: 1440
} as const;
export const MONITOR_WAIT_MAX_MINUTES = 525600;

export function isMonitorWaitThreshold(key: string): boolean {
	return key === MONITOR_WAIT_WARNING_KEY || key === MONITOR_WAIT_CRITICAL_KEY;
}

function waitThresholdMinutes(value: unknown): number | null {
	if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return null;
	const minutes = Number(value);
	return Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= MONITOR_WAIT_MAX_MINUTES ? minutes : null;
}

export function resolveMonitorCriticalMinutes(values: Record<string, string | undefined>): number {
	const read = (key: keyof typeof MONITOR_WAIT_DEFAULTS) => {
		const value = values[key];
		return value == null ? MONITOR_WAIT_DEFAULTS[key] : waitThresholdMinutes(value.trim());
	};
	const warning = read(MONITOR_WAIT_WARNING_KEY), critical = read(MONITOR_WAIT_CRITICAL_KEY);
	return warning !== null && critical !== null && critical > warning ? critical : MONITOR_WAIT_DEFAULTS[MONITOR_WAIT_CRITICAL_KEY];
}

/** The caller supplies effective values after its ordinary scope inheritance. */
export function monitorWaitThresholdsError(values: Record<string, unknown>): string | null {
	const read = (key: keyof typeof MONITOR_WAIT_DEFAULTS) => waitThresholdMinutes(values[key] ?? MONITOR_WAIT_DEFAULTS[key]);
	const warning = read(MONITOR_WAIT_WARNING_KEY), critical = read(MONITOR_WAIT_CRITICAL_KEY);
	if (warning === null || critical === null)
		return `Os limites de espera devem ser números inteiros de 1 a ${MONITOR_WAIT_MAX_MINUTES} minutos.`;
	return critical > warning ? null : "O limite vermelho de espera deve ser maior que o limite amarelo.";
}
