/**
 * Thin adapter over the official agent-browser@0.45.1 CLI (Rust binary + daemon).
 * The upstream source is used as-is; every call runs in a gateway-owned daemon session
 * attached to our Chromium over CDP with --pin-tab and --json.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { safeText } from "../sanitize.ts";
import { timeoutError, upstreamError } from "../errors.ts";

export interface AbResponse {
	ok: boolean;
	data: any;
	/** Normalized upstream error code (e.g. tab_gone, tab_locked, file_not_found). */
	code?: string;
	message?: string;
}

export class AbError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "AbError";
		this.code = code;
	}
}

export interface AbRunOptions {
	timeoutMs?: number;
	/** Extra environment for the CLI/daemon (only used when a daemon is spawned). */
	env?: Record<string, string>;
}

function resolveCli(): string {
	const candidates: string[] = [];
	try {
		const require = createRequire(import.meta.url);
		const pkg = require.resolve("agent-browser/package.json");
		candidates.push(path.join(path.dirname(pkg), "bin/agent-browser.js"));
	} catch { /* fall through */ }
	try {
		candidates.push(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../node_modules/agent-browser/bin/agent-browser.js"));
	} catch { /* ignore */ }
	for (const c of candidates) if (existsSync(c)) return c;
	throw new Error("未找到 agent-browser CLI，请先执行 npm install");
}

export class AgentBrowser {
	private readonly cliPath = resolveCli();

	constructor(
		private readonly sessionName: string,
		private readonly cdpPort: number,
		private readonly socketDir: string,
		private readonly baseEnv: Record<string, string>,
	) {}

	withCdp(port: number): AgentBrowser {
		return new AgentBrowser(this.sessionName, port, this.socketDir, this.baseEnv);
	}

	/** Run one agent-browser command and return the structured result. */
	async run(args: string[], opts: AbRunOptions = {}): Promise<AbResponse> {
		const timeoutMs = opts.timeoutMs ?? 30000;
		const startedAt = Date.now();
		const cliArgs = [
			"--session", this.sessionName,
			"--cdp", String(this.cdpPort),
			"--pin-tab",
			"--json",
			...args,
		];
		const env: NodeJS.ProcessEnv = { ...process.env };
		for (const key of ["AGENT_BROWSER_SESSION", "AGENT_BROWSER_SESSION_NAME", "AGENT_BROWSER_RESTORE", "AGENT_BROWSER_CDP", "AGENT_BROWSER_PIN_TAB"]) {
			delete env[key];
		}
		Object.assign(env, {
			AGENT_BROWSER_SOCKET_DIR: this.socketDir,
			AGENT_BROWSER_IDLE_TIMEOUT_MS: "0",
			AGENT_BROWSER_CLEAR_CA_CERT: "",
			...this.baseEnv,
			...opts.env,
		});
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
			const child = spawn(process.execPath, [this.cliPath, ...cliArgs], {
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				try { child.kill("SIGKILL"); } catch { /* ignore */ }
			}, timeoutMs);
			child.stdout.on("data", (chunk) => {
				if (stdout.length < 8 * 1024 * 1024) stdout += String(chunk);
			});
			child.stderr.on("data", (chunk) => {
				if (stderr.length < 256 * 1024) stderr += String(chunk);
			});
			child.on("error", (err) => {
				clearTimeout(timer);
				resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code, stdout, stderr, timedOut });
			});
		});
		if (process.env.GW_TRACE) {
			process.stderr.write(`[ab ${this.sessionName}] ${args.slice(0, 3).join(" ")} ${Date.now() - startedAt}ms code=${result.code}${result.timedOut ? " TIMEOUT" : ""}\n`);
		}
		if (result.timedOut) {
			throw timeoutError(`浏览器命令超时（${timeoutMs}ms）`);
		}
		return parseResponse(result.stdout, result.stderr, result.code);
	}

	/** Run a command and throw when the upstream reports failure. */
	async must(args: string[], opts: AbRunOptions = {}): Promise<any> {
		const res = await this.run(args, opts);
		if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "浏览器命令失败");
		return res.data;
	}
}

function parseResponse(stdout: string, stderr: string, exitCode: number | null): AbResponse {
	const text = stdout.trim();
	if (text) {
		// The CLI prints exactly one JSON document for --json; tolerate leading log lines.
		const start = text.lastIndexOf('\n{"') >= 0 ? text.lastIndexOf('\n{"') + 1 : text.startsWith("{") ? 0 : text.indexOf("{");
		const candidate = start >= 0 ? text.slice(start) : text;
		try {
			const parsed = JSON.parse(candidate);
			if (parsed && typeof parsed === "object" && "success" in parsed) {
				const success = Boolean(parsed.success);
				if (success) return { ok: true, data: parsed.data ?? {} };
				const errorText = typeof parsed.error === "string" ? parsed.error : "浏览器命令失败";
				const code = typeof parsed.code === "string" && parsed.code ? parsed.code : extractCode(errorText);
				return { ok: false, data: parsed.data ?? {}, code, message: cleanUpstreamError(errorText) };
			}
		} catch { /* fall back to raw stderr */ }
	}
	const raw = (stderr || stdout || `exit ${exitCode}`).trim();
	const firstLine = raw.split("\n").find((l) => l.trim().length > 0) ?? raw;
	const code = extractCode(firstLine);
	return { ok: false, data: {}, code, message: cleanUpstreamError(firstLine) };
}

function extractCode(message: string): string | undefined {
	const m = /^([a-z][a-z0-9_]{2,40}):/.exec(message.trim());
	return m?.[1];
}

/** Strip URLs/queries and secrets from upstream error strings and cap the length. */
export function cleanUpstreamError(message: string): string {
	return safeText(message.replace(/^([a-z][a-z0-9_]{2,40}):\s?/, ""), 300);
}

export function abErrorMessage(err: unknown): { code: string; message: string } {
	if (err instanceof AbError) return { code: err.code, message: cleanUpstreamError(err.message) };
	if (err instanceof Error) return { code: "browser_error", message: safeText(err.message, 300) };
	return { code: "browser_error", message: "浏览器操作失败" };
}

export { upstreamError };
