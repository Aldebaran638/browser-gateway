/** HTTP API + static admin console for Browser Gateway. */
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import type { Config } from "./config.ts";
import type { SessionManager } from "./browser/manager.ts";
import type { StreamManager } from "./browser/streams.ts";
import type { ChromiumManager } from "./browser/chromium.ts";
import { GatewayError, invalidRequest, notFound } from "./errors.ts";
import { safeText } from "./sanitize.ts";
import { createPluginBridge } from "./plugin.ts";

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".map": "application/json",
};

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export interface HttpDeps {
	config: Config;
	manager: SessionManager;
	streams: StreamManager;
	chromium: ChromiumManager;
	startedAt: number;
	managerConfigChanged?: (settings: import("./config.ts").GatewaySettings) => void;
}

export function tokenMatches(expected: string, provided: string | undefined): boolean {
	if (!provided) return false;
	const a = createHash("sha256").update(expected).digest();
	const b = createHash("sha256").update(provided).digest();
	return timingSafeEqual(a, b);
}

function securityHeaders(res: http.ServerResponse) {
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("X-Frame-Options", "DENY");
	res.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
	if (res.headersSent) return;
	const data = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(data),
	});
	res.end(data);
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > limit) throw new GatewayError("payload_too_large", 413, "请求体过大");
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

