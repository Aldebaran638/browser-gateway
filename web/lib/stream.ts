/** 实时画面 WebSocket 客户端：自动重连、控制器绑定、输入事件发送。 */
import { getToken } from "./api.js";

export interface StreamReadyInfo {
	sessionId: string;
	controller: { mode: "ai" | "human"; connected: boolean; acquiredAt?: number };
	config: { maxFps: number; quality: number };
}

export interface StreamStatusInfo {
	connected: boolean;
	viewportWidth?: number;
	viewportHeight?: number;
	deviceScaleFactor?: number;
	mobile?: boolean;
	screencasting?: boolean;
	engine?: string;
	error?: string;
}

export interface ControllerState {
	mode: "ai" | "human";
	connected: boolean;
	acquiredAt?: number;
}

export interface FrameMeta {
	deviceWidth: number;
	deviceHeight: number;
	pageScaleFactor?: number;
	offsetTop?: number;
	scrollOffsetX?: number;
	scrollOffsetY?: number;
	timestamp?: number;
}

export interface StreamCallbacks {
	onOpen?(): void;
	onClose?(): void;
	onReady?(info: StreamReadyInfo): void;
	onStatus?(status: StreamStatusInfo): void;
	onUrl?(url: string): void;
	onFrame?(dataUrl: string, meta: FrameMeta, seq: number): void;
	onController?(state: ControllerState): void;
	onBound?(ok: boolean): void;
	onError?(code: string, message: string): void;
	onFileChooser?(event: { tabId: string; backendNodeId: number }): void;
}

export class SessionStream {
	private ws?: WebSocket;
	private closed = false;
	private attempt = 0;
	private reconnectTimer?: number;
	private maxFps: number;
	connected = false;
	wsOpen = false;

	constructor(
		private readonly sessionId: string,
		private readonly cb: StreamCallbacks,
		opts: { maxFps?: number } = {},
	) {
		this.maxFps = opts.maxFps ?? 10;
	}

	connect() {
		if (this.closed) return;
		if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
		const token = getToken();
		const proto = location.protocol === "https:" ? "wss:" : "ws:";
		const url = `${proto}//${location.host}/api/v1/sessions/${encodeURIComponent(this.sessionId)}/stream?token=${encodeURIComponent(token)}`;
		let ws: WebSocket;
		try {
			ws = new WebSocket(url);
		} catch {
			this.scheduleReconnect();
			return;
		}
		this.ws = ws;
		ws.onopen = () => {
			this.connected = true;
			this.wsOpen = true;
			this.attempt = 0;
			this.sendRaw({ type: "config", maxFps: this.maxFps });
			this.cb.onOpen?.();
		};
		ws.onmessage = (ev) => {
			let msg: any;
			try {
				msg = JSON.parse(String(ev.data));
			} catch {
				return;
			}
			if (!msg || typeof msg !== "object") return;
			switch (msg.type) {
				case "ready": {
					if (msg.config?.maxFps !== undefined) this.maxFps = Number(msg.config.maxFps);
					this.cb.onReady?.(msg as StreamReadyInfo);
					break;
				}
				case "status":
					this.cb.onStatus?.(msg as StreamStatusInfo);
					break;
				case "url":
					if (typeof msg.url === "string") this.cb.onUrl?.(msg.url);
					break;
				case "frame":
					if (typeof msg.data === "string") {
						this.cb.onFrame?.(`data:image/jpeg;base64,${msg.data}`, msg.metadata as FrameMeta, Number(msg.seq ?? 0));
					}
					break;
				case "controller":
					if (msg.ok !== undefined) this.cb.onBound?.(Boolean(msg.ok));
					else if (msg.state) this.cb.onController?.(msg.state as ControllerState);
					break;
				case "error":
					this.cb.onError?.(String(msg.code ?? "error"), String(msg.message ?? "实时画面出错"));
					break;
				case "file_chooser":
					if (typeof msg.tabId === "string" && Number.isInteger(Number(msg.backendNodeId))) {
						this.cb.onFileChooser?.({ tabId: msg.tabId, backendNodeId: Number(msg.backendNodeId) });
					}
					break;
				default:
					break;
			}
		};
		ws.onclose = () => {
			this.wsOpen = false;
			this.connected = false;
			this.ws = undefined;
			this.cb.onClose?.();
			this.scheduleReconnect();
		};
		ws.onerror = () => {
			/* close 事件跟随触发 */
		};
	}

	private scheduleReconnect() {
		if (this.closed || this.reconnectTimer) return;
		this.attempt = Math.min(this.attempt + 1, 5);
		const delay = Math.min(5000, 700 * this.attempt);
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = undefined;
			this.connect();
		}, delay);
	}

	close() {
		this.closed = true;
		if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
		this.reconnectTimer = undefined;
		try {
			this.ws?.close();
		} catch { /* ignore */ }
		this.ws = undefined;
	}

	setMaxFps(fps: number) {
		this.maxFps = fps;
		this.sendRaw({ type: "config", maxFps: fps });
	}

	bindController(token: string) {
		this.sendRaw({ type: "controller", token });
	}

	ack(seq: number) {
		this.sendRaw({ type: "ack", seq });
	}

	private sendRaw(msg: unknown): boolean {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
		try {
			this.ws.send(JSON.stringify(msg));
			return true;
		} catch {
			return false;
		}
	}

	inputMouse(eventType: string, x: number, y: number, extra: Record<string, unknown> = {}) {
		this.sendRaw({ type: "input_mouse", eventType, x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, button: "left", clickCount: 1, ...extra });
	}

	inputTouch(eventType: string, points: { x: number; y: number; id: number }[]) {
		this.sendRaw({
			type: "input_touch",
			eventType,
			touchPoints: points.map((p) => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100, id: p.id })),
		});
	}

	inputKey(key: string, text?: string) {
		this.sendRaw({ type: "input_keyboard", eventType: "keyDown", key, ...(text !== undefined ? { text } : {}) });
		this.sendRaw({ type: "input_keyboard", eventType: "keyUp", key });
	}

	inputText(text: string) {
		for (const ch of Array.from(text)) {
			this.sendRaw({ type: "input_keyboard", eventType: "keyDown", key: ch, text: ch });
			this.sendRaw({ type: "input_keyboard", eventType: "keyUp", key: ch });
		}
	}

	/** 在画面的 CSS 像素坐标系中派发滚轮事件（x、y 为页内 CSS 像素）。 */
	inputWheel(x: number, y: number, deltaX: number, deltaY: number) {
		this.sendRaw({ type: "input_mouse", eventType: "mouseWheel", x, y, button: "none", clickCount: 1, deltaX, deltaY });
	}
}
