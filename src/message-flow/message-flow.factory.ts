import prismaService from "../services/prisma.service";
import { inboundFlowFingerprint } from "../services/inbound-flow-installation";
import { flowHttpIntegrations } from "../services/message-flow-http-integrations";
import { isHttpLookupStep, type FlowHttpLookup } from "./http-lookup-config";
import { BaseStep } from "./base/base.step";
import MessageFlow from "./message-flow";
import { StepRegistry } from "./step-registry";
import { assertFlowDefinition, DEFAULT_MESSAGE_FLOW_STEPS } from "./flow-definition";

export default class MessageFlowFactory {
	/**
	 * Cria uma instância de step usando o StepRegistry.
	 */
	private static createStep(
		type: string,
		instance: string,
		sectorId: number,
		stepNumber: number,
		nextStepNumber?: number,
		config?: Record<string, any>,
		fallbackStepNumber?: number,
		connections?: Record<string, any>
	): BaseStep {
		const stepConfig: any = {
			stepNumber,
			instance,
			sectorId,
			config: config || {},
			connections: connections || {}
		};

		if (nextStepNumber !== undefined) {
			stepConfig.nextStepNumber = nextStepNumber;
		}
		if (fallbackStepNumber !== undefined) {
			stepConfig.fallbackStepNumber = fallbackStepNumber;
		}

		try {
			const step = StepRegistry.create(type, stepConfig);
			return step;
		} catch (error: any) {
			throw error;
		}
	}

	public static createDefaultMessageFlow(instance: string, sectorId: number): MessageFlow {
		const messageFlow = new MessageFlow();

		for (const stepConfig of DEFAULT_MESSAGE_FLOW_STEPS) {
			const step = this.createStep(
				stepConfig.type,
				instance,
				sectorId,
				stepConfig.stepNumber,
				stepConfig.nextStepId ?? undefined
			);
			messageFlow.addStep(step);
		}
		return messageFlow;
	}

	public static async createMessageFlow(instance: string, sectorId: number): Promise<MessageFlow> {
		try {
			const flow = await prismaService.wppMessageFlow.findUnique({
				where: {
					instance_sectorId: {
						instance,
						sectorId
					}
				},
				include: {
					WppMessageFlowStep: true
				}
			});

			if (!flow) {
				return this.createDefaultMessageFlow(instance, sectorId);
			}
			assertFlowDefinition(flow.WppMessageFlowStep);

			let lookupHttp: FlowHttpLookup | undefined;
			if (flow.WppMessageFlowStep.some(step => step.enabled && isHttpLookupStep(step))) {
				const publication = await prismaService.messageFlowPublication.findUnique({
					where: { instance_sectorId: { instance, sectorId } }, select: { fingerprint: true }
				});
				if (publication?.fingerprint === inboundFlowFingerprint(flow)) {
					lookupHttp = (_step, integrationId, parameters, signal) => flowHttpIntegrations.lookup(instance, integrationId, parameters, signal);
				}
			}
			const messageFlow = new MessageFlow(undefined, lookupHttp);
			// Ordena os steps por stepNumber para garantir a ordem correta
			const sortedSteps = flow.WppMessageFlowStep.filter((step) => step.enabled !== false).sort((a, b) => a.stepNumber - b.stepNumber);

			for (const step of sortedSteps) {
				// Usa os valores do banco de dados para next e fallback
				const stepConfig: any = {
					stepNumber: step.stepNumber,
					instance,
					sectorId,
					config: MessageFlowFactory.getValidatedStepConfig(step.config),
					connections: step.connections || {}
				};

				// Adiciona nextStepNumber se definido no banco
				if (step.nextStepId !== null && step.nextStepId !== undefined) {
					stepConfig.nextStepNumber = step.nextStepId;
				}

				// Adiciona fallbackStepNumber se definido no banco
				if (step.fallbackStepId !== null && step.fallbackStepId !== undefined) {
					stepConfig.fallbackStepNumber = step.fallbackStepId;
				}

				const stepInstance = this.createStep(
					step.type as string,
					instance,
					sectorId,
					step.stepNumber,
					stepConfig.nextStepNumber,
					stepConfig.config,
					stepConfig.fallbackStepNumber,
					stepConfig.connections
				);

				messageFlow.addStep(stepInstance);
			}
			return messageFlow;
		} catch (error: any) {
			throw error;
		}
	}

	private static getValidatedStepConfig(stepConfig: any): Record<string, any> {
		if (!stepConfig || typeof stepConfig !== "object") {
			return {};
		}
		return stepConfig;
	}
}