async function readJson(req: http.IncomingMessage, limit = 1024 * 1024): Promise<any> {
	const buf = await readBody(req, limit);
	if (!buf.length) return {};
	try {
		const parsed = JSON.parse(buf.toString("utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
		return parsed;
	} catch {
		throw invalidRequest("请求体不是有效的 JSON 对象");
	}
}

interface RouteContext {
	req: http.IncomingMessage;
	res: http.ServerResponse;
	url: URL;
	params: Record<string, string>;
	body: () => Promise<any>;
	rawBody: (limit: number) => Promise<Buffer>;
}

type RouteHandler = (ctx: RouteContext) => Promise<unknown> | unknown;

interface Route {
	method: string;
	regex: RegExp;
	keys: string[];
	handler: RouteHandler;
	skipAuth?: boolean;
}

function compile(method: string, pattern: string, handler: RouteHandler, skipAuth = false): Route {
	const keys: string[] = [];
	const regex = new RegExp(`^${pattern.replace(/:[A-Za-z0-9_]+/g, (m) => {
		keys.push(m.slice(1));
		return "([^/]+)";
	})}$`);
	return { method, regex, keys, handler, skipAuth };
}

export function createHttpHandler(deps: HttpDeps): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
	const { config, manager, streams, chromium } = deps;
	const webDir = path.join(config.rootDir, "web");
	const routes: Route[] = [];
	const pluginBridge = createPluginBridge(manager);

	const route = (method: string, pattern: string, handler: RouteHandler, skipAuth = false) => {
		routes.push(compile(method, pattern, handler, skipAuth));
	};

	// ---- health (public) ----
	route("GET", "/healthz", () => {
		const info = chromium.getInfo();
		return { __status: info.running ? 200 : 503, ok: info.running, pluginVersion: "1.2.0", browser: { running: info.running, version: info.version }, uptimeSeconds: Math.round((Date.now() - deps.startedAt) / 1000) };
	}, true);

	route("POST", "/invoke", async (ctx) => {
		const body = await ctx.body();
		return pluginBridge(body);
	});

	// ---- overview / config / resources / logs ----
	route("GET", "/api/v1/overview", () => ({ ...manager.overview(), streams: streams.stats(), startedAt: deps.startedAt }));
	route("GET", "/api/v1/config", () => ({ settings: config.settingsValue, runtime: config.publicInfo() }));
	route("PATCH", "/api/v1/config", async (ctx) => {
		const body = await ctx.body();
		const allowed = [
			"viewport", "userAgent", "streamQuality", "streamMaxFps", "defaultMaxFps", "logRetentionDays",
			"maxUploadBytes", "maxDownloadBytes", "takeoverGraceSeconds", "commandTimeoutMs", "snapshotMaxChars", "extractMaxChars",
		];
		const patch: Record<string, unknown> = {};
		for (const key of allowed) if (key in body) patch[key] = body[key];
		const settings = config.updateSettings(patch);
		deps.managerConfigChanged?.(settings);
		if ("viewport" in patch || "userAgent" in patch) {
			void manager.applyEmulationToAllTabs().catch(() => undefined);
		}
		return { settings, runtime: config.publicInfo() };
	});
	route("GET", "/api/v1/resources", () => ({ ...manager.resources(), streams: streams.stats() }));
	route("POST", "/api/v1/browser/restart", async () => {
		await chromium.restart();
		return { browser: chromium.getInfo() };
	});
	route("GET", "/api/v1/logs", (ctx) => {
		const limit = Number(ctx.url.searchParams.get("limit") ?? 100);
		const beforeId = ctx.url.searchParams.get("beforeId");
		const sessionId = ctx.url.searchParams.get("sessionId") ?? undefined;
		const okParam = ctx.url.searchParams.get("ok");
		return {
			logs: manager.listLogs({
				limit: Number.isFinite(limit) ? limit : 100,
				beforeId: beforeId && Number.isFinite(Number(beforeId)) ? Number(beforeId) : undefined,
				sessionId,
				ok: okParam === "true" ? true : okParam === "false" ? false : undefined,
			}),
		};
	});

	// ---- sessions ----
	route("GET", "/api/v1/sessions", () => ({ sessions: manager.listSessions() }));
	route("POST", "/api/v1/sessions", async (ctx) => {
		const body = await ctx.body();
		return { session: manager.createSession({ label: body.label }) };
	});
	route("GET", "/api/v1/sessions/:id", async (ctx) => ({ session: await manager.getSessionDetail(ctx.params.id) }));
	route("PATCH", "/api/v1/sessions/:id", async (ctx) => {
		const body = await ctx.body();
		const session = await manager.updateSession(ctx.params.id, { label: body.label, quality: body.quality, maxFps: body.maxFps });
		return { session };
	});
	route("DELETE", "/api/v1/sessions/:id", async (ctx) => {
		const res = await manager.deleteSession(ctx.params.id);
		streams.dropSession(ctx.params.id);
		return res;
	});

	// ---- tabs ----
	route("GET", "/api/v1/sessions/:id/tabs", async (ctx) => ({ tabs: await manager.listTabs(ctx.params.id) }));
	route("POST", "/api/v1/sessions/:id/tabs", async (ctx) => {
		const body = await ctx.body();
		return { tab: await manager.openTab(ctx.params.id, String(body.url ?? "")) };
	});
	route("POST", "/api/v1/sessions/:id/tabs/:tabId/activate", async (ctx) => manager.activateTab(ctx.params.id, ctx.params.tabId));
	route("DELETE", "/api/v1/sessions/:id/tabs/:tabId", async (ctx) => manager.closeTab(ctx.params.id, ctx.params.tabId));

	// ---- AI automation ----
	route("POST", "/api/v1/sessions/:id/open", async (ctx) => {
		const body = await ctx.body();
		return { page: await manager.navigate(ctx.params.id, String(body.url ?? ""), optionalId(body.tabId)) };
	});
	route("POST", "/api/v1/sessions/:id/navigate", async (ctx) => {
		const body = await ctx.body();
		return { page: await manager.navigate(ctx.params.id, String(body.url ?? ""), optionalId(body.tabId)) };
	});
	route("POST", "/api/v1/sessions/:id/snapshot", async (ctx) => {
		const body = await ctx.body();
		return manager.snapshot(ctx.params.id, { tabId: optionalId(body.tabId) });
	});
	route("POST", "/api/v1/sessions/:id/click", async (ctx) => {
		const body = await ctx.body();
		return manager.click(ctx.params.id, { tabId: optionalId(body.tabId), ref: String(body.ref ?? "") });
	});
	route("POST", "/api/v1/sessions/:id/fill", async (ctx) => {
		const body = await ctx.body();
		return manager.fill(ctx.params.id, { tabId: optionalId(body.tabId), ref: String(body.ref ?? ""), text: body.text ?? "" });
	});
	route("POST", "/api/v1/sessions/:id/type", async (ctx) => {
		const body = await ctx.body();
		return manager.typeText(ctx.params.id, { tabId: optionalId(body.tabId), ref: body.ref ? String(body.ref) : undefined, text: body.text ?? "" });
	});
	route("POST", "/api/v1/sessions/:id/press", async (ctx) => {
		const body = await ctx.body();
		return manager.press(ctx.params.id, { tabId: optionalId(body.tabId), key: String(body.key ?? "") });
	});
	route("POST", "/api/v1/sessions/:id/scroll", async (ctx) => {
		const body = await ctx.body();
		return manager.scroll(ctx.params.id, { tabId: optionalId(body.tabId), direction: String(body.direction ?? ""), amount: body.amount });
	});
	route("POST", "/api/v1/sessions/:id/screenshot", async (ctx) => {
		const body = await ctx.body();
		return manager.screenshot(ctx.params.id, { tabId: optionalId(body.tabId), fullPage: Boolean(body.fullPage), format: body.format ? String(body.format) : undefined });
	});
	route("POST", "/api/v1/sessions/:id/wait", async (ctx) => {
		const body = await ctx.body();
		return manager.waitFor(ctx.params.id, {
			tabId: optionalId(body.tabId),
			text: body.text !== undefined ? String(body.text) : undefined,
			selector: body.selector !== undefined ? String(body.selector) : undefined,
			load: body.load !== undefined ? String(body.load) : undefined,
			urlPattern: body.urlPattern !== undefined ? String(body.urlPattern) : undefined,
			timeoutMs: body.timeoutMs,
		});
	});
	route("POST", "/api/v1/sessions/:id/back", async (ctx) => {
		const body = await ctx.body();
		return { page: await manager.history(ctx.params.id, "back", optionalId(body.tabId)) };
	});
	route("POST", "/api/v1/sessions/:id/forward", async (ctx) => {
		const body = await ctx.body();
		return { page: await manager.history(ctx.params.id, "forward", optionalId(body.tabId)) };
	});
	route("POST", "/api/v1/sessions/:id/reload", async (ctx) => {
		const body = await ctx.body();
		return { page: await manager.history(ctx.params.id, "reload", optionalId(body.tabId)) };
	});
	route("POST", "/api/v1/sessions/:id/extract", async (ctx) => {
		const body = await ctx.body();
		return manager.extract(ctx.params.id, { tabId: optionalId(body.tabId) });
	});

	// ---- files ----
	route("POST", "/api/v1/sessions/:id/files", async (ctx) => {
		manager.getSessionView(ctx.params.id);
		const filenameParam = ctx.url.searchParams.get("filename") ?? String(ctx.req.headers["x-filename"] ?? "");
		let filename = filenameParam;
		try { filename = decodeURIComponent(filenameParam); } catch { /* keep raw */ }
		const buf = await ctx.rawBody(config.settingsValue.maxUploadBytes);
		const row = manager.saveUpload(ctx.params.id, filename || "upload.bin", buf);
		return { fileId: row.id, filename: row.filename, size: row.size };
	});
	route("POST", "/api/v1/sessions/:id/upload", async (ctx) => {
		const body = await ctx.body();
		const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String) : body.fileId ? [String(body.fileId)] : [];
		return manager.upload(ctx.params.id, { tabId: optionalId(body.tabId), ref: String(body.ref ?? ""), fileIds });
	});
	route("POST", "/api/v1/sessions/:id/download", async (ctx) => {
		const body = await ctx.body();
		return { download: await manager.download(ctx.params.id, { tabId: optionalId(body.tabId), ref: String(body.ref ?? "") }) };
	});
	route("GET", "/api/v1/sessions/:id/downloads", (ctx) => ({ downloads: manager.listDownloads(ctx.params.id) }));
	route("GET", "/api/v1/sessions/:id/downloads/:downloadId/content", async (ctx) => {
		const row = manager.getDownload(ctx.params.id, ctx.params.downloadId);
		const res = ctx.res;
		securityHeaders(res);
		res.writeHead(200, {
			"content-type": row.content_type ?? "application/octet-stream",
			"content-length": row.size,
			"content-disposition": `attachment; filename="${row.filename.replace(/["\\\r\n]/g, "_")}"`,
			"cache-control": "no-store",
		});
		await pipeline(createReadStream(row.path), res);
		return undefined;
	});
	route("DELETE", "/api/v1/sessions/:id/downloads/:downloadId", (ctx) => manager.deleteDownload(ctx.params.id, ctx.params.downloadId));

	// ---- human takeover ----
	route("POST", "/api/v1/sessions/:id/takeover", async (ctx) => {
		const body = await ctx.body();
		const res = await manager.beginTakeover(ctx.params.id, typeof body.token === "string" ? body.token : undefined);
		return { controllerToken: res.token, acquiredAt: res.acquiredAt, resumed: res.resumed, controller: manager.getSessionView(ctx.params.id).controller };
	});
	route("POST", "/api/v1/sessions/:id/release", async (ctx) => {
		const body = await ctx.body();
		const controller = manager.endTakeover(ctx.params.id, String(body.controllerToken ?? ""));
		return { controller };
	});
	route("POST", "/api/v1/sessions/:id/takeover/force", (ctx) => ({ controller: manager.forceReleaseTakeover(ctx.params.id) }));

	// ---- human controller operations (require controllerToken, allowed during takeover) ----
	const humanToken = (body: any) => String(body.controllerToken ?? "");
	route("POST", "/api/v1/sessions/:id/human/navigate", async (ctx) => {
		const body = await ctx.body();
		return { page: await manager.navigate(ctx.params.id, String(body.url ?? ""), optionalId(body.tabId), humanToken(body)) };
	});
	route("POST", "/api/v1/sessions/:id/human/history", async (ctx) => {
		const body = await ctx.body();
		const action = String(body.action ?? "");
		if (!["back", "forward", "reload"].includes(action)) throw invalidRequest("历史操作无效");
		return { page: await manager.history(ctx.params.id, action as "back" | "forward" | "reload", optionalId(body.tabId), humanToken(body)) };
	});
	route("POST", "/api/v1/sessions/:id/human/tabs", async (ctx) => {
		const body = await ctx.body();
		return { tab: await manager.openTab(ctx.params.id, String(body.url ?? "about:blank"), humanToken(body)) };
	});
	route("POST", "/api/v1/sessions/:id/human/tabs/:tabId/activate", async (ctx) => {
		const body = await ctx.body();
		return manager.activateTab(ctx.params.id, ctx.params.tabId, humanToken(body));
	});
	route("POST", "/api/v1/sessions/:id/human/tabs/:tabId/close", async (ctx) => {
		const body = await ctx.body();
		return manager.closeTab(ctx.params.id, ctx.params.tabId, humanToken(body));
	});
	route("POST", "/api/v1/sessions/:id/human/fields", async (ctx) => {
		const body = await ctx.body();
		return { fields: await manager.fieldRects(ctx.params.id, humanToken(body), String(body.tabId ?? "")) };
	});
	route("POST", "/api/v1/sessions/:id/human/select-all", async (ctx) => {
		const body = await ctx.body();
		return manager.selectAll(ctx.params.id, humanToken(body), String(body.tabId ?? ""));
	});
	route("POST", "/api/v1/sessions/:id/human/copy", async (ctx) => {
		const body = await ctx.body();
		return manager.copySelection(ctx.params.id, humanToken(body), optionalId(body.tabId));
	});
	route("POST", "/api/v1/sessions/:id/human/upload", async (ctx) => {
		const body = await ctx.body();
		const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String) : body.fileId ? [String(body.fileId)] : [];
		return manager.uploadChooser(ctx.params.id, humanToken(body), Number(body.backendNodeId), fileIds);
	});
	route("POST", "/api/v1/sessions/:id/human/download", async (ctx) => {
		const body = await ctx.body();
		return { download: await manager.download(ctx.params.id, { tabId: optionalId(body.tabId), ref: String(body.ref ?? "") }, humanToken(body)) };
	});

	// ---- dispatch ----
	return async (req, res) => {
		securityHeaders(res);
		const method = req.method ?? "GET";
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://127.0.0.1");
		} catch {
			sendJson(res, 400, { error: { code: "invalid_request", message: "无效请求" } });
			return;
		}
		if (!url.pathname.startsWith("/api/") && url.pathname !== "/healthz" && url.pathname !== "/invoke") {
			await serveStatic(req, res, url.pathname, webDir);
			return;
		}
		if (method === "OPTIONS") {
			res.writeHead(204, { "allow": "GET,POST,PATCH,DELETE,OPTIONS" });
			res.end();
			return;
		}
		let matched: { route: Route; params: Record<string, string> } | undefined;
		let pathMatched = false;
		for (const r of routes) {
			const m = r.regex.exec(url.pathname);
			if (!m) continue;
			pathMatched = true;
			if (r.method !== method) continue;
			const params: Record<string, string> = {};
			r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1] ?? ""); });
			matched = { route: r, params };
			break;
		}
		if (!matched) {
			sendJson(res, pathMatched ? 405 : 404, { error: { code: pathMatched ? "method_not_allowed" : "not_found", message: pathMatched ? "请求方法不支持" : "接口不存在" } });
			return;
		}
		if (!matched.route.skipAuth) {
			const header = String(req.headers.authorization ?? "");
			const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
			if (!tokenMatches(config.token, token)) {
				res.setHeader("WWW-Authenticate", "Bearer");
				sendJson(res, 401, { error: { code: "unauthorized", message: "缺少或无效的访问令牌" } });
				return;
			}
		}
		const ctx: RouteContext = {
			req,
			res,
			url,
			params: matched.params,
			body: () => readJson(req),
			rawBody: (limit) => readBody(req, limit),
		};
		try {
			const result = await matched.route.handler(ctx);
			if (res.headersSent) return;
			if (result && typeof result === "object" && "__status" in (result as Record<string, unknown>)) {
				const status = Number((result as Record<string, unknown>).__status) || 200;
				const { __status, ...rest } = result as Record<string, unknown>;
				sendJson(res, status, rest);
				return;
			}
			sendJson(res, 200, result ?? { ok: true });
		} catch (err) {
			if (err instanceof GatewayError) {
				sendJson(res, err.status, err.toJSON());
			} else {
				const message = safeText(err instanceof Error ? err.message : "服务器内部错误", 300);
				process.stderr.write(`[gateway] 请求处理失败：${message}\n`);
				sendJson(res, 500, { error: { code: "internal_error", message: "服务器内部错误" } });
			}
		}
	};
}

