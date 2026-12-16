import { lookup as resolveDns } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export type JsonScalar = string | number | boolean;
export type FlowHttpMethod = "GET" | "POST";

const MAX_RESPONSE_BYTES = 256 * 1024;
const TIMEOUT_MS = 3000;
const blockedIpv4 = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
	["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
	["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
] as const) blockedIpv4.addSubnet(address, prefix);
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const blockedIpv6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
	blockedIpv6.addSubnet(address, prefix, "ipv6");
}

export function flowHttpUrl(value: unknown): URL | null {
	if (typeof value !== "string" || !value || value.length > 2048 || /[\\\u0000-\u0020\u007f?#]/.test(value)) return null;
	try {
		const url = new URL(value);
		const hostname = url.hostname;
		if (url.protocol !== "https:" || url.username || url.password || url.href.length > 2048 ||
			isIP(hostname) || !hostname.includes(".") || hostname.endsWith(".") ||
			!hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
		return url;
	} catch {
		return null;
	}
}

export function isPublicFlowHttpAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return !blockedIpv4.check(address);
	return family === 6 && globalIpv6.check(address, "ipv6") && !blockedIpv6.check(address, "ipv6");
}

function checkedLookup(dns: typeof resolveDns): LookupFunction {
	return (host, options, callback) => {
		dns(host, { all: true }, (error, records) => {
			const approved = !error && records.find(record => isPublicFlowHttpAddress(record.address));
			// Returning the validated numeric address to the socket avoids a second DNS resolution.
			if (approved) {
				if (options.all) callback(null, [approved]);
				else callback(null, approved.address, approved.family);
			} else callback(Object.assign(new Error("FLOW_HTTP_DNS_REJECTED"), { code: "ENOTFOUND" }), "", 4);
		});
	};
}

async function httpJson(response: IncomingMessage): Promise<unknown> {
	const { statusCode, headers } = response;
	const length = headers["content-length"];
	const contentType = headers["content-type"]?.split(";", 1)[0]?.trim();
	if (!statusCode || statusCode < 200 || statusCode >= 300 ||
		!contentType || !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)$/i.test(contentType) ||
		(headers["content-encoding"] && headers["content-encoding"].toLowerCase() !== "identity") ||
		(length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES))) {
		response.destroy();
		throw new Error("FLOW_HTTP_RESPONSE_REJECTED");
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of response as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_RESPONSE_BYTES) {
			response.destroy();
			throw new Error("FLOW_HTTP_RESPONSE_TOO_LARGE");
		}
		chunks.push(chunk);
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
	} catch {
		throw new Error("FLOW_HTTP_RESPONSE_INVALID_JSON");
	}
}

export interface FlowHttpRequest {
	url: URL;
	method: FlowHttpMethod;
	parameters: Record<string, JsonScalar>;
	authorization?: { header: "Authorization" | "X-API-Key"; value: string };
	signal?: AbortSignal;
}

export type FlowHttpTransport = (input: FlowHttpRequest) => Promise<unknown>;

export function createFlowHttpTransport(request = httpsRequest, dns = resolveDns): FlowHttpTransport {
	const lookup = checkedLookup(dns);
	return async (input) => {
		const url = flowHttpUrl(input.url.href);
		if (!url) throw new Error("FLOW_HTTP_URL_REJECTED");
		const headers: Record<string, string> = { Accept: "application/json", "Accept-Encoding": "identity" };
		if (input.authorization) headers[input.authorization.header] = input.authorization.value;
		let body: string | undefined;
		if (input.method === "GET") {
			for (const [key, value] of Object.entries(input.parameters)) url.searchParams.set(key, String(value));
			if (url.href.length > 8192) throw new Error("FLOW_HTTP_REQUEST_TOO_LARGE");
		} else {
			body = JSON.stringify(input.parameters);
			const length = Buffer.byteLength(body);
			if (length > 8192) throw new Error("FLOW_HTTP_REQUEST_TOO_LARGE");
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = String(length);
		}
		const timeout = AbortSignal.timeout(TIMEOUT_MS);
		const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			// This transport makes a single HTTPS request. The response handler rejects every redirect.
			const req = request(url, {
				method: input.method, headers, signal, agent: false, rejectUnauthorized: true,
				maxHeaderSize: 8 * 1024, lookup
			}, (response) => { void httpJson(response).then(resolve, reject); });
			req.on("error", reject);
			req.end(body);
		});
	};
}
