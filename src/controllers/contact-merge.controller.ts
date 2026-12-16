import { Router } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import isAdmin from "../middlewares/is-admin.middleware";
import {
	applyContactMerge, contactMergeEnabled, parseContactMergeApply,
	parseContactMergePair, previewContactMerge
} from "../services/contact-merge.service";

const router = Router();

router.get("/api/whatsapp/contacts/merge/availability", isAuthenticated, isAdmin, async (req, res) => {
	res.json({ data: { enabled: await contactMergeEnabled(req.session.instance) } });
});

router.post("/api/whatsapp/contacts/merge/preview", isAuthenticated, isAdmin, async (req, res) => {
	res.json({ data: await previewContactMerge(req.session, parseContactMergePair(req.body)) });
});

router.post("/api/whatsapp/contacts/merge", isAuthenticated, isAdmin, async (req, res) => {
	const { id, sourceId, targetId, chats, messages, mirrorStatus } =
		await applyContactMerge(req.session, parseContactMergeApply(req.body));
	res.json({ data: { id, sourceId, targetId, chats, messages, mirrorStatus } });
});

export default router;
