/** Enrol exact host base URLs, including any reverse proxy prefix. Keep credentials off redirects and unrelated origins. */
export function remoteControlBase(value: string | null): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
		const path = url.pathname.replace(/\/+$/, "").replace(/\/sessions\/[^/]+$/, "");
		const candidate = url.origin + path;
		const enrolled = (process.env["WWEBJS_CONTROL_HOSTS"] || "").split(",").map(host => host.trim().replace(/\/+$/, ""));
		return enrolled.includes(candidate) ? candidate : null;
	} catch {
		return null;
	}
}

export function businessChannelUrl(value: string, instance: string, clientId: number): string {
	const base = remoteControlBase(value);
	return base ? `${base}/channels/${encodeURIComponent(instance)}/${clientId}` : value;
}

/** Read-only directory on older hosts whose configured business URL selects a physical session. */
export function remoteSessionBinding(value: string) {
	try {
		const url = new URL(value);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
		const match = /^(.*)\/sessions\/([^/]+)\/?$/.exec(url.pathname);
		if (!match?.[2]) return null;
		const sessionId = decodeURIComponent(match[2]);
		if (!sessionId || /[\/\\\x00-\x1f]/.test(sessionId) || sessionId === "." || sessionId === "..") return null;
		return { base: url.origin + match[1], sessionId };
	} catch { return null; }
}
