import assert from "node:assert/strict";
import type { lookup } from "node:dns";
import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { request, RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { createFlowHttpTransport, flowHttpUrl, isPublicFlowHttpAddress } from "./message-flow-http-transport";

function fixture() {
	let scenario: { status: number; headers: IncomingHttpHeaders; chunks: Buffer[] } = {
		status: 200, headers: { "content-type": "application/json; charset=utf-8" }, chunks: [Buffer.from('{"id":42}')]
	};
	const calls: Array<{ url: URL; options: RequestOptions; body?: string }> = [];
	const mockRequest = ((url: URL, options: RequestOptions, respond: (response: IncomingMessage) => void) => {
		const call: typeof calls[number] = { url, options };
		calls.push(call);
		const emitter = new EventEmitter();
		return Object.assign(emitter, {
			end(body?: string) {
				if (body !== undefined) call.body = body;
				const incoming = Object.assign(Readable.from(scenario.chunks), { statusCode: scenario.status, headers: scenario.headers });
				respond(incoming as unknown as IncomingMessage);
			}
		});
	}) as unknown as typeof request;
	let dnsRecords = [
		{ address: "10.0.0.5", family: 4 }, { address: "2606:4700::1111", family: 6 }, { address: "1.1.1.1", family: 4 }
	];
	const mockDns = ((host: string, options: { all: boolean }, result: (error: null, records: typeof dnsRecords) => void) => {
		assert.equal(host, "integracao.example");
		assert.equal(options.all, true);
		result(null, dnsRecords);
	}) as unknown as typeof lookup;
	return {
		execute: createFlowHttpTransport(mockRequest, mockDns), calls,
		respond: (next: typeof scenario) => { scenario = next; },
		updateDns: (next: typeof dnsRecords) => { dnsRecords = next; }
	};
}

async function main() {
	const url = flowHttpUrl("https://integracao.example/cadastro")!;
	for (const bad of ["http://integracao.example/", "https://127.0.0.1/", "https://[::1]/", "https://localhost/", "https://integracao.example./",
		"https://auth@integracao.example/", "https://integracao.example/?", "https://integracao.example/#", "https://integracao.example/ \n",
		"https://integracao.example\\@other.example/"]) {
		assert.equal(flowHttpUrl(bad), null, bad);
	}
	for (const address of ["100.64.1.2", "127.0.0.1", "0.0.0.0", "169.254.169.254", "172.16.0.1", "192.168.2.2", "198.18.0.1", "240.0.0.7", "::1", "::ffff:1.1.1.1", "fc00::1", "2001:db8::1", "2002::1", "3fff::1"]) {
		assert(!isPublicFlowHttpAddress(address), address);
	}
	assert(isPublicFlowHttpAddress("1.1.1.1"));
	assert(isPublicFlowHttpAddress("2606:4700::1111"));

	const provider = fixture();
	const get = { url, method: "GET" as const, parameters: { key: "a b&x", empty: "", active: false } };
	assert.deepEqual(await provider.execute(get), { id: 42 });
	const first = provider.calls[0]!;
	assert.equal(first.url.href, "https://integracao.example/cadastro?key=a+b%26x&empty=&active=false");
	assert.equal(first.body, undefined);
	assert.equal(first.options.rejectUnauthorized, true);
	assert.equal(first.options.agent, false);
	const lookup = first.options.lookup!;
	lookup("integracao.example", { all: true }, (error, addresses) => {
		assert.equal(error, null);
		assert.deepEqual(addresses, [{ address: "2606:4700::1111", family: 6 }]);
	});
	lookup("integracao.example", {}, (error, address, family) => {
		assert.equal(error, null);
		assert.equal(address, "2606:4700::1111");
		assert.equal(family, 6);
	});
	provider.updateDns([{ address: "10.0.0.5", family: 4 }]);
	lookup("integracao.example", {}, error => assert.equal(error?.code, "ENOTFOUND"));

	const input = {
		url, method: "POST" as const, parameters: { code: 0, includeDisabled: false },
		authorization: { header: "X-API-Key" as const, value: "secret" }
	};
	assert.deepEqual(await provider.execute(input), { id: 42 });
	assert.equal(provider.calls[1]?.url.href, url.href);
	assert.equal(provider.calls[1]?.body, '{"code":0,"includeDisabled":false}');
	assert.deepEqual(provider.calls[1]?.options.headers, {
		Accept: "application/json", "Accept-Encoding": "identity", "X-API-Key": "secret",
		"Content-Type": "application/json", "Content-Length": "34"
	});
	const before = provider.calls.length;
	await assert.rejects(provider.execute({ ...get, signal: AbortSignal.abort() }));
	assert.equal(provider.calls.length, before);

	provider.respond({ status: 302, headers: { location: "https://redirect.example/", "content-type": "application/json" }, chunks: [Buffer.from("{}")] });
	await assert.rejects(provider.execute(get), /FLOW_HTTP_RESPONSE_REJECTED/);
	assert.equal(provider.calls.length, before + 1);
	provider.respond({ status: 200, headers: { "content-type": "text/plain" }, chunks: [Buffer.from("{}")] });
	await assert.rejects(provider.execute(get), /FLOW_HTTP_RESPONSE_REJECTED/);
	provider.respond({ status: 200, headers: { "content-type": "application/json", "content-encoding": "gzip" }, chunks: [Buffer.from("{}")] });
	await assert.rejects(provider.execute(get), /FLOW_HTTP_RESPONSE_REJECTED/);
	provider.respond({ status: 200, headers: { "content-type": "application/json", "content-length": "300000" }, chunks: [Buffer.from("{}")] });
	await assert.rejects(provider.execute(get), /FLOW_HTTP_RESPONSE_REJECTED/);
	provider.respond({ status: 200, headers: { "content-type": "application/json" }, chunks: [Buffer.alloc(256 * 1024), Buffer.alloc(1)] });
	await assert.rejects(provider.execute(get), /FLOW_HTTP_RESPONSE_TOO_LARGE/);
	provider.respond({ status: 200, headers: { "content-type": "application/problem+json" }, chunks: [Buffer.from("incomplete")] });
	await assert.rejects(provider.execute(get), /FLOW_HTTP_RESPONSE_INVALID_JSON/);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
