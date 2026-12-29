/** Browser Gateway entry point. */
import http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { Config } from "./config.ts";
import { Db } from "./db.ts";
import { GuardProxy } from "./browser/guard-proxy.ts";
import { ChromiumManager } from "./browser/chromium.ts";
import { ControllerRegistry } from "./browser/controller.ts";
import { SessionManager } from "./browser/manager.ts";
import { StreamManager } from "./browser/streams.ts";
import { createHttpHandler, tokenMatches } from "./http.ts";

const startedAt = Date.now();

async function main() {
	const config = new Config();
	const db = new Db(config.dataDir);
	config.attachDb(db);

	const guard = new GuardProxy([config.port]);
	const chromium = new ChromiumManager(config, guard);
	const controller = new ControllerRegistry(config.settingsValue.takeoverGraceSeconds);
	const manager = new SessionManager(config, db, chromium, controller);
	const streams = new StreamManager(manager, controller);

	controller.setChangeHandler((sessionId) => streams.broadcastController(sessionId));
	manager.setFileChooserHandler((sessionId, event) => streams.broadcastFileChooser(sessionId, event));
	manager.onLog((row) => {
		if (row.ok === 0) {
			process.stderr.write(`[gateway] ${row.action} 失败 ${row.error_code ?? ""} ${row.error ?? ""}\n`);
		}
	});

	const handler = createHttpHandler({
		config,
		manager,
		streams,
		chromium,
		startedAt,
		managerConfigChanged: (settings) => {
			controller.configure(settings.takeoverGraceSeconds);
		},
	});

	const server = http.createServer((req, res) => {
		void handler(req, res).catch(() => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: { code: "internal_error", message: "服务器内部错误" } }));
			}
		});
	});

	// ---- WebSocket streaming endpoint: /api/v1/sessions/:id/stream?token=... ----
	const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
	server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://127.0.0.1");
		} catch {
			rejectUpgrade(socket, 400, "Bad Request");
			return;
		}
		const match = /^\/api\/v1\/sessions\/([^/]+)\/stream$/.exec(url.pathname);
		if (!match) {
			rejectUpgrade(socket, 404, "Not Found");
			return;
		}
		const header = String(req.headers.authorization ?? "");
		const provided = url.searchParams.get("token") ?? url.searchParams.get("access_token") ?? (header.startsWith("Bearer ") ? header.slice(7).trim() : undefined);
		if (!tokenMatches(config.token, provided ?? undefined)) {
			rejectUpgrade(socket, 401, "Unauthorized");
			return;
		}
		const sessionId = decodeURIComponent(match[1] ?? "");
		try {
			manager.getSessionView(sessionId);
		} catch {
			rejectUpgrade(socket, 404, "Session not found");
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => streams.attach(sessionId, ws));
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => resolve());
	});

	const address = server.address();
	const port = typeof address === "object" && address ? address.port : config.port;
	process.stdout.write(
		`Browser Gateway 已启动：http://${config.host}:${port}\n` +
		`管理后台：http://${config.host}:${port}/ （Token ${config.tokenSource === "env" ? "来自环境变量 GATEWAY_TOKEN" : `位于 ${config.dataDir}/token`}）\n`,
	);

	// Launch/adopt Chromium and recover persisted sessions. Failures keep serving /healthz=503 and retry.
	try {
		await manager.start();
		process.stdout.write(`浏览器已就绪：${chromium.getInfo().version || "Chromium"}\n`);
	} catch (err) {
		process.stderr.write(`[gateway] 启动浏览器失败，将自动重试：${err instanceof Error ? err.message : String(err)}\n`);
		const retry = setInterval(async () => {
			try {
				await manager.start();
				clearInterval(retry);
				process.stdout.write("浏览器重试启动成功\n");
			} catch { /* keep retrying */ }
		}, 5000);
		retry.unref?.();
	}

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		process.stdout.write(`收到 ${signal}，正在关闭…\n`);
		const force = setTimeout(() => process.exit(0), 5000);
		force.unref?.();
		try {
			streams.destroyAll();
			controller.clearAll();
			await manager.closeAllDaemons();
			await manager.stop();
			await chromium.close();
			db.close();
		} catch { /* ignore */ }
		server.close(() => process.exit(0));
		server.closeAllConnections?.();
		setTimeout(() => process.exit(0), 1500).unref?.();
	};
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("unhandledRejection", (reason) => {
		process.stderr.write(`[gateway] 未处理的 Promise 异常：${reason instanceof Error ? reason.message : "unknown"}\n`);
	});
}

function rejectUpgrade(socket: Duplex, status: number, text: string) {
	try {
		socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	} catch { /* ignore */ }
	socket.destroy();
}

main().catch((err) => {
	process.stderr.write(`Browser Gateway 启动失败：${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
});
