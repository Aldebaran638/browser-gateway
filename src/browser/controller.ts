/**
 * Human takeover state machine per session.
 * - mode "ai": only the AI API may read/operate the page; observers can watch the stream.
 * - mode "human": exactly one controller (token + bound WebSocket) may drive input;
 *   all AI reads/operations are refused until control is handed back.
 * Disconnects keep control for a grace period so mobile network blips can reconnect.
 */
import { randomBytes } from "node:crypto";
import { conflict, forbidden } from "../errors.ts";

export type ControlMode = "ai" | "human";

interface Entry {
	mode: ControlMode;
	token?: string;
	acquiredAt?: number;
	disconnectedAt?: number;
	wsConnId?: string;
	graceTimer?: NodeJS.Timeout;
}

export interface ControllerPublicState {
	mode: ControlMode;
	connected: boolean;
	acquiredAt?: number;
}

export class ControllerRegistry {
	private readonly entries = new Map<string, Entry>();
	private onChange?: (sessionId: string) => void;

	constructor(private graceSeconds: number) {}

	configure(graceSeconds: number) {
		this.graceSeconds = Math.max(0, graceSeconds);
	}

	setChangeHandler(cb: (sessionId: string) => void) {
		this.onChange = cb;
	}

	private entry(sessionId: string): Entry {
		let e = this.entries.get(sessionId);
		if (!e) {
			e = { mode: "ai" };
			this.entries.set(sessionId, e);
		}
		return e;
	}

	state(sessionId: string): ControllerPublicState {
		const e = this.entries.get(sessionId);
		if (!e || e.mode === "ai") return { mode: "ai", connected: false };
		return { mode: "human", connected: Boolean(e.wsConnId), acquiredAt: e.acquiredAt };
	}

	verifyToken(sessionId: string, token: string): boolean {
		const e = this.entries.get(sessionId);
		return Boolean(e && e.mode === "human" && typeof token === "string" && token.length > 0 && e.token === token);
	}

	isHuman(sessionId: string): boolean {
		return this.entries.get(sessionId)?.mode === "human";
	}

	/** Throw if AI actions must be blocked (human controller active or taking over). */
	assertAi(sessionId: string) {
		const e = this.entries.get(sessionId);
		if (e && e.mode === "human") {
			throw conflict("human_takeover", "会话处于人工接管中，AI 暂时不能读取或操作页面");
		}
	}

	/** Reserve control for a human. Returns a token that binds the controller's WebSocket. */
	claim(sessionId: string, existingToken?: string): { token: string; acquiredAt: number; resumed: boolean } {
		const e = this.entry(sessionId);
		if (e.mode === "human" && e.token) {
			if (existingToken && existingToken === e.token) {
				return { token: e.token, acquiredAt: e.acquiredAt ?? Date.now(), resumed: true };
			}
			throw conflict("already_taken", "该会话已有其他人工控制者接管中");
		}
		const token = randomBytes(24).toString("base64url");
		e.mode = "human";
		e.token = token;
		e.acquiredAt = Date.now();
		e.disconnectedAt = undefined;
		if (e.graceTimer) { clearTimeout(e.graceTimer); e.graceTimer = undefined; }
		this.onChange?.(sessionId);
		return { token, acquiredAt: e.acquiredAt, resumed: false };
	}

	/** Explicit hand-back to AI. Requires the controller token. */
	release(sessionId: string, token: string) {
		const e = this.entries.get(sessionId);
		if (!e || e.mode !== "human") throw conflict("not_taken", "该会话当前没有人工接管");
		if (!token || token !== e.token) throw forbidden("not_controller", "不是当前会话的控制者");
		this.reset(sessionId);
	}

	/** Internal release (session deleted, admin forced hand-back, grace expiry). */
	forceRelease(sessionId: string) {
		if (this.entries.has(sessionId)) this.reset(sessionId);
	}

	private reset(sessionId: string) {
		const e = this.entries.get(sessionId);
		if (!e) return;
		if (e.graceTimer) clearTimeout(e.graceTimer);
		this.entries.delete(sessionId);
		this.onChange?.(sessionId);
	}

	/** Bind a controller WebSocket as the single active control channel. */
	bindConnection(sessionId: string, token: string, connId: string): boolean {
		const e = this.entries.get(sessionId);
		if (!e || e.mode !== "human" || !e.token || e.token !== token) return false;
		if (e.graceTimer) { clearTimeout(e.graceTimer); e.graceTimer = undefined; }
		e.wsConnId = connId;
		e.disconnectedAt = undefined;
		this.onChange?.(sessionId);
		return true;
	}

	/** Called when a controller WebSocket closes. Starts the grace countdown. */
	unbindConnection(sessionId: string, connId: string) {
		const e = this.entries.get(sessionId);
		if (!e || e.mode !== "human" || e.wsConnId !== connId) return;
		e.wsConnId = undefined;
		e.disconnectedAt = Date.now();
		this.onChange?.(sessionId);
		if (this.graceSeconds <= 0) {
			this.reset(sessionId);
			return;
		}
		e.graceTimer = setTimeout(() => {
			const cur = this.entries.get(sessionId);
			if (cur === e && cur.mode === "human" && !cur.wsConnId) {
				this.reset(sessionId);
			}
		}, this.graceSeconds * 1000);
		e.graceTimer.unref?.();
	}

	/** Verify an input event arrives from the bound controller connection. */
	canInput(sessionId: string, connId: string): boolean {
		const e = this.entries.get(sessionId);
		return Boolean(e && e.mode === "human" && e.wsConnId === connId && e.token);
	}

	clearAll() {
		for (const id of [...this.entries.keys()]) this.reset(id);
	}
}
