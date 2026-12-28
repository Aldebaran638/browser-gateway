/** Redaction helpers: nothing secret may reach logs, snapshots, or error payloads. */

const SECRET_PARAM = /(token|secret|password|passwd|pwd|key|code|auth|session|sid|jwt|credential|signature|sig)/i;
const URL_IN_TEXT = /https?:\/\/[^\s"'<>)\]]+/g;

/** Strip credentials, secret-looking query values, and fragments from a URL. */
export function sanitizeUrl(input: string): string {
	if (!input) return "";
	if (input === "about:blank") return input;
	try {
		const u = new URL(input);
		u.username = "";
		u.password = "";
		for (const key of [...u.searchParams.keys()]) {
			if (SECRET_PARAM.test(key)) u.searchParams.set(key, "***");
		}
		u.hash = "";
		return u.toString();
	} catch {
		return "[invalid-url]";
	}
}

/** Replace URLs embedded in free-form text (error messages, page text snippets) with sanitized ones. */
export function scrubUrls(text: string): string {
	return text.replace(URL_IN_TEXT, (m) => sanitizeUrl(m));
}

const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g;
const KEY_VALUE = /\b(password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|secret|cookie|set-cookie|authorization)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&"']+)/gi;

/** Redact known credential shapes from free-form text. */
export function redactText(text: string): string {
	if (!text) return "";
	return text
		.replace(BEARER, "$1 [redacted]")
		.replace(JWT, "[redacted-jwt]")
		.replace(KEY_VALUE, "$1$2[redacted]");
}

/** One-shot cleanup for anything that goes into logs or API error messages. */
export function safeText(text: string, max = 400): string {
	const cleaned = redactText(scrubUrls(text)).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ");
	return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`;
}
