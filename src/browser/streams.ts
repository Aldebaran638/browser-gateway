/**
 * Gateway-side WebSocket streaming proxy.
 * Upstream is agent-browser's native per-session WebSocket stream (loopback only).
 * The gateway never exposes that port: clients connect here with a gateway token, and:
 *  - upstream `tabs` / `console` messages are dropped (they would leak other sessions / secrets),
 *  - frames are throttled per client (`config.maxFps`), optional ack pacing is honoured,
 *  - input events are forwarded only from the single human controller (takeover mode).
 */
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import type { ControllerRegistry } from "./controller.ts";
import type { SessionManager } from "./manager.ts";
import { sanitizeUrl } from "../sanitize.ts";
import { GatewayError } from "../errors.ts";

interface Client {
	id: string;
	ws: WebSocket;
	maxFps: number;
	lastFrameAt: number;
	pacing: "push" | "ack";
	inFlightSeq: number | null;
	pendingFrame?: { seq: number; raw: string };
	controllerBound: boolean;
	alive: boolean;
}

const MAX_CLIENT_BUFFER = 4 * 1024 * 1024;

export class StreamBridge {
	private upstream?: WebSocket;
	private upstreamPort = 0;
	private reconnecting = false;
	private reconnectTimer?: NodeJS.Timeout;
	private idleTimer?: NodeJS.Timeout;
	private readonly clients = new Map<string, Client>();
	private closed = false;
	private lastStatus?: Record<string, unknown>;
	private lastUrl?: string;
	private lastFrame?: { seq: number; raw: string };

	constructor(
		private readonly sessionId: string,
		private readonly manager: SessionManager,
		private readonly controller: ControllerRegistry,
	) {}

	get clientCount() {
		return this.clients.size;
	}

	attach(ws: WebSocket) {
		if (this.closed) {
			ws.close(1011, "bridge closed");
			return;
		}
		if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
		const client: Client = {
			id: `c_${randomBytes(5).toString("hex")}`,
			ws,
			maxFps: this.manager.streamDefaults(this.sessionId).maxFps,
			lastFrameAt: 0,
			pacing: "push",
			inFlightSeq: null,
			controllerBound: false,
			alive: true,
		};
		this.clients.set(client.id, client);
		ws.on("message", (data) => this.onClientMessage(client, data));
		ws.on("close", () => this.detach(client));
		ws.on("error", () => this.detach(client));
		this.send(client, {
			type: "ready",
			sessionId: this.sessionId,
			controller: this.controller.state(this.sessionId),
			config: { maxFps: client.maxFps, quality: this.manager.streamDefaults(this.sessionId).quality },
		});
		// Late joiners get the latest known state immediately instead of waiting for the next page repaint.
		if (this.lastStatus) this.send(client, this.lastStatus);
		if (this.lastUrl) this.send(client, { type: "url", url: this.lastUrl });
		if (this.lastFrame) {
			if (client.pacing === "ack") client.pendingFrame = this.lastFrame;
			else this.deliverFrame(client, this.lastFrame.seq, this.lastFrame.raw);
		}
		void this.ensureUpstream();
	}

	private detach(client: Client) {
		if (!this.clients.has(client.id)) return;
		this.clients.delete(client.id);
		if (client.controllerBound) {
			this.controller.unbindConnection(this.sessionId, client.id);
		}
		try { client.ws.close(); } catch { /* ignore */ }
		if (this.clients.size === 0) {
			this.idleTimer = setTimeout(() => {
				if (this.clients.size === 0) this.closeUpstream();
			}, 2000);
			this.idleTimer.unref?.();
		}
	}

	private send(client: Client, msg: unknown) {
		if (client.ws.readyState !== WebSocket.OPEN) return;
		if (client.ws.bufferedAmount > MAX_CLIENT_BUFFER) return;
		try {
			client.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
		} catch { /* ignore */ }
	}

