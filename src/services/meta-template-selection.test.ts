import assert from "node:assert/strict";
import test from "node:test";
import { ConflictError } from "@rgranatodutra/http-errors";
import type { WppClient } from "@prisma/client";
import type { SessionData } from "../sdk-local";
import type { SendTemplateData } from "./whatsapp.service";

test("the actual channel and internal caller determine whether an archived template can be sent", async () => {
	const previous = new Map<string, NodeModule | undefined>();
	function stub(path: string, exports: unknown) {
		const id = require.resolve(path);
		previous.set(id, require.cache[id]);
		require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
	}
	const session = { instance: "tenant", userId: 19, sectorId: 18 } as SessionData;
	const current = { name: "boas_vindas", language: "pt_BR", source: "waba", raw: { id: "42" } };
	const requested = {
		template: { ...current, source: "gupshup", status: "APPROVED", raw: { id: "42", name: "outro" } },
		agentId: 7, prepared: { template: current }, purpose: "automation"
	} as unknown as SendTemplateData;
	let archived = true;
	let checks = 0;
	let notices = 0;
	let failRecord = false;
	const stored: boolean[] = [];
	const sent: unknown[] = [];
	class Provider {
		constructor(readonly id: number, readonly instance: string) {}
		async sendTemplate(data: SendTemplateData) {
			sent.push(data.template);
			return { type: "template", status: "PENDING" };
		}
	}
	class Waba extends Provider {
		async uploadTemplateMedia() { return "455"; }
		async validateTemplate() {}
		async getTemplates(purpose: string) { return !archived || purpose === "automation" ? [current] : []; }
		async resolveManualTemplate() {
			checks++;
			if (archived) throw new ConflictError("Template arquivado.");
			return current;
		}
	}
	for (const dependency of [
		"./wallets.service", "./files.service", "./instances.service", "./internal-chats.service",
		"./contacts.service", "./ready-messages.service", "./human-behavior-config.service", "../tenant-sql/registry",
		"../tenant-sql/router", "../whatsapp-client/remote-whatsapp-client"
	]) stub(dependency, {});
	stub("./prisma.service", { wppClient: { findFirst: async ({ where }: { where: Record<string, any> }) => {
		assert.equal(where["type"], "WABA");
		assert.equal(where["isActive"], true);
		assert.equal(where["id"], 1);
		assert.equal(where["instance"], where["sectors"].some.instance);
		return where["instance"] === "tenant" && where["sectors"].some.id === 18
			? { WABAPhoneId: "456", WABAAccountId: "457" } : null;
	} } });
	stub("@in.pulse-crm/utils", { Logger: { error() {} }, sanitizeErrorMessage: (error: Error) => error.message });
	stub("../utils/processing-logger", class { log() {} debug() {} success() {} failed() {} });
	stub("../whatsapp-client/waba-whatsapp-client", Waba);
	stub("../whatsapp-client/gupshup-whatsapp-client", Provider);
	stub("../whatsapp-client/wwebjs-whatsapp-client", class {});
	stub("./operator-pause-admission.runtime", { admitHumanSend: async () => {} });
	stub("./meta-template-delivery.service", {
		prepareTemplateDelivery: async ({ waiting }: { waiting: boolean }) => ({
			payloads: {}, cardPayloads: {}, flowToken: "flow:delivery",
			save: async () => {
				if (failRecord) throw new Error("storage unavailable");
				stored.push(waiting);
			}
		})
	});
	stub("./messages.service", { insertMessage: async (message: unknown) => message });
	stub("./messages-distribution.service", { notifyMessage() { notices++; } });
	const serviceId = require.resolve("./whatsapp.service");
	previous.set(serviceId, require.cache[serviceId]);
	delete require.cache[serviceId];
	try {
		const service = (require("./whatsapp.service") as typeof import("./whatsapp.service")).default;
		const channel = { id: 1, type: "WABA", instance: "tenant", isActive: true } as WppClient;
		await service.reloadClient("tenant", 1, channel);
		const client = service.getClient(1)!;
		const media = { contentType: "image/png", bytes: Buffer.from("data") } as const;
		assert.equal(await service.uploadTemplateMedia(session, 1, media), "455");
		await assert.rejects(service.uploadTemplateMedia({ ...session, sectorId: 77 }, 1, media), /indisponível/);
		await assert.rejects(service.uploadTemplateMedia({ ...session, instance: "other" }, 1, media), /indisponível/);
		const stale = { ...requested, expectedClientId: 2 };
		await assert.rejects(service.prepareManualTemplate(client, stale), /canal mudou/);
		await assert.rejects(service.sendTemplate(session, 1, "5511", stale, 1, 2), /canal mudou/);
		const humanSend = () => service.sendTemplate(session, 1, "5511", requested, 1, 2);
		await assert.rejects(service.getTemplates(1, "foreign"), /não encontrado/);
		assert.deepEqual(await service.getTemplates(1, "tenant"), []);
		await assert.rejects(humanSend(), ConflictError);
		await assert.rejects(service.prepareManualTemplate(client, requested), ConflictError);
		assert.deepEqual(sent, []);

		const [template] = await service.getTemplates(1, "tenant", "automation");
		assert.ok(template);
		await service.sendTemplate(session, 1, "5511", { ...requested, template }, 1, 2, { agentId: 7 });
		assert.deepEqual(sent, [current]);
		assert.equal(checks, 2);

		archived = false;
		await humanSend();
		const prepared = await service.prepareManualTemplate(client, requested);
		await service.sendTemplate(session, 1, "5511", requested, 1, 2, { prepared });
		assert.equal(checks, 4, "one provider lookup per manual send, including chat openings");
		assert.deepEqual(sent, [current, current, current]);
		await assert.rejects(service.sendTemplate(session, 1, "5511", requested, null, 2), /Destino inválido/);
		const wait = () => service.sendTemplate(session, 1, "5511", requested, null, 2, {
			waiting: true, prepared, beforeProviderSubmit: async () => {}
		});
		await wait();
		assert.equal(notices, 3, "waiting must not open a chat or trigger distribution");
		assert.deepEqual(stored, [false, false, false, true]);
		failRecord = true;
		await assert.rejects(wait(), /Não reenvie/);
		assert.equal(sent.length, 5, "a persistence failure does not replay the accepted submission");
		assert.equal(notices, 3);
		failRecord = false;
		await service.reloadClient("tenant", 1, { ...channel, type: "GUPSHUP" });
		await assert.rejects(service.sendTemplate(session, 1, "5511", requested, 1, 2, { prepared }), /canal mudou/);
		await humanSend();
		assert.equal(checks, 4, "Gupshup does not depend on the WABA catalog");
		assert.deepEqual(sent.at(-1), requested.template);
	} finally {
		for (const [id, saved] of previous) { if (saved) require.cache[id] = saved; else delete require.cache[id]; }
	}
});
