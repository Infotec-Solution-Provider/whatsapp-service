import type { ParameterScope } from "./parameter-settings.target";
import { MONITOR_WAIT_CRITICAL_KEY, MONITOR_WAIT_DEFAULTS, MONITOR_WAIT_MAX_MINUTES, MONITOR_WAIT_WARNING_KEY } from "./monitor-wait-thresholds";

export interface ParameterSetting {
	key: string;
	label: string;
	description: string;
	group: string;
	type: "number" | "boolean";
	defaultValue: string | null;
	trueValue?: string;
	falseValue?: string;
	unit?: string;
	multiplier?: number;
	min?: number;
	max?: number;
	supportedScopes?: ParameterScope[];
}

export const whatsappParameterSettings: ParameterSetting[] = [
	{
		key: MONITOR_WAIT_WARNING_KEY,
		label: "Espera amarela na monitoria",
		description: "Minutos sem resposta do atendente para destacar a espera em amarelo. Padrão: 30 minutos. Deve ser menor que o limite vermelho.",
		group: "Monitoria",
		type: "number",
		defaultValue: String(MONITOR_WAIT_DEFAULTS[MONITOR_WAIT_WARNING_KEY]),
		unit: "minutos",
		min: 1,
		max: MONITOR_WAIT_MAX_MINUTES,
		supportedScopes: ["INSTANCE", "SECTOR", "USER"]
	},
	{
		key: MONITOR_WAIT_CRITICAL_KEY,
		label: "Espera vermelha na monitoria",
		description: "Minutos sem resposta do atendente para destacar a espera em vermelho. Padrão: 1440 minutos (24 horas). Deve ser maior que o limite amarelo.",
		group: "Monitoria",
		type: "number",
		defaultValue: String(MONITOR_WAIT_DEFAULTS[MONITOR_WAIT_CRITICAL_KEY]),
		unit: "minutos",
		min: 1,
		max: MONITOR_WAIT_MAX_MINUTES,
		supportedScopes: ["INSTANCE", "SECTOR", "USER"]
	},
	{
		key: "feature_sip_config_enabled",
		label: "Configuração SIP",
		description: "Disponibiliza a configuração SIP para administradores. O discador e a telefonia dos operadores têm controles próprios.",
		group: "Telefonia",
		type: "boolean",
		defaultValue: "false",
		trueValue: "true",
		falseValue: "false",
		supportedScopes: ["INSTANCE", "SECTOR", "USER"]
	}
];
