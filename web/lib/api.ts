/** 网关 HTTP API 客户端与 Token 存储。 */

const TOKEN_KEY = "gw_token";

export class ApiError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
	}
}

export function getToken(): string {
	try {
		return localStorage.getItem(TOKEN_KEY) ?? "";
	} catch {
		return "";
	}
}

export function setToken(token: string) {
	try {
		if (token) localStorage.setItem(TOKEN_KEY, token);
		else localStorage.removeItem(TOKEN_KEY);
	} catch { /* ignore */ }
}

export function clearToken() {
	setToken("");
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
	const token = getToken();
	const res = await fetch(path, {
		method,
		headers: {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	let data: any = undefined;
	try {
		data = text ? JSON.parse(text) : undefined;
	} catch {
		data = undefined;
	}
	if (res.status === 401) {
		window.dispatchEvent(new CustomEvent("gw-unauthorized"));
		throw new ApiError(401, "unauthorized", "访问令牌无效或已过期");
	}
	if (!res.ok) {
		const code = data?.error?.code ?? `http_${res.status}`;
		const message = data?.error?.message ?? `请求失败（${res.status}）`;
		throw new ApiError(res.status, code, message);
	}
	return data as T;
}

export function errorMessage(err: unknown): string {
	if (err instanceof ApiError) return err.message;
	if (err instanceof Error) return err.message;
	return "操作失败";
}

export function errorCode(err: unknown): string {
	return err instanceof ApiError ? err.code : "";
}