	private onClientMessage(client: Client, data: unknown) {
		if (String(data).length > 256 * 1024) {
			this.send(client, { type: "error", code: "message_too_large", message: "消息过大" });
			return;
		}
		let msg: any;
		try {
			msg = JSON.parse(String(data));
		} catch {
			this.send(client, { type: "error", code: "invalid_json", message: "消息格式错误" });
			return;
		}
		if (!msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "config":
				this.onConfig(client, msg);
				return;
			case "ack":
				this.onAck(client, msg);
				return;
			case "controller":
				this.onController(client, msg);
				return;
			case "ping":
				this.send(client, { type: "pong", t: Date.now() });
				return;
			case "input_mouse":
			case "input_keyboard":
			case "input_touch":
				void this.onInput(client, msg);
				return;
			default:
				this.send(client, { type: "error", code: "unknown_message", message: "不支持的流消息类型" });
		}
	}

	private onConfig(client: Client, msg: any) {
		if (msg.maxFps !== undefined) {
			const n = Number(msg.maxFps);
			if (Number.isFinite(n)) {
				client.maxFps = n <= 0 ? 0 : Math.min(120, Math.max(1, Math.round(n)));
			}
		}
		if (msg.pacing === "ack" || msg.pacing === "push") {
			client.pacing = msg.pacing;
			if (msg.pacing === "push") {
				client.inFlightSeq = null;
				client.pendingFrame = undefined;
			}
		}
		this.send(client, { type: "config", maxFps: client.maxFps, pacing: client.pacing });
	}

	private onAck(client: Client, msg: any) {
		const seq = Number(msg.seq);
		if (!Number.isFinite(seq)) return;
		if (client.inFlightSeq !== null && seq >= client.inFlightSeq) {
			client.inFlightSeq = null;
			if (client.pendingFrame) {
				const pending = client.pendingFrame;
				client.pendingFrame = undefined;
				this.deliverFrame(client, pending.seq, pending.raw);
			}
		}
	}

	private onController(client: Client, msg: any) {
		const token = typeof msg.token === "string" ? msg.token : "";
		if (!token) {
			this.send(client, { type: "controller", ok: false, error: "missing_token" });
			return;
		}
		const ok = this.controller.bindConnection(this.sessionId, token, client.id);
		if (!ok) {
			this.send(client, { type: "controller", ok: false, error: "not_controller" });
			return;
		}
		client.controllerBound = true;
		this.send(client, { type: "controller", ok: true, state: this.controller.state(this.sessionId) });
		this.broadcastController();
	}

	private async onInput(client: Client, msg: any) {
		if (!this.controller.canInput(this.sessionId, client.id)) {
			this.send(client, { type: "error", code: "not_controller", message: "未接管该会话或接管已失效，输入被拒绝" });
			return;
		}
		const safe = sanitizeInputMessage(msg);
		if (!safe) {
			this.send(client, { type: "error", code: "invalid_input", message: "输入事件格式无效" });
			return;
		}
		if (!this.upstream || this.upstream.readyState !== WebSocket.OPEN) {
			this.send(client, { type: "error", code: "stream_unavailable", message: "实时画面未连接" });
			return;
		}
		try {
			this.upstream.send(JSON.stringify(safe));
		} catch { /* ignore */ }
	}

	// ---------------------------------------------------------------- upstream


	private async ensureUpstream() {
		if (this.closed || this.clients.size === 0) return;
		if (this.upstream && this.upstream.readyState === WebSocket.OPEN) return;
		if (this.reconnecting) return;
		this.reconnecting = true;
		try {
			const port = await this.manager.ensureStreamPort(this.sessionId);
			if (this.closed || this.clients.size === 0) return;
			await this.connectUpstream(port);
		} catch (err) {
			const noTabs = err instanceof GatewayError && err.code === "no_tabs";
			this.broadcast({ type: "status", connected: false, error: noTabs ? "no_tabs" : "stream_unavailable" });
			this.scheduleReconnect(noTabs ? 2500 : 600);
		} finally {
			this.reconnecting = false;
		}
	}

