import { describeTriageHours, inTriageHours, isTriageAgentId, normalizeAnswer, requestsHuman, type TriageDefinition, type TriageNode, type TriageSchedule } from "./definition";

export * from "./definition";

export interface TriageState {
	nodeId: string;
	answers: Record<string, string>;
	// Only decisions over published nodes are kept. Submitted values never become chat answers.
	flowInputs?: Record<string, string>;
	flowConditions?: Record<string, boolean>;
	invalidAttempts: number;
	status: "waiting" | "handed_off";
	deadline: string | null;
}
export type TriageEvent = { type: "start"; text?: string } | { type: "reply"; text: string } | { type: "timeout" };
export type TriageSimulationEvent = { type: "reply"; text: string; at?: string } | { type: "timeout"; at?: string };
export type TriageHandoffReason = "configured" | "invalid" | "timeout" | "requested";

export interface TriageTurn {
	state: TriageState;
	messages: string[];
	handoff: { sectorId: number; reason: TriageHandoffReason } | null;
	aiHandoff?: { agentId: number };
	visited: string[];
}

function prompt(node: TriageNode, schedule: TriageSchedule, now: Date): string {
	const text = node.text!.replaceAll("{{horario}}", () => describeTriageHours(schedule, now));
	if (node.type !== "menu") return text;
	const choices = node.options!.map((option, index) => `${index + 1}. ${option.label}`);
	return [text, "", ...choices].join("\n");
}

function selectOption(node: TriageNode, reply: string) {
	const answer = normalizeAnswer(reply);
	const options = node.options!;
	if (/^[1-9]\d*$/.test(answer)) return options[Number(answer) - 1];
	return options.find((option) => normalizeAnswer(option.label) === answer);
}

function applyFlowInputs(definition: TriageDefinition, state: TriageState, fields: Record<string, string>) {
	for (const node of definition.nodes) {
		if (node.type !== "question" && node.type !== "menu") continue;
		if (!node.answerKey || !/^flow_[A-Za-z][\w-]{0,58}$/.test(node.answerKey)) continue;
		const key = node.answerKey.slice(5);
		if (!Object.hasOwn(fields, key)) continue;
		const raw = fields[key];
		if (typeof raw !== "string" || !raw.trim() || raw.length > 1000) continue;
		const option = node.type === "menu" ? selectOption(node, raw.trim()) : null;
		const next = node.type === "menu" ? option?.next : node.next;
		if (!next) continue;
		(state.flowInputs ??= {})[node.id] = next;
		for (const condition of definition.nodes) {
			if (condition.type === "condition" && condition.answerKey === node.answerKey) {
				(state.flowConditions ??= {})[condition.id] = normalizeAnswer(option?.label ?? raw) === normalizeAnswer(condition.equals!);
			}
		}
	}
}

