/** Typed errors that map cleanly to HTTP status codes and stable error codes. */
export class GatewayError extends Error {
	readonly code: string;
	readonly status: number;
	readonly details?: Record<string, unknown>;

	constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
		super(message);
		this.name = "GatewayError";
		this.code = code;
		this.status = status;
		this.details = details;
	}

	toJSON() {
		return { error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } };
	}
}

export const invalidRequest = (message: string, details?: Record<string, unknown>) =>
	new GatewayError("invalid_request", 400, message, details);

export const notFound = (message: string) => new GatewayError("not_found", 404, message);

export const conflict = (code: string, message: string, details?: Record<string, unknown>) =>
	new GatewayError(code, 409, message, details);

export const forbidden = (code: string, message: string) => new GatewayError(code, 403, message);

export const upstreamError = (message: string, details?: Record<string, unknown>, code = "browser_error") =>
	new GatewayError(code, 502, message, details);

export const timeoutError = (message: string) => new GatewayError("timeout", 504, message);
