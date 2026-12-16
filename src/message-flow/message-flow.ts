import ProcessingLogger from "../utils/processing-logger";

import { WppContact, WppMessage } from "@prisma/client";
import { applyFlowAiAgentId, FLOW_AI_AGENT_CONTEXT_KEY } from "../utils/ai-agent-request";
import { BaseStep, ChatPayload, FLOW_ACTIONS, FLOW_HTTP_LOOKUP, FlowActions, StepContext, StepResult } from "./base/base.step";
import StartBotStep from "./steps/start-bot.step";
import type { FlowHttpLookup } from "./http-lookup-config";

type FlowLogger = Pick<ProcessingLogger, "log" | "failed">;

export interface FlowObserver {
	beforeStep(stepNumber: number): void;
	afterStep(stepNumber: number, result: StepResult): void;
}

export default class MessageFlow {
	constructor(private readonly observer?: FlowObserver, private readonly lookupHttp?: FlowHttpLookup) {}

	private steps: Map<number, BaseStep> = new Map(); // Map<stepNumber, BaseStep>
	private activeFlows: Map<number, Promise<ChatPayload>> = new Map();

	public hasStartBot(): boolean {
		return Array.from(this.steps.values()).some(step => step instanceof StartBotStep);
	}

	public async getChatPayload(logger: FlowLogger, contact: WppContact, message: WppMessage, actions?: FlowActions,
		options?: { allowHttpLookup: boolean }): Promise<ChatPayload> {
		logger.log("╔═══════════════════════════════════════════════════════════");
		logger.log("║ INICIANDO PROCESSAMENTO DE FLUXO");
		logger.log(`║ Contato: ${contact.name || contact.phone} (ID: ${contact.id})`);
		logger.log(`║ Steps disponíveis: ${this.steps.size} [${Array.from(this.steps.keys()).join(', ')}]`);
		logger.log("╚═══════════════════════════════════════════════════════════");

		// Each triggering event owns its atomic start, even when two messages arrive for the same contact.
		const lookupHttp = options?.allowHttpLookup === false ? undefined : this.lookupHttp;
		if (actions || options?.allowHttpLookup === false) return this.processFlow(logger, contact, message, actions, lookupHttp);
		const ongoingFlow = this.getOngoingFlow(contact.id);
		if (ongoingFlow) {
			logger.log(`⚠ Fluxo já em andamento para contato ${contact.id}. Aguardando conclusão...`);
			return ongoingFlow;
		}

		const newFlow = this.processFlow(logger, contact, message, undefined, lookupHttp);
		this.activeFlows.set(contact.id, newFlow);

		try {
			const chat = await newFlow;
			return chat;
		} finally {
			this.activeFlows.delete(contact.id);
		}
	}

	private getOngoingFlow(contactId: number) {
		if (this.activeFlows.has(contactId)) {
			return this.activeFlows.get(contactId)!;
		}

		return null;
	}

	private async processFlow(logger: FlowLogger, contact: WppContact, message: WppMessage, actions: FlowActions | undefined,
		lookupHttp: FlowHttpLookup | undefined): Promise<ChatPayload> {
		try {
			let currentStepNumber = 1; // Começa sempre na etapa #1
			let httpDeadline: AbortSignal | undefined;
			let context: StepContext = { logger, contact, message, ...(actions && { [FLOW_ACTIONS]: actions }) };
			if (lookupHttp) {
				context[FLOW_HTTP_LOOKUP] = (step, integration, parameters) => {
					httpDeadline ??= AbortSignal.timeout(5000);
					if (httpDeadline.aborted) throw Error("FLOW_HTTP_LOOKUP_BUDGET_EXHAUSTED");
					return lookupHttp(step, integration, parameters, httpDeadline);
				};
			}
			let iterationCount = 0;
			const maxIterations = 50; // Proteção contra loops infinitos

			while (true) {
				iterationCount++;

				if (iterationCount > maxIterations) {
					throw new Error(`Fluxo excedeu máximo de ${maxIterations} iterações. Possível loop infinito.`);
				}

				const step = this.getStep(currentStepNumber, logger);
				this.observer?.beforeStep(currentStepNumber);
				const result = await this.executeStep(step, context);
				this.observer?.afterStep(currentStepNumber, result);

				if (result.isFinal) {
					logger.log("╔═══════════════════════════════════════════════════════════");
					logger.log(`║ ✓ FLUXO FINALIZADO (${iterationCount} steps executados)`);
					logger.log("╚═══════════════════════════════════════════════════════════");
					// Agente escolhido por um step AI_AGENT anterior (fica no contexto, não no chatData do step final).
					const chatData = applyFlowAiAgentId(result.chatData || null, context[FLOW_AI_AGENT_CONTEXT_KEY]);
					return this.validateChat(chatData, logger);
				}

				context = { ...context, ...result.context };
				currentStepNumber = this.getNextStepNumber(result, currentStepNumber);
			}
		} catch (error) {
			logger.log("╔═══════════════════════════════════════════════════════════");
			logger.log("║ ✗ ERRO NO PROCESSAMENTO DO FLUXO");
			logger.log("╚═══════════════════════════════════════════════════════════");
			logger.log("Erro:", error);
			logger.failed(error);
			throw error;
		}
	}

	private getStep(stepNumber: number, logger: FlowLogger): BaseStep {
		logger.log(`[MessageFlow] Buscando etapa #${stepNumber} no mapa de etapas`);
		const step = this.steps.get(stepNumber);
		if (!step) {
			const availableSteps = Array.from(this.steps.keys()).join(', ');
			logger.log(`[MessageFlow] Etapas disponíveis: [${availableSteps}]`);
			const err = new Error(`Etapa #${stepNumber} não encontrada no fluxo.`);
			logger.log(`Erro: ${err.message}`);
			logger.failed(err);
			throw err;
		}
		logger.log(`[MessageFlow] Etapa #${stepNumber} encontrada: ${step.constructor.name}`);
		return step;
	}

	private async executeStep(step: BaseStep, context: StepContext) {
		context.logger.log(`Executando a lógica da etapa #${step.stepNumber}.`);
		return step.run(context);
	}

	private validateChat(chatPayload: ChatPayload | null, logger: FlowLogger): ChatPayload {
		if (!chatPayload) {
			throw new Error("Nenhum chat foi retornado pelo fluxo de etapas.");
		}
		logger.log("Processamento do fluxo de etapas concluído com sucesso.");
		return chatPayload;
	}

	private getNextStepNumber(result: StepResult, currentStepNumber: number): number {
		if (!result.nextStepNumber) {
			throw new Error(`A etapa #${currentStepNumber} não retornou um próximo passo nem um resultado final.`);
		}

		return result.nextStepNumber;
	}

	public addStep(step: BaseStep): void {
		if (this.steps.has(step.stepNumber)) {
			throw new Error(`Etapa #${step.stepNumber} já está registrada no fluxo de mensagens.`);
		}
		this.steps.set(step.stepNumber, step);
	}
}