/** Runs one event against an immutable, validated revision. Performs no I/O. */
export function advanceTriage(definition: TriageDefinition, previous: TriageState | null, event: TriageEvent, now: Date,
	flowFields?: Record<string, string>): TriageTurn {
	if (!Number.isFinite(now.getTime())) throw new Error("Informe a data do evento.");
	const state: TriageState = previous ? { ...previous, answers: { ...previous.answers } } :
		{ nodeId: definition.entry, answers: {}, invalidAttempts: 0, status: "waiting", deadline: null };
	if (!previous && event.type === "start" && flowFields) applyFlowInputs(definition, state, flowFields);
	if (previous?.flowInputs) state.flowInputs = { ...previous.flowInputs };
	const turn: TriageTurn = { state, messages: [], handoff: null, visited: [] };
	const finish = (reason: TriageHandoffReason, sectorId: number | null | undefined): TriageTurn => {
		if (!sectorId) throw new Error("O destino do encaminhamento está ausente.");
		state.status = "handed_off";
		state.deadline = null;
		turn.handoff = { sectorId, reason };
		return turn;
	};
	if (previous?.status === "handed_off" || (previous && event.type === "start")) return turn;
	if (!previous && event.type !== "start") throw new Error("Inicie a conversa antes de enviar um evento.");
	const expires = () => new Date(now.getTime() + definition.timeoutMinutes * 60_000).toISOString();
	const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
	if (previous && previous.deadline && now.getTime() >= Date.parse(previous.deadline)) {
		return finish("timeout", definition.fallbackSectorId);
	}
	if (event.type === "timeout") return turn;
	if (event.text !== undefined && requestsHuman(event.text)) return finish("requested", definition.fallbackSectorId);
	if (event.type === "reply") {
		const waiting = nodes.get(state.nodeId);
		if (!waiting || (waiting.type !== "question" && waiting.type !== "menu")) throw new Error("Etapa de resposta inválida.");
		turn.visited.push(waiting.id);
		const answer = event.text.trim();
		const choice = waiting.type === "menu" ? selectOption(waiting, answer) : undefined;
		const valid = waiting.type === "menu" ? Boolean(choice) : answer.length > 0 && answer.length <= 1000;
		if (!valid) {
			if (++state.invalidAttempts >= definition.maxInvalid) return finish("invalid", definition.fallbackSectorId);
			const retry = waiting.type === "menu" ? "Responda com o número ou o nome de uma das opções." :
				"Responda com um texto de até 1.000 caracteres.";
			turn.messages.push(`${retry}\n\n${prompt(waiting, definition.schedule, now)}`);
			state.deadline = expires();
			return turn;
		}
		state.answers[waiting.answerKey || waiting.id] = choice?.label ?? answer;
		state.nodeId = choice?.next ?? waiting.next!;
		state.invalidAttempts = 0;
	}
	const traversed = new Set<string>();
	while (!traversed.has(state.nodeId)) {
		traversed.add(state.nodeId);
		const node = nodes.get(state.nodeId);
		if (!node) throw new Error("A revisão contém uma ligação inválida.");
		turn.visited.push(node.id);
		switch (node.type) {
			case "message":
				turn.messages.push(prompt(node, definition.schedule, now));
				state.nodeId = node.next!;
				break;
			case "menu":
			case "question":
				if (state.flowInputs && Object.hasOwn(state.flowInputs, node.id)) {
					state.nodeId = state.flowInputs[node.id]!;
					delete state.flowInputs[node.id];
					// A loop must wait for a fresh answer when returning to this question.
					traversed.clear();
					break;
				}
				turn.messages.push(prompt(node, definition.schedule, now));
				state.deadline = expires();
				return turn;
			case "condition": {
				const answer = state.answers[node.answerKey!];
				const matches = typeof answer === "string" ? normalizeAnswer(answer) === normalizeAnswer(node.equals!)
					: state.flowConditions?.[node.id] === true;
				state.nodeId = matches ? node.yes! : node.no!;
				break;
			}
			case "hours":
				state.nodeId = inTriageHours(definition.schedule, now) ? node.yes! : node.no!;
				break;
			case "handoff":
				if (node.text?.trim()) turn.messages.push(prompt(node, definition.schedule, now));
				return finish("configured", node.sectorId);
			case "ai_agent":
				if (!isTriageAgentId(node.agentId)) throw new Error("O agente de IA do encaminhamento está ausente.");
				state.status = "handed_off";
				state.deadline = null;
				turn.aiHandoff = { agentId: node.agentId };
				return turn;
		}
	}
	throw new Error("A revisão contém um ciclo de etapas automáticas.");
}

export function summarizeTriageAnswers(definition: TriageDefinition, state: TriageState): { label: string; value: string }[] {
	const fields = new Map(definition.nodes.filter((node) => node.type === "question" || node.type === "menu")
		.map((node) => [node.answerKey || node.id, node.title]));
	return Object.entries(state.answers).flatMap(([key, value]) => {
		const label = fields.get(key);
		return label ? [{ label, value }] : [];
	});
}

export function simulateTriage(definition: TriageDefinition, events: readonly TriageSimulationEvent[], startTime: Date): TriageTurn[] {
	if (!Array.isArray(events) || events.length > 100) throw new Error("Simule até 100 eventos por conversa.");
	let time = startTime;
	let turn = advanceTriage(definition, null, { type: "start" }, time);
	const turns = [turn];
	for (const event of events) {
		if (turn.aiHandoff) break;
		if (!event || (event.type !== "timeout" && (event.type !== "reply" || typeof event.text !== "string"))) {
			throw new Error("O evento de simulação é inválido.");
		}
		let at = time;
		if (event.at !== undefined) {
			if (typeof event.at !== "string" || !/(Z|[+-]\d{2}:\d{2})$/i.test(event.at)) throw new Error("Informe uma data de simulação com fuso horário.");
			at = new Date(event.at);
		} else if (event.type === "timeout" && turn.state.deadline) {
			at = new Date(turn.state.deadline);
		}
		if (!Number.isFinite(at.getTime()) || at < time) throw new Error("Os eventos da simulação devem estar em ordem cronológica.");
		time = at;
		turn = advanceTriage(definition, turn.state, event, time);
		turns.push(turn);
	}
	return turns;
}