	private connectUpstream(port: number): Promise<void> {
		return new Promise((resolve) => {
			const maxFps = Math.max(1, this.manager.streamDefaults(this.sessionId).maxFps);
			const ws = new WebSocket(`ws://127.0.0.1:${port}/?maxFps=${maxFps}`, { perMessageDeflate: false, maxPayload: 32 * 1024 * 1024 });
			this.upstream = ws;
			this.upstreamPort = port;
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			ws.on("open", () => {
				done();
			});
			ws.on("message", (data) => this.onUpstreamMessage(data));
			ws.on("close", () => {
				if (this.upstream === ws) this.upstream = undefined;
				done();
				if (!this.closed) {
					this.broadcast({ type: "status", connected: false });
					if (this.clients.size > 0) this.scheduleReconnect();
				}
			});
			ws.on("error", () => {
				if (this.upstream === ws) this.upstream = undefined;
				done();
				if (!this.closed && this.clients.size > 0) this.scheduleReconnect();
			});
			setTimeout(done, 5000);
		});
	}

	private scheduleReconnect(delayMs = 600) {
		if (this.closed || this.reconnectTimer) return;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			if (this.closed || this.clients.size === 0) return;
			void this.ensureUpstream();
		}, delayMs);
		this.reconnectTimer.unref?.();
	}

	private onUpstreamMessage(data: unknown) {
		const raw = String(data);
		let msg: any;
		try {
			msg = JSON.parse(raw);
		} catch {
			return;
		}
		if (!msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "frame": {
				const seq = typeof msg.seq === "number" ? msg.seq : 0;
				this.lastFrame = { seq, raw };
				const now = Date.now();
				for (const client of this.clients.values()) {
					if (client.pacing === "ack") {
						if (client.inFlightSeq !== null) {
							client.pendingFrame = { seq, raw };
						} else if (this.shouldSendFrame(client, now)) {
							this.deliverFrame(client, seq, raw);
						} else {
							client.pendingFrame = { seq, raw };
						}
					} else {
						if (!this.shouldSendFrame(client, now)) continue;
						this.deliverFrame(client, seq, raw);
					}
				}
				return;
			}
			case "status": {
				const vp = this.manager.viewportInfo();
				const statusMsg = {
					type: "status",
					connected: Boolean(msg.connected),
					viewportWidth: vp.width,
					viewportHeight: vp.height,
					deviceScaleFactor: vp.dpr,
					mobile: vp.mobile,
					screencasting: Boolean(msg.screencasting),
					engine: typeof msg.engine === "string" ? msg.engine : "chrome",
				};
				this.lastStatus = statusMsg;
				this.broadcast(statusMsg);
				return;
			}
			case "url": {
				const rawUrl = String(msg.url ?? msg.href ?? msg.frameUrl ?? "");
				if (rawUrl) {
					const safe = sanitizeUrl(rawUrl);
					this.lastUrl = safe;
					this.broadcast({ type: "url", url: safe });
				}
				return;
			}
			case "tabs":
			case "console":
				// Deliberately dropped: upstream `tabs` includes every session's tabs and console may carry secrets.
				return;
			default:
				return;
		}
	}

	private shouldSendFrame(client: Client, now: number): boolean {
		if (client.maxFps <= 0) return true;
		const interval = 1000 / client.maxFps;
		if (now - client.lastFrameAt + 2 < interval) return false;
		client.lastFrameAt = now;
		return true;
	}

	private deliverFrame(client: Client, seq: number, raw: string) {
		if (client.pacing === "ack") {
			if (client.inFlightSeq !== null) {
				client.pendingFrame = { seq, raw };
				return;
			}
			client.inFlightSeq = seq;
		}
		this.send(client, raw);
	}

	private broadcast(msg: unknown) {
		const text = JSON.stringify(msg);
		for (const client of this.clients.values()) this.send(client, text);
	}

	broadcastController() {
		this.broadcast({ type: "controller", state: this.controller.state(this.sessionId) });
	}

	broadcastFileChooser(sessionId: string, event: { tabId: string; backendNodeId: number }) {
		if (sessionId === this.sessionId) this.broadcast({ type: "file_chooser", ...event });
	}

	private closeUpstream() {
		if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
		const ws = this.upstream;
		this.upstream = undefined;
		if (ws) {
			try { ws.close(); } catch { /* ignore */ }
		}
	}

	destroy() {
		this.closed = true;
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.closeUpstream();
		for (const client of [...this.clients.values()]) {
			try { client.ws.close(1001, "session closed"); } catch { /* ignore */ }
		}
		this.clients.clear();
	}
}

