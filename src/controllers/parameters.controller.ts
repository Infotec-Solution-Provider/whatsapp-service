import { Request, Response, Router } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import parametersService from "../services/parameters.service";
import { supportsModernMonitor } from "../services/odim-modern-monitor/monitor-access";

class ParametersController {
	constructor(public readonly router: Router) {
		this.router.get(
			"/api/whatsapp/session/parameters",
			isAuthenticated,
			this.getParmetersBySession
		);
	}

	private async getParmetersBySession(req: Request, res: Response) {
		const parameters = await parametersService.getSessionParams(
			req.session
		);

		res.status(200).send({
			message: "successfuly loaded session parameters",
			parameters,
			// These tenants' CRM sector IDs already match the global WhatsApp sector IDs.
			// The modern UI requires an explicit absence of namespace translation.
			...(supportsModernMonitor(req.session.instance) && parameters["feature_new_frontend_enabled"] === "true"
				? { tenantPolicy: null }
				: {})
		});
	}
}

export default new ParametersController(Router());