function optionalId(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, webDir: string) {
	const method = req.method ?? "GET";
	if (method !== "GET" && method !== "HEAD") {
		res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
		res.end("Method Not Allowed");
		return;
	}
	let rel = pathname === "/" ? "/index.html" : pathname;
	try { rel = decodeURIComponent(rel); } catch { /* keep */ }
	if (rel.includes("\0") || rel.includes("..")) {
		res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
		res.end("Bad Request");
		return;
	}
	const filePath = path.normalize(path.join(webDir, rel));
	if (!filePath.startsWith(webDir + path.sep) && filePath !== path.join(webDir, "index.html")) {
		res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
		res.end("Forbidden");
		return;
	}
	if (!existsSync(filePath) || !statSync(filePath).isFile()) {
		res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
		res.end("Not Found");
		return;
	}
	const ext = path.extname(filePath).toLowerCase();
	const headers: Record<string, string> = {
		"content-type": MIME[ext] ?? "application/octet-stream",
		"cache-control": "no-cache",
	};
	if (ext === ".html") headers["content-security-policy"] = CSP;
	res.writeHead(200, headers);
	if (method === "HEAD") {
		res.end();
		return;
	}
	try {
		await pipeline(createReadStream(filePath), res);
	} catch { /* client aborted */ }
}