function num(value: unknown, min: number, max: number): number | undefined {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n)) return undefined;
	return Math.min(max, Math.max(min, n));
}

/** Whitelist and bound upstream input events before forwarding. */
function sanitizeInputMessage(msg: any): Record<string, unknown> | undefined {
	if (msg.type === "input_mouse") {
		const eventType = String(msg.eventType ?? "");
		if (!["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"].includes(eventType)) return undefined;
		const x = num(msg.x, 0, 10000);
		const y = num(msg.y, 0, 10000);
		if (x === undefined || y === undefined) return undefined;
		const button = ["left", "right", "middle", "none"].includes(msg.button) ? msg.button : "left";
		const out: Record<string, unknown> = {
			type: "input_mouse",
			eventType,
			x,
			y,
			button,
			clickCount: num(msg.clickCount, 0, 3) ?? 1,
		};
		if (eventType === "mouseWheel") {
			out.deltaX = num(msg.deltaX, -10000, 10000) ?? 0;
			out.deltaY = num(msg.deltaY, -10000, 10000) ?? 0;
			out.button = "none";
		}
		return out;
	}
	if (msg.type === "input_keyboard") {
		const eventType = String(msg.eventType ?? "");
		if (!["keyDown", "keyUp", "char"].includes(eventType)) return undefined;
		const key = typeof msg.key === "string" ? msg.key.slice(0, 32) : "";
		if (!key) return undefined;
		const out: Record<string, unknown> = { type: "input_keyboard", eventType, key };
		if (typeof msg.text === "string") out.text = msg.text.slice(0, 128);
		if (typeof msg.code === "string") out.code = msg.code.slice(0, 32);
		return out;
	}
	if (msg.type === "input_touch") {
		const eventType = String(msg.eventType ?? "");
		if (!["touchStart", "touchMove", "touchEnd", "touchCancel"].includes(eventType)) return undefined;
		const rawPoints = Array.isArray(msg.touchPoints) ? msg.touchPoints.slice(0, 5) : [];
		const touchPoints = [];
		for (const p of rawPoints) {
			if (!p || typeof p !== "object") continue;
			const x = num((p as any).x, 0, 10000);
			const y = num((p as any).y, 0, 10000);
			if (x === undefined || y === undefined) continue;
			touchPoints.push({
				x,
				y,
				id: num((p as any).id, 0, 10) ?? 0,
				radiusX: num((p as any).radiusX, 0, 200) ?? 1,
				radiusY: num((p as any).radiusY, 0, 200) ?? 1,
				force: num((p as any).force, 0, 1) ?? 1,
			});
		}
		return { type: "input_touch", eventType, touchPoints };
	}
	return undefined;
}

/** Registry of bridges, one per session with active viewers. */
export class StreamManager {
	private readonly bridges = new Map<string, StreamBridge>();

	constructor(private readonly manager: SessionManager, private readonly controller: ControllerRegistry) {}

	attach(sessionId: string, ws: WebSocket) {
		let bridge = this.bridges.get(sessionId);
		if (!bridge) {
			bridge = new StreamBridge(sessionId, this.manager, this.controller);
			this.bridges.set(sessionId, bridge);
		}
		bridge.attach(ws);
	}

	broadcastController(sessionId: string) {
		this.bridges.get(sessionId)?.broadcastController();
	}

	broadcastFileChooser(sessionId: string, event: { tabId: string; backendNodeId: number }) {
		this.bridges.get(sessionId)?.broadcastFileChooser(sessionId, event);
	}

	dropSession(sessionId: string) {
		const bridge = this.bridges.get(sessionId);
		if (bridge) {
			bridge.destroy();
			this.bridges.delete(sessionId);
		}
	}

	stats() {
		const out: Record<string, number> = {};
		for (const [id, bridge] of this.bridges) out[id] = bridge.clientCount;
		return out;
	}

	destroyAll() {
		for (const bridge of this.bridges.values()) bridge.destroy();
		this.bridges.clear();
	}
}
