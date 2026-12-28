/** Minimal Chrome DevTools Protocol client (browser-level) used for health, cleanup, and downloads. */
import { WebSocket } from "ws";

type Listener = (params: any, sessionId?: string) => void;

interface Pending {
	resolve: (value: any) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

export class CdpClient {
	private readonly ws: WebSocket;
	private seq = 0;
	private readonly pending = new Map<number, Pending>();
	private readonly listeners = new Map<string, Set<Listener>>();
	private readonly closeListeners = new Set<() => void>();
	closed = false;

	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.on("message", (data) => this.onMessage(data));
		ws.on("close", () => this.handleClose(new Error("CDP 连接已关闭")));
		ws.on("error", () => { /* close follows */ });
	}

	static connect(wsUrl: string, timeoutMs = 10000): Promise<CdpClient> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
			const timer = setTimeout(() => {
				ws.terminate();
				reject(new Error("连接 Chromium 调试端口超时"));
			}, timeoutMs);
			ws.once("open", () => {
				clearTimeout(timer);
				resolve(new CdpClient(ws));
			});
			ws.once("error", (err) => {
				clearTimeout(timer);
				reject(new Error(`连接 Chromium 调试端口失败：${err.message}`));
			});
		});
	}

	private onMessage(data: unknown) {
		let msg: any;
		try {
			msg = JSON.parse(String(data));
		} catch {
			return;
		}
		if (typeof msg.id === "number" && this.pending.has(msg.id)) {
			const entry = this.pending.get(msg.id)!;
			this.pending.delete(msg.id);
			clearTimeout(entry.timer);
			if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP 命令失败"));
			else entry.resolve(msg.result ?? {});
			return;
		}
		if (typeof msg.method === "string") {
			const set = this.listeners.get(msg.method);
			if (set) {
				for (const cb of [...set]) {
					try { cb(msg.params ?? {}, msg.sessionId); } catch { /* listener errors are ignored */ }
				}
			}
		}
	}

	private handleClose(err: Error) {
		if (this.closed) return;
		this.closed = true;
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(err);
		}
		this.pending.clear();
		for (const cb of [...this.closeListeners]) {
			try { cb(); } catch { /* ignore */ }
		}
		this.closeListeners.clear();
	}

	send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15000): Promise<T> {
		if (this.closed) return Promise.reject(new Error("CDP 连接已关闭"));
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP 命令超时：${method}`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => resolve(v as T),
				reject,
				timer,
			});
			try {
				this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	onClose(cb: () => void): () => void {
		if (this.closed) {
			cb();
			return () => undefined;
		}
		this.closeListeners.add(cb);
		return () => this.closeListeners.delete(cb);
	}

	on(method: string, cb: Listener): () => void {
		let set = this.listeners.get(method);
		if (!set) {
			set = new Set();
			this.listeners.set(method, set);
		}
		set.add(cb);
		return () => set!.delete(cb);
	}

	close() {
		this.closed = true;
		try { this.ws.close(); } catch { /* ignore */ }
	}
}
