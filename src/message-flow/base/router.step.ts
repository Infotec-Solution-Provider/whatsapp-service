import { BaseStep, StepContext, StepResult } from "./base.step";

interface RouterConfig {
	field: string; // Campo para avaliar
}

interface RouterConnections {
	routes?: Record<string, number>; // Mapa valor → stepNumber
	defaultRoute?: number; // Step padrão se não encontrar rota
}

/**
 * Step genérico para rotear o fluxo baseado no valor de um campo.
 * Útil para criar fluxos com múltiplas ramificações.
 */
export class RouterStep extends BaseStep {
	async execute(context: StepContext): Promise<StepResult> {
		const config = this.config as RouterConfig;
		const connections = this.connections as RouterConnections;
		const value = this.resolveDecisionField(context, config.field);

		const routeKey = String(value);
		let nextStepNumber = Object.hasOwn(connections.routes ?? {}, routeKey) ? connections.routes?.[routeKey] : undefined;
		const exact = nextStepNumber !== undefined;

		// Se não encontrou, usa rota padrão
		if (nextStepNumber === undefined) {
			nextStepNumber = connections.defaultRoute || this.nextStepNumber;
			context.logger.log(`  Rota não encontrada, usando: ${connections.defaultRoute ? 'default' : 'nextStep'} → #${nextStepNumber}`);
		} else {
			context.logger.log(`  Rota encontrada → Step #${nextStepNumber}`);
		}

		if (nextStepNumber === undefined) {
			throw new Error("Nenhuma rota encontrada e nenhuma rota padrão configurada.");
		}

		return this.continue(context, nextStepNumber, exact ? "Seguiu a rota do valor encontrado." : "Seguiu a rota padrão.");
	}
}
