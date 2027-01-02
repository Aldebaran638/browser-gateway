/**
 * Session + tab manager. This is the enforcement point for isolation:
 *  - SQLite records every tab the gateway created and which session owns its CDP targetId.
 *  - Every operation reconciles against the live tab list, refuses to act on foreign targets,
 *    binds the session's agent-browser daemon (--pin-tab) to the intended owned tab, and
 *    recreates missing tabs after a browser restart or external close.
 *  - AI operations are refused while a human holds takeover.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config, GatewaySettings } from "../config.ts";
import type { Db, DownloadRow, LogRow, SessionRow, TabRow, UploadRow } from "../db.ts";
import { GatewayError, conflict, forbidden, invalidRequest, notFound, timeoutError, upstreamError } from "../errors.ts";
import { redactText, safeText, sanitizeUrl, scrubUrls, truncate } from "../sanitize.ts";
import type { ChromiumManager } from "./chromium.ts";
import type { ControllerRegistry } from "./controller.ts";
import { AgentBrowser, AbError } from "./ab.ts";
import { sampleResources, type ResourceSnapshot } from "./resources.ts";

interface LiveTab {
	tabId?: string;
	targetId: string;
	url?: string;
	title?: string;
	active?: boolean;
	type?: string;
}

export interface TabView {
	id: string;
	url: string;
	title: string;
	active: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface SessionView {
	id: string;
	label: string | null;
	createdAt: number;
	updatedAt: number;
	controller: { mode: "ai" | "human"; connected: boolean; acquiredAt?: number };
	tabCount: number;
	activeTab: TabView | null;
	quality: number;
	maxFps: number;
}

export interface SnapshotResult {
	tabId: string | null;
	url: string;
	title: string;
	snapshot: string;
	refs: Record<string, unknown>;
}

interface LogInput {
	sessionId?: string | null;
	action: string;
	tabId?: string | null;
	url?: string | null;
	ok: boolean;
	errorCode?: string | null;
	error?: string | null;
	durationMs?: number | null;
	detail?: string | null;
}

const REF_PATTERN = /^[^\n\r\0]{1,512}$/;

const signInHosts = new Set(["odc.officeapps.live.com", "login.live.com", "login.microsoftonline.com", "login.microsoft.com", "account.live.com"]);

/** An Edge login without an opener must have exactly one human-controlled profile tab. */
export function edgeSignInOwner(url: string, tabs: TabRow[], controller: ControllerRegistry) {
	if (!URL.canParse(url)) return undefined;
	const target = new URL(url);
	if (target.protocol !== "https:" || !signInHosts.has(target.hostname) || target.port || target.username || target.password) return undefined;
	const profiles = tabs.filter(tab => tab.active === 1 && tab.url === "edge://settings/profiles" && controller.isHuman(tab.session_id));
	return profiles.length === 1 ? profiles[0] : undefined;
}

export class SessionManager {
	private readonly tails = new Map<string, Promise<unknown>>();
	private readonly streamPorts = new Map<string, number>();
	private readonly emulatedTabs = new Map<string, string>();
	private readonly appliedViewports = new Map<string, string>();
	private readonly activeLiveTargets = new Map<string, string>();
	private reconciledPort = 0;
	private recoverPromise?: Promise<void>;
	private trimTimer?: NodeJS.Timeout;
	private logHandler?: (row: LogRow) => void;
	private fileChooserHandler?: (sessionId: string, event: { tabId: string; backendNodeId: number }) => void;
	private readonly pendingChoosers = new Map<string, { tabId: string; targetId: string; backendNodeId: number; at: number }>();
	private popupsReady = false;

	constructor(
		private readonly config: Config,
		private readonly db: Db,
		private readonly chromium: ChromiumManager,
		private readonly controller: ControllerRegistry,
	) {
		this.chromium.on("restarted", () => {
			// The browser is a new process: cached viewport/target state is stale.
			this.resetAllBrowserCaches();
			this.reconciledPort = 0;
			this.ensureRecovered().catch(() => undefined);
		});
		this.chromium.on("down", () => {
			this.resetAllBrowserCaches();
			this.reconciledPort = 0;
		});
		this.chromium.on("targetCreated", (info: any) => this.onTargetCreated(info));
		this.chromium.on("targetInfoChanged", (info: any) => this.onTargetInfoChanged(info));
		this.chromium.on("targetDestroyed", (info: any) => this.onTargetDestroyed(info));
		this.chromium.on("fileChooser", (info: any) => this.onFileChooser(info));
	}

	onLog(cb: (row: LogRow) => void) {
		this.logHandler = cb;
	}

	setFileChooserHandler(cb: (sessionId: string, event: { tabId: string; backendNodeId: number }) => void) {
		this.fileChooserHandler = cb;
	}

	private onFileChooser(info: any): void {
		const targetId = typeof info?.targetId === "string" ? info.targetId : "";
		const backendNodeId = Number(info?.backendNodeId);
		if (!targetId || !Number.isInteger(backendNodeId)) return;
		const tab = this.db.findTabByTarget(targetId);
		if (!tab) return;
		const event = { tabId: tab.id, backendNodeId };
		this.pendingChoosers.set(tab.session_id, { ...event, targetId, at: Date.now() });
		this.record({ sessionId: tab.session_id, action: "human.file_chooser", tabId: tab.id, ok: true });
		this.fileChooserHandler?.(tab.session_id, event);
	}

	async start() {
		await this.ensureRecovered();
		this.popupsReady = true;
		this.trimTimer = setInterval(() => {
			try { this.db.trimLogs(this.config.settingsValue.logRetentionDays); } catch { /* ignore */ }
		}, 6 * 3600 * 1000);
		this.trimTimer.unref?.();
	}

	async stop() {
		if (this.trimTimer) clearInterval(this.trimTimer);
	}

	get settings(): GatewaySettings {
		return this.config.settingsValue;
	}

	// ---------------------------------------------------------------- popups

	/** A page opened by an owned tab belongs to that tab's session and becomes a tracked tab. */
	private onTargetCreated(info: any): void {
		if (!this.popupsReady || !info || info.type !== "page" || !info.targetId) return;
		const findOwner = () => info.openerId ? this.db.findTabByTarget(String(info.openerId)) :
			this.chromium.getInfo().engine === "edge" ? edgeSignInOwner(String(info.url), this.db.listAllTabs(), this.controller) : undefined;
		const opener = findOwner();
		if (!opener || this.db.findTabByTarget(String(info.targetId))) return;
		const sessionId = opener.session_id;
		void this.queue(sessionId, async () => {
			if (this.db.findTabByTarget(String(info.targetId)) || findOwner()?.id !== opener.id) return;
			const tabs = this.db.listTabs(sessionId);
			const now = Date.now();
			const id = `t_${randomBytes(5).toString("hex")}`;
			const position = tabs.reduce((max, tab) => Math.max(max, tab.position), -1) + 1;
			for (const tab of tabs) if (tab.active) this.db.updateTab(tab.id, { active: 0, updated_at: now });
			this.db.insertTab({
				id,
				session_id: sessionId,
				target_id: String(info.targetId),
				url: String(info.url ?? "about:blank"),
				title: String(info.title ?? ""),
				position,
				active: 1,
				created_at: now,
				updated_at: now,
			});
			this.db.updateSession(sessionId, { active_tab_id: id, updated_at: now });
			this.record({ sessionId, action: "tab.popup", tabId: id, url: String(info.url ?? "about:blank"), ok: true });
			await this.applyEmulationToTab(String(info.targetId)).catch(() => undefined);
			if (this.controller.isHuman(sessionId)) {
				const dir = path.join(this.config.downloadsDir, sessionId, "manual");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				await this.chromium.setTabDownloadDir(String(info.targetId), dir).catch(() => undefined);
			}
			const session = this.mustSession(sessionId);
			const ab = this.abFor(session);
			const bound = await ab.run(["tab", String(info.targetId)], { timeoutMs: this.cmdTimeout }).catch(() => undefined);
			if (bound?.ok) await this.syncKeepLive(sessionId, ab, String(info.targetId)).catch(() => undefined);
		}).catch(() => undefined);
	}

	private onTargetInfoChanged(info: any): void {
		if (!info?.targetId || !info.url) return;
		const tab = this.db.findTabByTarget(String(info.targetId));
		if (!tab) {
			// Edge may first announce a blank target and only later set the login URL.
			if (!info.openerId && String(info.url).startsWith("https://")) this.onTargetCreated(info);
			return;
		}
		const url = String(info.url);
		const title = String(info.title ?? tab.title);
		if (url === tab.url && title === tab.title) return;
		this.db.updateTab(tab.id, { url, title, updated_at: Date.now() });
	}

	private onTargetDestroyed(info: any): void {
		const targetId = typeof info?.targetId === "string" ? info.targetId : "";
		if (!targetId) return;
		const tab = this.db.findTabByTarget(targetId);
		if (!tab) return;
		const sessionId = tab.session_id;
		void this.queue(sessionId, async () => {
			const fresh = this.db.getTab(tab.id);
			if (!fresh) return;
			this.db.deleteTab(fresh.id);
			const rest = this.db.listTabs(sessionId);
			const now = Date.now();
			if (fresh.active === 1 || this.mustSession(sessionId).active_tab_id === fresh.id) {
				const next = rest.find((item) => item.position > fresh.position) ?? rest[rest.length - 1];
				for (const item of rest) this.db.updateTab(item.id, { active: item.id === next?.id ? 1 : 0, updated_at: now });
				this.db.updateSession(sessionId, { active_tab_id: next?.id ?? null, updated_at: now });
			}
			if (this.controller.isHuman(sessionId)) {
				const active = rest.find(item => item.id === this.mustSession(sessionId).active_tab_id);
				if (active) await this.manualDownloads(sessionId, active.target_id);
			}
			this.activeLiveTargets.delete(sessionId);
		}).catch(() => undefined);
	}

	// ---------------------------------------------------------------- utilities

	private get cmdTimeout() {
		return this.settings.commandTimeoutMs;
	}

	private queue<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.tails.get(sessionId) ?? Promise.resolve();
		const run = prev.catch(() => undefined).then(fn);
		const tail = run.catch(() => undefined);
		this.tails.set(sessionId, tail);
		void tail.finally(() => {
			if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId);
		});
		return run;
	}

	private mustSession(id: string): SessionRow {
		const session = this.db.getSession(id);
		if (!session) throw notFound("会话不存在");
		return session;
	}

	private qualityFor(session: SessionRow): number {
		return session.quality ?? this.settings.streamQuality;
	}

	private maxFpsFor(session: SessionRow): number {
		return session.max_fps ?? this.settings.defaultMaxFps;
	}

	private abFor(session: SessionRow): AgentBrowser {
		const quality = this.qualityFor(session);
		return new AgentBrowser(`gw_${session.id}`, this.chromium.port, this.config.socketDir, {
			AGENT_BROWSER_STREAM_QUALITY: String(quality),
		});
	}

	private record(input: LogInput) {
		try {
			const row: Omit<LogRow, "id"> = {
				ts: Date.now(),
				session_id: input.sessionId ?? null,
				action: input.action,
				tab_id: input.tabId ?? null,
				url: input.url ? sanitizeUrl(input.url) : null,
				ok: input.ok ? 1 : 0,
				error_code: input.errorCode ? safeText(input.errorCode, 64) : null,
				error: input.error ? safeText(input.error, 300) : null,
				duration_ms: input.durationMs ?? null,
				detail: input.detail ? safeText(input.detail, 300) : null,
			};
			const id = this.db.insertLog(row);
			this.logHandler?.({ ...row, id });
		} catch { /* logging must never break operations */ }
	}

	private tabView(tab: TabRow): TabView {
		return {
			id: tab.id,
			url: sanitizeUrl(tab.url),
			title: tab.title,
			active: tab.active === 1,
			createdAt: tab.created_at,
			updatedAt: tab.updated_at,
		};
	}

	private sessionView(session: SessionRow): SessionView {
		const tabs = this.db.listTabs(session.id);
		const active = tabs.find((t) => t.id === session.active_tab_id) ?? tabs.find((t) => t.active === 1) ?? null;
		return {
			id: session.id,
			label: session.label,
			createdAt: session.created_at,
			updatedAt: session.updated_at,
			controller: this.controller.state(session.id),
			tabCount: tabs.length,
			activeTab: active ? this.tabView(active) : null,
			quality: this.qualityFor(session),
			maxFps: this.maxFpsFor(session),
		};
	}

	private normalizeError(err: unknown): GatewayError {
		if (err instanceof GatewayError) return err;
		if (err instanceof AbError) return this.mapAbError(err.code, err.message);
		if (err instanceof Error) return upstreamError(safeText(err.message || "浏览器操作失败", 300));
		return upstreamError("浏览器操作失败");
	}

	private mapAbError(code: string | undefined, message: string | undefined): GatewayError {
		const msg = safeText(message ?? "浏览器命令失败", 300);
		switch (code) {
			case "tab_gone":
				return new GatewayError("tab_gone", 410, "目标标签页已失效，请重新打开或切换标签页");
			case "tab_locked":
				return new GatewayError("tab_locked", 409, "目标标签页正被其他会话锁定");
			case "file_not_found":
				return invalidRequest("上传文件不存在或已清理");
			case "not_file_input":
				return invalidRequest("目标元素不是文件输入框");
			case "timeout":
				return timeoutError(msg);
			case "invalid_url":
			case "invalid_args":
				return invalidRequest(msg);
			default:
				return new GatewayError("browser_error", 502, msg || "浏览器命令失败");
		}
	}

	// ---------------------------------------------------------------- recovery

	private async ensureRecovered() {
		if (!this.chromium.running) await this.chromium.ensure();
		const port = this.chromium.port;
		if (this.reconciledPort === port) return;
		this.recoverPromise ??= this.recoverAll(port).finally(() => { this.recoverPromise = undefined; });
		await this.recoverPromise;
	}

	private async recoverAll(port: number) {
		// Close browser pages the gateway never created (crash leftovers / restored session tabs).
		const owned = new Set(this.db.listAllTabs().map((t) => t.target_id));
		await this.chromium.closeOrphanTargets(owned);
		for (const session of this.db.listSessions()) {
			await this.queue(session.id, async () => {
				try {
					await this.reconcileLocked(session.id);
				} catch (err) {
					this.record({
						sessionId: session.id,
						action: "recover",
						ok: false,
						errorCode: this.normalizeError(err).code,
						error: this.normalizeError(err).message,
					});
				}
			});
		}
		if (this.chromium.port === port) this.reconciledPort = port;
	}

	/** Ask the agent-browser daemon for its tab list; recreate missing owned tabs; bind active. */
	private resetAllBrowserCaches() {
		this.streamPorts.clear();
		this.appliedViewports.clear();
		this.emulatedTabs.clear();
		this.activeLiveTargets.clear();
	}

	/**
	 * Chrome throttles background tabs: animations stop and screenshots/stream frames stall.
	 * Keep each session's active tab live so background sessions still render; throttle the previous one.
	 */
	private async syncKeepLive(sessionId: string, ab: AgentBrowser, activeTarget: string | undefined): Promise<void> {
		const prev = this.activeLiveTargets.get(sessionId);
		if (!activeTarget) {
			this.activeLiveTargets.delete(sessionId);
			return;
		}
		if (prev === activeTarget) return;
		if (prev) {
			await ab.run(["tab", "keep", "throttled", prev], { timeoutMs: 3000 }).catch(() => undefined);
		}
		const res = await ab.run(["tab", "keep", "live"], { timeoutMs: 3000 }).catch(() => undefined);
		if (res && res.ok) this.activeLiveTargets.set(sessionId, activeTarget);
		else if (prev) this.activeLiveTargets.delete(sessionId);
	}

	private resetDaemonCaches(sessionId: string) {
		this.streamPorts.delete(sessionId);
		this.appliedViewports.delete(sessionId);
		for (const t of this.db.listTabs(sessionId)) this.emulatedTabs.delete(t.target_id);
	}

	/** Close every agent-browser session daemon (gateway shutdown). */
	async closeAllDaemons(): Promise<void> {
		if (!this.chromium.port) return;
		await Promise.all(
			this.db.listSessions().map(async (session) => {
				const ab = this.abFor(session);
				await ab.run(["close"], { timeoutMs: 4000 }).catch(() => undefined);
			}),
		);
	}

	private async reconcileLocked(sessionId: string): Promise<{ ab: AgentBrowser; tabs: TabRow[]; active: TabRow | null }> {
		const session = this.mustSession(sessionId);
		let ab = this.abFor(session);
		let tabs = this.db.listTabs(sessionId);
		if (!tabs.length) {
			// Nothing to reconcile yet. Avoid touching the daemon: with --pin-tab an unbound daemon
			// opens a fresh tab on first attach, which would leak an unowned page.
			return { ab, tabs: [], active: null };
		}

		let list = await ab.run(["tab", "list"], { timeoutMs: this.cmdTimeout });
		if (!list.ok) {
			// Stale daemon or broken CDP connection: restart the daemon once and retry.
			await ab.run(["close"], { timeoutMs: 5000 }).catch(() => undefined);
			this.resetDaemonCaches(sessionId);
			ab = this.abFor(this.mustSession(sessionId));
			list = await ab.run(["tab", "list"], { timeoutMs: this.cmdTimeout });
			if (!list.ok) throw this.mapAbError(list.code, list.message);
		}

		let live: LiveTab[] = Array.isArray(list.data?.tabs) ? (list.data.tabs as LiveTab[]) : [];
		let liveByTarget = new Map(live.map((t) => [t.targetId, t]));
		const now = Date.now();
		let changed = false;

		for (const tab of tabs) {
			const l = liveByTarget.get(tab.target_id);
			if (!l) continue;
			if ((l.url ?? tab.url) !== tab.url || (l.title ?? tab.title) !== tab.title) {
				this.db.updateTab(tab.id, { url: l.url ?? tab.url, title: l.title ?? tab.title, updated_at: now });
			}
		}

		// `--pin-tab` on a daemon without a live binding auto-opens a blank tab and makes it active.
		// If that active tab isn't recorded in the database it's an orphan from this attach: reuse it
		// for a missing tab, otherwise close it so it never steals focus from real session tabs.
		const ownedGlobally = new Set(this.db.listAllTabs().map((t) => t.target_id));
		let orphan: LiveTab | null = live.find((t) => t.active === true && !ownedGlobally.has(t.targetId)) ?? null;

		const ensureViewportOnActive = async () => {
			if (this.appliedViewports.get(sessionId) === this.viewportKey()) return;
			await this.setViewportOn(ab);
			this.appliedViewports.set(sessionId, this.viewportKey());
		};

		for (const tab of tabs) {
			if (liveByTarget.has(tab.target_id)) continue;
			const url = this.isRestorableUrl(tab.url) ? tab.url : "about:blank";
			let targetId: string;
			if (orphan) {
				targetId = orphan.targetId;
				orphan = null;
			} else {
				const created = await ab.run(["tab", "new", "about:blank"], { timeoutMs: this.cmdTimeout });
				if (!created.ok) throw this.mapAbError(created.code, created.message);
				targetId = typeof created.data?.targetId === "string" ? created.data.targetId : "";
				if (!targetId) throw upstreamError("重建标签页失败");
			}
			await this.applyEmulationToTab(targetId);
			await ensureViewportOnActive();
			if (url !== "about:blank") {
				const nav = await ab.run(["open", url], { timeoutMs: this.cmdTimeout });
				if (!nav.ok) throw this.mapAbError(nav.code, nav.message);
				await ab.run(["wait", "--load", "load", "--timeout", "10000"], { timeoutMs: 15000 }).catch(() => undefined);
			}
			this.db.updateTab(tab.id, { target_id: targetId, url, updated_at: now });
			liveByTarget.set(targetId, { targetId, url, title: tab.title, active: true });
			changed = true;
		}

		if (orphan) {
			await ab.run(["tab", "close", orphan.targetId], { timeoutMs: 5000 }).catch(() => undefined);
			changed = true;
		}

		tabs = this.db.listTabs(sessionId);
		if (changed) {
			const relist = await ab.run(["tab", "list"], { timeoutMs: this.cmdTimeout });
			if (!relist.ok) throw this.mapAbError(relist.code, relist.message);
			live = Array.isArray(relist.data?.tabs) ? (relist.data.tabs as LiveTab[]) : [];
			liveByTarget = new Map(live.map((t) => [t.targetId, t]));
		}

		const freshSession = this.mustSession(sessionId);
		let active = tabs.find((t) => t.id === freshSession.active_tab_id) ?? tabs.find((t) => t.active === 1) ?? tabs[0] ?? null;
		if (active) {
			if (freshSession.active_tab_id !== active.id) {
				this.db.updateSession(sessionId, { active_tab_id: active.id, updated_at: now });
			}
			for (const t of tabs) {
				const want = t.id === active.id ? 1 : 0;
				if (t.active !== want) this.db.updateTab(t.id, { active: want, updated_at: now });
			}
			const ownedTargets = new Set(tabs.map((t) => t.target_id));
			const liveActive = live.find((t) => t.active)?.targetId;
			const boundCorrectly = Boolean(liveActive && ownedTargets.has(liveActive) && liveActive === active.target_id);
			if (!boundCorrectly) {
				// Fail closed: never let the daemon keep acting on a tab this session doesn't own.
				if (!liveByTarget.has(active.target_id)) {
					throw new GatewayError("tab_gone", 410, "目标标签页已失效，请重试");
				}
				const sw = await ab.run(["tab", active.target_id], { timeoutMs: this.cmdTimeout });
				if (!sw.ok) throw this.mapAbError(sw.code, sw.message);
			}
			active = this.db.getTab(active.id) ?? active;
		} else if (freshSession.active_tab_id) {
			this.db.updateSession(sessionId, { active_tab_id: null, updated_at: now });
		}

		// Existing owned tabs (e.g. adopted after a gateway restart) still need the device viewport.
		if (this.appliedViewports.get(sessionId) !== this.viewportKey()) {
			for (const tab of tabs) {
				const sw = await ab.run(["tab", tab.target_id], { timeoutMs: this.cmdTimeout });
				if (!sw.ok) continue;
				await this.setViewportOn(ab);
				await this.applyEmulationToTab(tab.target_id);
			}
			this.appliedViewports.set(sessionId, this.viewportKey());
			if (active) {
				const sw = await ab.run(["tab", active.target_id], { timeoutMs: this.cmdTimeout });
				if (!sw.ok) throw this.mapAbError(sw.code, sw.message);
			}
		}

		await this.syncEmulation(sessionId);
		await this.syncKeepLive(sessionId, ab, active?.target_id);
		return { ab, tabs: this.db.listTabs(sessionId), active };
	}

	/** Best-effort metadata refresh without recreating anything (used after actions). */
	private async refreshLocked(sessionId: string, ab: AgentBrowser) {
		const res = await ab.run(["tab", "list"], { timeoutMs: 8000 });
		if (!res.ok) return;
		const live: LiveTab[] = Array.isArray(res.data?.tabs) ? res.data.tabs : [];
		const liveByTarget = new Map(live.map((t) => [t.targetId, t]));
		const now = Date.now();
		for (const tab of this.db.listTabs(sessionId)) {
			const l = liveByTarget.get(tab.target_id);
			if (!l) continue;
			if ((l.url ?? tab.url) !== tab.url || (l.title ?? tab.title) !== tab.title) {
				this.db.updateTab(tab.id, { url: l.url ?? tab.url, title: l.title ?? tab.title, updated_at: now });
			}
		}
	}

	private async bindTabLocked(sessionId: string, ab: AgentBrowser, tab: TabRow): Promise<TabRow> {
		const res = await ab.run(["tab", tab.target_id], { timeoutMs: this.cmdTimeout });
		if (!res.ok) throw this.mapAbError(res.code, res.message);
		const now = Date.now();
		for (const t of this.db.listTabs(sessionId)) {
			const want = t.id === tab.id ? 1 : 0;
			if (t.active !== want) this.db.updateTab(t.id, { active: want, updated_at: now });
		}
		this.db.updateSession(sessionId, { active_tab_id: tab.id, updated_at: now });
		await this.syncKeepLive(sessionId, ab, tab.target_id);
		return this.db.getTab(tab.id) ?? tab;
	}

	private mustOwnTab(sessionId: string, tabId: string): TabRow {
		const tab = this.db.getTab(tabId);
		if (!tab || tab.session_id !== sessionId) throw notFound("标签页不存在或不属于该会话");
		return tab;
	}

	private async ensureBoundLocked(
		sessionId: string,
		ab: AgentBrowser,
		active: TabRow | null,
		requestedTabId?: string,
	): Promise<{ ab: AgentBrowser; active: TabRow | null }> {
		if (!requestedTabId) return { ab, active };
		const tab = this.mustOwnTab(sessionId, requestedTabId);
		if (active?.id === tab.id) return { ab, active };
		try {
			const bound = await this.bindTabLocked(sessionId, ab, tab);
			return { ab, active: bound };
		} catch (err) {
			const gerr = this.normalizeError(err);
			if (gerr.code !== "tab_gone") throw gerr;
			const ctx = await this.reconcileLocked(sessionId);
			const refreshed = this.mustOwnTab(sessionId, requestedTabId);
			const bound = await this.bindTabLocked(sessionId, ctx.ab, refreshed);
			return { ab: ctx.ab, active: bound };
		}
	}

	// ---------------------------------------------------------------- URL + input validation

	/** Normalize and validate a navigation URL. Only http/https/about:blank, never internal endpoints. */
	validateUrl(input: unknown, allowInternal = false): string {
		let raw = typeof input === "string" ? input.trim() : "";
		if (!raw) throw invalidRequest("网址不能为空");
		if (raw.length > 4096) throw invalidRequest("网址过长");
		if (raw === "about:blank") return raw;
		if (allowInternal && raw === "edge://settings/profiles") return raw;
		if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) raw = `https://${raw}`;
		let u: URL;
		try {
			u = new URL(raw);
		} catch {
			throw invalidRequest("网址格式无效");
		}
		if (u.protocol !== "http:" && u.protocol !== "https:") {
			throw forbidden("forbidden_url", "只允许访问 http/https 网址");
		}
		if (u.username || u.password) throw forbidden("forbidden_url", "网址中不允许携带用户名或密码");
		const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
		const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		const blockedPorts = new Set<number>([this.config.port]);
		if (this.chromium.port) blockedPorts.add(this.chromium.port);
		const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0";
		if (loopback && blockedPorts.has(port)) throw forbidden("forbidden_url", "禁止访问网关或浏览器内部端口");
		if (["169.254.169.254", "metadata.google.internal", "metadata.goog", "100.100.100.200", "fd00:ec2::254"].includes(host)) {
			throw forbidden("forbidden_url", "禁止访问元数据地址");
		}
		return u.toString();
	}

	private isRestorableUrl(url: string): boolean {
		if (url === "about:blank") return true;
		try {
			this.validateUrl(url);
			return true;
		} catch {
			return false;
		}
	}

	// ---------------------------------------------------------------- emulation

	private viewportKey(): string {
		const v = this.settings.viewport;
		return `${v.width}x${v.height}x${v.dpr}`;
	}

	private pageEmulationKey(): string {
		const s = this.settings;
		return `${s.viewport.mobile ? "m" : "d"}:${s.userAgent}`;
	}

	private async setViewportOn(ab: AgentBrowser): Promise<void> {
		const v = this.settings.viewport;
		const res = await ab.run(["set", "viewport", String(v.width), String(v.height), String(v.dpr)], { timeoutMs: this.cmdTimeout });
		if (!res.ok) throw this.mapAbError(res.code, res.message);
	}

	/** Apply (and remember) the agent-browser session viewport for the configured device profile. */
	private async ensureSessionViewportLocked(sessionId: string, ab: AgentBrowser): Promise<void> {
		const key = this.viewportKey();
		if (this.appliedViewports.get(sessionId) === key) return;
		await this.setViewportOn(ab);
		this.appliedViewports.set(sessionId, key);
	}

	private async applyEmulationToTab(targetId: string): Promise<void> {
		const key = this.pageEmulationKey();
		if (this.emulatedTabs.get(targetId) === key) return;
		const s = this.settings;
		const ok = await this.chromium.applyPageEmulation(targetId, { mobile: s.viewport.mobile, userAgent: s.userAgent });
		if (ok) this.emulatedTabs.set(targetId, key);
	}

	private async syncEmulation(sessionId: string): Promise<void> {
		for (const tab of this.db.listTabs(sessionId)) {
			await this.applyEmulationToTab(tab.target_id);
		}
	}

	/** Re-apply the configured viewport/UA to every session and tab (after a config change). */
	async applyEmulationToAllTabs(): Promise<void> {
		if (!this.chromium.running) return;
		this.emulatedTabs.clear();
		this.appliedViewports.clear();
		for (const session of this.db.listSessions()) {
			await this.queue(session.id, async () => {
				const fresh = this.mustSession(session.id);
				const ab = this.abFor(fresh);
				const tabs = this.db.listTabs(session.id);
				const activeId = fresh.active_tab_id;
				for (const tab of tabs) {
					const sw = await ab.run(["tab", tab.target_id], { timeoutMs: this.cmdTimeout });
					if (!sw.ok) continue;
					this.appliedViewports.delete(session.id);
					await this.ensureSessionViewportLocked(session.id, ab).catch(() => undefined);
					await this.applyEmulationToTab(tab.target_id);
				}
				if (!tabs.length) {
					this.appliedViewports.delete(session.id);
					await this.ensureSessionViewportLocked(session.id, ab).catch(() => undefined);
				} else if (activeId) {
					const active = this.db.getTab(activeId);
					if (active) await ab.run(["tab", active.target_id], { timeoutMs: this.cmdTimeout }).catch(() => undefined);
				}
			});
		}
	}

	private validateRef(ref: unknown): string {
		if (typeof ref !== "string" || !ref.trim()) throw invalidRequest("缺少元素引用");
		const value = ref.trim();
		if (value.length > 512 || !REF_PATTERN.test(value)) throw invalidRequest("元素引用格式无效");
		if (value.startsWith("-")) throw invalidRequest("元素引用不能以 - 开头");
		return value;
	}

	private validateText(text: unknown, max = 4096): string {
		if (typeof text !== "string") throw invalidRequest("缺少文本内容");
		if (text.length > max) throw invalidRequest(`文本过长（最多 ${max} 字符）`);
		return text;
	}

	private validateKey(key: unknown): string {
		if (typeof key !== "string" || !key.length || key.length > 64) throw invalidRequest("按键无效");
		if (!/^(?:(?:Control|Shift|Alt|Meta)\+)*([A-Za-z0-9]|Enter|Return|Tab|Escape|Esc|Backspace|Delete|Insert|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Space|F1|F2|F3|F4|F5|F6|F7|F8|F9|F10|F11|F12)$/.test(key)) {
			throw invalidRequest("按键仅支持常见按键或带 Control/Shift/Alt/Meta 的组合键");
		}
		return key;
	}

	// ---------------------------------------------------------------- operation wrappers

	private async operation<T>(
		sessionId: string,
		action: string,
		meta: { tabId?: string; url?: string; detail?: string },
		fn: (ctx: { ab: AgentBrowser; active: TabRow | null }) => Promise<T>,
		humanToken?: string,
	): Promise<T> {
		this.mustSession(sessionId);
		const assertAccess = () => {
			if (humanToken !== undefined) {
				if (!this.controller.verifyToken(sessionId, humanToken)) throw forbidden("not_controller", "不是当前会话的控制者");
			} else {
				this.controller.assertAi(sessionId);
			}
		};
		assertAccess();
		await this.ensureRecovered();
		return this.queue(sessionId, async () => {
			const started = Date.now();
			let tabId: string | null = meta.tabId ?? null;
			let url: string | null = meta.url ? sanitizeUrl(meta.url) : null;
			try {
				assertAccess();
				const baseCtx = await this.reconcileLocked(sessionId);
				const ctx = await this.ensureBoundLocked(sessionId, baseCtx.ab, baseCtx.active, meta.tabId);
				let result: T;
				try {
					result = await fn({ ab: ctx.ab, active: ctx.active });
				} catch (err) {
					if (err instanceof AbError && err.code === "tab_gone") {
						const retryCtx = await this.reconcileLocked(sessionId);
						const bound = await this.ensureBoundLocked(sessionId, retryCtx.ab, retryCtx.active, meta.tabId);
						result = await fn({ ab: bound.ab, active: bound.active });
					} else {
						throw err;
					}
				}
				const finalTab = this.db.getTab(this.mustSession(sessionId).active_tab_id ?? "") ?? null;
				tabId = meta.tabId ?? finalTab?.id ?? tabId;
				url = meta.url ? sanitizeUrl(meta.url) : finalTab ? sanitizeUrl(finalTab.url) : url;
				this.record({ sessionId, action, tabId, url, ok: true, durationMs: Date.now() - started, detail: meta.detail });
				return result;
			} catch (err) {
				const gerr = this.normalizeError(err);
				this.record({
					sessionId,
					action,
					tabId,
					url,
					ok: false,
					errorCode: gerr.code,
					error: gerr.message,
					durationMs: Date.now() - started,
					detail: meta.detail,
				});
				throw gerr;
			}
		});
	}

	private aiOperation<T>(
		sessionId: string,
		action: string,
		meta: { tabId?: string; url?: string; detail?: string },
		fn: (ctx: { ab: AgentBrowser; active: TabRow | null }) => Promise<T>,
	): Promise<T> {
		return this.operation(sessionId, action, meta, fn);
	}

	private requireActive(sessionId: string, active: TabRow | null): TabRow {
		if (!active) throw new GatewayError("no_tabs", 404, "会话当前没有打开的标签页，请先打开网址或新建标签页");
		void sessionId;
		return this.db.getTab(active.id) ?? active;
	}

	private pageInfo(sessionId: string, tab: TabRow) {
		const fresh = this.db.getTab(tab.id) ?? tab;
		return {
			tabId: fresh.id,
			url: sanitizeUrl(fresh.url),
			title: fresh.title,
			tabs: this.db.listTabs(sessionId).map((t) => this.tabView(t)),
		};
	}

	// ---------------------------------------------------------------- sessions

	/** Stable gateway session for one Aldera plugin session; never shares tabs across principals. */
	pluginSessionFor(principal: string): string {
		const existing = this.db.getPluginSession(principal);
		if (existing && this.db.getSession(existing)) return existing;
		const label = `plugin:${principal.slice(0, 40)}`;
		const reused = this.db.listSessions().find((session) => session.label === label);
		if (reused) {
			this.db.setPluginSession(principal, reused.id);
			return reused.id;
		}
		const created = this.createSession({ label });
		this.db.setPluginSession(principal, created.id);
		return created.id;
	}

	createSession(input: { label?: unknown } = {}): SessionView {
		const id = `s_${randomBytes(5).toString("hex")}`;
		const labelRaw = typeof input.label === "string" ? input.label.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80) : "";
		const now = Date.now();
		this.db.createSession({
			id,
			label: labelRaw || null,
			created_at: now,
			updated_at: now,
			quality: null,
			max_fps: null,
			active_tab_id: null,
		});
		this.record({ sessionId: id, action: "session.create", ok: true });
		return this.sessionView(this.mustSession(id));
	}

	listSessions(): SessionView[] {
		return this.db.listSessions().map((s) => this.sessionView(s));
	}

	getSessionView(id: string): SessionView {
		return this.sessionView(this.mustSession(id));
	}

	async updateSession(id: string, patch: { label?: unknown; quality?: unknown; maxFps?: unknown }): Promise<SessionView> {
		const session = this.mustSession(id);
		const update: { label?: string | null; quality?: number | null; max_fps?: number | null; updated_at: number } = { updated_at: Date.now() };
		if (patch.label !== undefined) {
			update.label = typeof patch.label === "string" ? patch.label.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80) || null : null;
		}
		let qualityChanged = false;
		if (patch.quality !== undefined) {
			if (patch.quality === null || patch.quality === "") {
				update.quality = null;
			} else {
				const q = Number(patch.quality);
				if (!Number.isFinite(q) || q < 20 || q > 95) throw invalidRequest("画质需在 20–95 之间");
				update.quality = Math.round(q);
			}
			qualityChanged = (update.quality ?? this.settings.streamQuality) !== this.qualityFor(session);
		}
		if (patch.maxFps !== undefined) {
			if (patch.maxFps === null || patch.maxFps === "") {
				update.max_fps = null;
			} else {
				const f = Number(patch.maxFps);
				if (!Number.isFinite(f) || f < 1 || f > 30) throw invalidRequest("帧率上限需在 1–30 之间");
				update.max_fps = Math.round(f);
			}
		}
		this.db.updateSession(id, update);
		if (qualityChanged) {
			await this.queue(id, async () => {
				const fresh = this.mustSession(id);
				const ab = this.abFor(fresh);
				await ab.run(["close"], { timeoutMs: 5000 }).catch(() => undefined);
				this.resetDaemonCaches(id);
			});
		}
		this.record({ sessionId: id, action: "session.update", ok: true, detail: Object.keys(patch).join(",") });
		return this.sessionView(this.mustSession(id));
	}

	async deleteSession(id: string): Promise<{ deleted: true }> {
		const session = this.mustSession(id);
		this.controller.forceRelease(id);
		try {
			await this.ensureRecovered();
			await this.queue(id, async () => {
				const ab = this.abFor(session);
				for (const tab of this.db.listTabs(id)) {
					await ab.run(["tab", "close", tab.target_id], { timeoutMs: 5000 }).catch(() => undefined);
				}
				await ab.run(["close"], { timeoutMs: 5000 }).catch(() => undefined);
			});
		} catch { /* browser may be down; DB cleanup still proceeds */ }
		for (const d of this.db.listDownloads(id)) {
			try { rmSync(d.path, { force: true }); } catch { /* ignore */ }
		}
		for (const id2 of [...this.db.listTabs(id).map((t) => t.id)]) this.db.deleteTab(id2);
		this.db.deleteSession(id);
		this.resetDaemonCaches(id);
		try { rmSync(path.join(this.config.uploadsDir, id), { recursive: true, force: true }); } catch { /* ignore */ }
		this.record({ sessionId: id, action: "session.delete", ok: true });
		return { deleted: true };
	}

	// ---------------------------------------------------------------- tabs

	async listTabs(sessionId: string): Promise<TabView[]> {
		this.mustSession(sessionId);
		await this.ensureRecovered();
		return this.queue(sessionId, async () => {
			try {
				await this.reconcileLocked(sessionId);
			} catch { /* fall back to DB state */ }
			return this.db.listTabs(sessionId).map((t) => this.tabView(t));
		});
	}

	async getSessionDetail(sessionId: string) {
		const session = this.mustSession(sessionId);
		await this.ensureRecovered();
		await this.queue(sessionId, async () => {
			try { await this.reconcileLocked(sessionId); } catch { /* ignore */ }
		});
		this.syncHumanDownloads(sessionId);
		const view = this.sessionView(this.mustSession(sessionId));
		return {
			...view,
			tabs: this.db.listTabs(sessionId).map((t) => this.tabView(t)),
			downloads: this.db.listDownloads(sessionId).map((d) => this.downloadView(d)),
		};
	}

	/** Closing the target that set the download path can reset Chromium's default folder. */
	private async manualDownloads(sessionId: string, targetId: string) {
		const dir = path.join(this.config.downloadsDir, sessionId, "manual");
		await this.chromium.setTabDownloadDir(targetId, dir);
	}

	/** Create a new owned tab: start blank, apply emulation/viewport, then navigate. */
	private async createTabLocked(sessionId: string, ab: AgentBrowser, url: string): Promise<string> {
		let targetId = "";
		const existingTabs = this.db.listTabs(sessionId);
		if (!existingTabs.length) {
			// First tab of a session: an unbound pinned daemon opens a blank tab on attach.
			// Reuse that tab instead of creating a second one.
			const list = await ab.run(["tab", "list"], { timeoutMs: this.cmdTimeout });
			const live: LiveTab[] = list.ok && Array.isArray(list.data?.tabs) ? list.data.tabs : [];
			const ownedGlobally = new Set(this.db.listAllTabs().map((t) => t.target_id));
			const auto = live.find((t) => t.active === true && !ownedGlobally.has(t.targetId));
			if (auto) {
				targetId = auto.targetId;
			} else {
				const created = await ab.run(["tab", "new", "about:blank"], { timeoutMs: this.cmdTimeout });
				if (!created.ok) throw new AbError(created.code ?? "browser_error", created.message ?? "打开标签页失败");
				targetId = typeof created.data?.targetId === "string" ? created.data.targetId : "";
			}
		} else {
			const created = await ab.run(["tab", "new", "about:blank"], { timeoutMs: this.cmdTimeout });
			if (!created.ok) throw new AbError(created.code ?? "browser_error", created.message ?? "打开标签页失败");
			targetId = typeof created.data?.targetId === "string" ? created.data.targetId : "";
		}
		if (!targetId) throw upstreamError("创建标签页失败");
		const now = Date.now();
		const position = existingTabs.reduce((m, t) => Math.max(m, t.position), -1) + 1;
		const tabId = `t_${randomBytes(5).toString("hex")}`;
		for (const t of existingTabs) if (t.active) this.db.updateTab(t.id, { active: 0, updated_at: now });
		this.db.insertTab({
			id: tabId,
			session_id: sessionId,
			target_id: targetId,
			url: "about:blank",
			title: "",
			position,
			active: 1,
			created_at: now,
			updated_at: now,
		});
		this.db.updateSession(sessionId, { active_tab_id: tabId, updated_at: now });
		await this.applyEmulationToTab(targetId);
		if (this.controller.isHuman(sessionId)) await this.manualDownloads(sessionId, targetId);
		await this.ensureSessionViewportLocked(sessionId, ab);
		await this.syncKeepLive(sessionId, ab, targetId);
		if (url && url !== "about:blank") {
			const nav = await ab.run(["open", url], { timeoutMs: this.cmdTimeout });
			if (!nav.ok) throw new AbError(nav.code ?? "browser_error", nav.message ?? "导航失败");
			await ab.run(["wait", "--load", "load", "--timeout", "10000"], { timeoutMs: 15000 }).catch(() => undefined);
		}
		await this.refreshLocked(sessionId, ab);
		return tabId;
	}

	async openTab(sessionId: string, url: string, humanToken?: string): Promise<TabView & { tabs: TabView[] }> {
		const target = this.validateUrl(url, humanToken !== undefined);
		return this.operation(sessionId, "tab.new", { url: target }, async (ctx) => {
			const tabId = await this.createTabLocked(sessionId, ctx.ab, target);
			await this.refreshLocked(sessionId, ctx.ab);
			return { ...this.tabView(this.db.getTab(tabId)!), tabs: this.db.listTabs(sessionId).map((t) => this.tabView(t)) };
		}, humanToken);
	}

	async navigate(sessionId: string, url: string, tabId?: string, humanToken?: string): Promise<{ tabId: string; url: string; title: string; tabs: TabView[] }> {
		const target = this.validateUrl(url, humanToken !== undefined);
		return this.operation(sessionId, "navigate", { tabId, url: target }, async (ctx) => {
			if (!ctx.active) {
				const newTabId = await this.createTabLocked(sessionId, ctx.ab, target);
				ctx.active = this.db.getTab(newTabId)!;
			} else {
				await this.applyEmulationToTab(ctx.active.target_id);
				const res = await ctx.ab.run(["open", target], { timeoutMs: this.cmdTimeout });
				if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "导航失败");
				await ctx.ab.run(["wait", "--load", "load", "--timeout", "10000"], { timeoutMs: 15000 }).catch(() => undefined);
				await this.refreshLocked(sessionId, ctx.ab);
			}
			const fresh = ctx.active ? this.db.getTab(ctx.active.id) ?? ctx.active : this.db.listTabs(sessionId)[0];
			return this.pageInfo(sessionId, fresh);
		}, humanToken);
	}

	async closeTab(sessionId: string, tabId: string, humanToken?: string): Promise<{ tabs: TabView[]; activeTab: TabView | null }> {
		this.mustOwnTab(sessionId, tabId);
		return this.operation(sessionId, "tab.close", { tabId }, async (ctx) => {
			const tab = this.mustOwnTab(sessionId, tabId);
			const res = await ctx.ab.run(["tab", "close", tab.target_id], { timeoutMs: this.cmdTimeout });
			if (!res.ok && res.code !== "tab_gone") throw new AbError(res.code ?? "browser_error", res.message ?? "关闭标签页失败");
			this.db.deleteTab(tab.id);
			const rest = this.db.listTabs(sessionId);
			const now = Date.now();
			if (rest.length) {
				const after = rest.find((t) => t.position > tab.position);
				const next = after ?? rest[rest.length - 1];
				for (const t of rest) this.db.updateTab(t.id, { active: t.id === next.id ? 1 : 0, updated_at: now });
				this.db.updateSession(sessionId, { active_tab_id: next.id, updated_at: now });
				const sw = await ctx.ab.run(["tab", next.target_id], { timeoutMs: this.cmdTimeout }).catch(() => undefined);
				if (sw && sw.ok) await this.syncKeepLive(sessionId, ctx.ab, next.target_id);
				if (this.controller.isHuman(sessionId)) await this.manualDownloads(sessionId, next.target_id);
			} else {
				this.db.updateSession(sessionId, { active_tab_id: null, updated_at: now });
				this.activeLiveTargets.delete(sessionId);
			}
			await this.refreshLocked(sessionId, ctx.ab);
			const tabs = this.db.listTabs(sessionId);
			const active = tabs.find((t) => t.id === this.mustSession(sessionId).active_tab_id) ?? tabs[0] ?? null;
			return { tabs: tabs.map((t) => this.tabView(t)), activeTab: active ? this.tabView(active) : null };
		}, humanToken);
	}

	async activateTab(sessionId: string, tabId: string, humanToken?: string): Promise<{ activeTab: TabView; tabs: TabView[] }> {
		this.mustOwnTab(sessionId, tabId);
		return this.operation(sessionId, "tab.activate", { tabId }, async (ctx) => {
			// reconcileLocked restored the session's persisted active tab; now bind the requested one.
			const tab = this.mustOwnTab(sessionId, tabId);
			const bound = await this.bindTabLocked(sessionId, ctx.ab, tab);
			if (this.controller.isHuman(sessionId)) await this.manualDownloads(sessionId, bound.target_id);
			await this.refreshLocked(sessionId, ctx.ab);
			const fresh = this.db.getTab(bound.id) ?? bound;
			return { activeTab: this.tabView(fresh), tabs: this.db.listTabs(sessionId).map((t) => this.tabView(t)) };
		}, humanToken);
	}

	// ---------------------------------------------------------------- page interaction

	private sanitizeSnapshotText(text: string): string {
		return redactText(scrubUrls(text));
	}

	private sanitizeValue(value: unknown): unknown {
		if (typeof value === "string") {
			if (/^https?:\/\//i.test(value)) return sanitizeUrl(value);
			return redactText(value);
		}
		if (Array.isArray(value)) return value.map((v) => this.sanitizeValue(v));
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = this.sanitizeValue(v);
			return out;
		}
		return value;
	}

	private async snapshotLocked(sessionId: string, ab: AgentBrowser): Promise<SnapshotResult> {
		const res = await ab.run(["snapshot", "-i", "-u", "--json"], { timeoutMs: this.cmdTimeout });
		if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "获取页面快照失败");
		await this.refreshLocked(sessionId, ab);
		const active = this.db.listTabs(sessionId).find((t) => t.active === 1) ?? null;
		const raw = res.data ?? {};
		const snapshotText = truncate(this.sanitizeSnapshotText(String(raw.snapshot ?? "")), this.settings.snapshotMaxChars);
		const refs = raw.refs && typeof raw.refs === "object" ? (this.sanitizeValue(raw.refs) as Record<string, unknown>) : {};
		return {
			tabId: active?.id ?? null,
			url: sanitizeUrl(String(raw.origin ?? active?.url ?? "")),
			title: active?.title ?? "",
			snapshot: snapshotText,
			refs,
		};
	}

	async snapshot(sessionId: string, opts: { tabId?: string } = {}): Promise<SnapshotResult> {
		return this.aiOperation(sessionId, "snapshot", { tabId: opts.tabId }, async (ctx) => {
			this.requireActive(sessionId, ctx.active);
			return this.snapshotLocked(sessionId, ctx.ab);
		});
	}

	async click(sessionId: string, opts: { tabId?: string; ref: string }): Promise<SnapshotResult & { clicked: string }> {
		const ref = this.validateRef(opts.ref);
		return this.aiOperation(sessionId, "click", { tabId: opts.tabId, detail: `ref=${ref.slice(0, 80)}` }, async (ctx) => {
			this.requireActive(sessionId, ctx.active);
			const res = await ctx.ab.run(["click", ref], { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "点击失败");
			await new Promise((r) => setTimeout(r, 150));
			let snap: SnapshotResult;
			try {
				snap = await this.snapshotLocked(sessionId, ctx.ab);
			} catch {
				await new Promise((r) => setTimeout(r, 350));
				snap = await this.snapshotLocked(sessionId, ctx.ab);
			}
			return { clicked: ref, ...snap };
		});
	}

	async fill(sessionId: string, opts: { tabId?: string; ref: string; text: string }): Promise<SnapshotResult & { filled: string }> {
		const ref = this.validateRef(opts.ref);
		const text = this.validateText(opts.text);
		return this.aiOperation(sessionId, "fill", { tabId: opts.tabId, detail: `ref=${ref.slice(0, 80)}` }, async (ctx) => {
			this.requireActive(sessionId, ctx.active);
			const res = await ctx.ab.run(["fill", ref, "--", text], { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "输入失败");
			await new Promise((r) => setTimeout(r, 120));
			const snap = await this.snapshotLocked(sessionId, ctx.ab);
			return { filled: ref, ...snap };
		});
	}

	async typeText(sessionId: string, opts: { tabId?: string; ref?: string; text: string }): Promise<SnapshotResult & { typed: number }> {
		const text = this.validateText(opts.text);
		const ref = opts.ref ? this.validateRef(opts.ref) : undefined;
		return this.aiOperation(sessionId, "type", { tabId: opts.tabId, detail: ref ? `ref=${ref.slice(0, 80)}` : "focus" }, async (ctx) => {
			this.requireActive(sessionId, ctx.active);
			const args = ref ? ["type", ref, "--", text] : ["keyboard", "inserttext", "--", text];
			const res = await ctx.ab.run(args, { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "输入失败");
			await new Promise((r) => setTimeout(r, 120));
			const snap = await this.snapshotLocked(sessionId, ctx.ab);
			return { typed: text.length, ...snap };
		});
	}

	async press(sessionId: string, opts: { tabId?: string; key: string }): Promise<SnapshotResult & { pressed: string }> {
		const key = this.validateKey(opts.key);
		return this.aiOperation(sessionId, "press", { tabId: opts.tabId, detail: `key=${key}` }, async (ctx) => {
			this.requireActive(sessionId, ctx.active);
			const res = await ctx.ab.run(["press", "--", key], { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "按键失败");
			await new Promise((r) => setTimeout(r, 150));
			const snap = await this.snapshotLocked(sessionId, ctx.ab);
			return { pressed: key, ...snap };
		});
	}

	async scroll(sessionId: string, opts: { tabId?: string; direction: string; amount?: number }): Promise<{ scrolled: string; amount: number; url: string; title: string }> {
		const direction = opts.direction;
		if (direction !== "up" && direction !== "down") throw invalidRequest("滚动方向仅支持 up 或 down");
		const amount = opts.amount === undefined ? 600 : Number(opts.amount);
		if (!Number.isFinite(amount) || amount < 1 || amount > 10000) throw invalidRequest("滚动距离需在 1–10000 像素之间");
		return this.aiOperation(sessionId, "scroll", { tabId: opts.tabId, detail: `${direction} ${Math.round(amount)}` }, async (ctx) => {
			const active = this.requireActive(sessionId, ctx.active);
			const res = await ctx.ab.run(["scroll", direction, String(Math.round(amount))], { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "滚动失败");
			await new Promise((r) => setTimeout(r, 120));
			await this.refreshLocked(sessionId, ctx.ab);
			const fresh = this.db.getTab(active.id) ?? active;
			return { scrolled: direction, amount: Math.round(amount), url: sanitizeUrl(fresh.url), title: fresh.title };
		});
	}

	async screenshot(sessionId: string, opts: { tabId?: string; fullPage?: boolean; format?: string }): Promise<{
		tabId: string | null;
		url: string;
		title: string;
		mimeType: string;
		data: string;
		bytes: number;
	}> {
		const fullPage = Boolean(opts.fullPage);
		const format = opts.format === "jpeg" || opts.format === "jpg" ? "jpeg" : "png";
		return this.aiOperation(sessionId, "screenshot", { tabId: opts.tabId, detail: `${format}${fullPage ? " full" : ""}` }, async (ctx) => {
			const active = this.requireActive(sessionId, ctx.active);
			const dir = path.join(this.config.tmpDir, "shots");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const file = path.join(dir, `shot_${randomUUID()}${format === "jpeg" ? ".jpg" : ".png"}`);
			const args = ["screenshot"];
			if (fullPage) args.push("--full");
			if (format === "jpeg") args.push("--screenshot-format", "jpeg", "--screenshot-quality", "70");
			args.push(file);
			try {
				const res = await ctx.ab.run(args, { timeoutMs: this.cmdTimeout });
				if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "截图失败");
				const buf = readFileSync(file);
				if (buf.length > 12 * 1024 * 1024) throw upstreamError("截图文件过大");
				await this.refreshLocked(sessionId, ctx.ab);
				const fresh = this.db.getTab(active.id) ?? active;
				return {
					tabId: active.id,
					url: sanitizeUrl(fresh.url),
					title: fresh.title,
					mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
					data: buf.toString("base64"),
					bytes: buf.length,
				};
			} finally {
				try { rmSync(file, { force: true }); } catch { /* ignore */ }
			}
		});
	}

	async waitFor(
		sessionId: string,
		opts: { tabId?: string; text?: string; selector?: string; load?: string; urlPattern?: string; timeoutMs?: number },
	): Promise<{ waited: boolean; condition: string; elapsedMs: number }> {
		const timeoutMs = opts.timeoutMs === undefined ? 10000 : Math.round(Number(opts.timeoutMs));
		if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw invalidRequest("等待时间需在 100–30000 毫秒之间");
		const kinds = [opts.text !== undefined, opts.selector !== undefined, opts.load !== undefined, opts.urlPattern !== undefined].filter(Boolean).length;
		if (kinds !== 1) throw invalidRequest("请且仅请提供 text、selector、load、urlPattern 之一");
		const args = ["wait"];
		let condition = "";
		let detail = "";
		if (opts.text !== undefined) {
			const text = String(opts.text);
			if (!text || text.length > 500 || text.trim().startsWith("-")) throw invalidRequest("等待文本无效");
			args.push("--text", text, "--timeout", String(timeoutMs));
			condition = "text";
			detail = "text";
		} else if (opts.selector !== undefined) {
			const selector = this.validateRef(opts.selector);
			args.push(selector, "--state", "visible", "--timeout", String(timeoutMs));
			condition = "selector";
			detail = `selector=${selector.slice(0, 80)}`;
		} else if (opts.load !== undefined) {
			const load = String(opts.load);
			if (!["load", "domcontentloaded", "networkidle"].includes(load)) throw invalidRequest("load 仅支持 load、domcontentloaded、networkidle");
			args.push("--load", load, "--timeout", String(timeoutMs));
			condition = `load:${load}`;
			detail = `load=${load}`;
		} else {
			const pattern = String(opts.urlPattern);
			if (!pattern || pattern.length > 500 || pattern.trim().startsWith("-")) throw invalidRequest("URL 模式无效");
			args.push("--url", pattern, "--timeout", String(timeoutMs));
			condition = "url";
			detail = "url";
		}
		return this.aiOperation(sessionId, "wait", { tabId: opts.tabId, detail }, async (ctx) => {
			this.requireActive(sessionId, ctx.active);
			const started = Date.now();
			const res = await ctx.ab.run(args, { timeoutMs: timeoutMs + 5000 });
			if (!res.ok) {
				if (/timeout|timed out|超时/i.test(res.message ?? "")) throw timeoutError(`等待超时（${timeoutMs}ms）`);
				throw new AbError(res.code ?? "browser_error", res.message ?? "等待失败");
			}
			await this.refreshLocked(sessionId, ctx.ab);
			return { waited: true, condition, elapsedMs: Date.now() - started };
		});
	}

	async history(sessionId: string, action: "back" | "forward" | "reload", tabId?: string, humanToken?: string): Promise<{ tabId: string; url: string; title: string; tabs: TabView[] }> {
		return this.operation(sessionId, action, { tabId }, async (ctx) => {
			const active = this.requireActive(sessionId, ctx.active);
			const res = await ctx.ab.run([action], { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "历史操作失败");
			await ctx.ab.run(["wait", "--load", "load", "--timeout", "8000"], { timeoutMs: 12000 }).catch(() => undefined);
			await this.refreshLocked(sessionId, ctx.ab);
			const fresh = this.db.getTab(active.id) ?? active;
			return this.pageInfo(sessionId, fresh);
		}, humanToken);
	}

	async extract(sessionId: string, opts: { tabId?: string; offset?: number; keywords?: string[] } = {}): Promise<{ tabId: string; url: string; title: string; contentType: string; content: string; truncated: boolean }> {
		return this.aiOperation(sessionId, "extract", { tabId: opts.tabId }, async (ctx) => {
			const active = this.requireActive(sessionId, ctx.active);
			const res = await ctx.ab.run(["read", "--json"], { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "提取正文失败");
			await this.refreshLocked(sessionId, ctx.ab);
			const fresh = this.db.getTab(active.id) ?? active;
			const text = redactText(String(res.data?.content ?? ""));
			const start = opts.offset ?? 0;
			const size = opts.offset === undefined ? this.settings.extractMaxChars : Math.min(1800, this.settings.extractMaxChars);
			const keywords = opts.keywords ?? [];
			const folded = keywords.length ? text.toLowerCase() : "";
			const hits = keywords.length ? keywords.map(word => folded.indexOf(word.toLowerCase(), start))
				.filter(index => index >= 0).sort((a, b) => a - b) : [start];
			// Keep one context window per distinct match, merging overlaps before returning to the host.
			const parts: string[] = [];
			let cursor = start;
			const width = Math.floor(size / Math.max(hits.length, 1));
			for (const hit of hits) {
				const begin = Math.max(cursor, hit - Math.min(256, Math.floor(width / 3)));
				const end = Math.min(text.length, begin + width);
				if (end > begin) parts.push(text.slice(begin, end));
				cursor = end;
			}
			const content = parts.join("\n…\n");
			const more = content.length > 0 && cursor < text.length;
			return {
				tabId: active.id,
				url: sanitizeUrl(String(res.data?.finalUrl ?? fresh.url)),
				title: fresh.title,
				contentType: String(res.data?.contentType ?? "text/plain"),
				content,
				truncated: Boolean(res.data?.truncated) || more,
				...(opts.offset !== undefined && more ? { nextOffset: cursor } : {}),
			};
		});
	}

	// ---------------------------------------------------------------- files

	/** Store an uploaded file supplied to the gateway API; AI can only reference these files. */
	saveUpload(sessionId: string, filename: string, data: Buffer): UploadRow {
		this.mustSession(sessionId);
		const safeName = sanitizeFilename(filename);
		if (!safeName) throw invalidRequest("文件名无效");
		if (data.length > this.settings.maxUploadBytes) throw invalidRequest("上传文件超过大小限制");
		const id = `u_${randomBytes(6).toString("hex")}`;
		const dir = path.join(this.config.uploadsDir, sessionId, id);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const filePath = path.join(dir, safeName);
		writeFileSync(filePath, data, { mode: 0o600 });
		const row: UploadRow = { id, session_id: sessionId, filename: safeName, path: filePath, size: data.length, created_at: Date.now() };
		this.db.insertUpload(row);
		return row;
	}

	async upload(sessionId: string, opts: { tabId?: string; ref: string; fileIds: string[] }, humanToken?: string): Promise<{ uploaded: number; selector: string; files: string[] }> {
		const ref = this.validateRef(opts.ref);
		if (!Array.isArray(opts.fileIds) || opts.fileIds.length === 0 || opts.fileIds.length > 10) {
			throw invalidRequest("请提供 1–10 个已上传文件的 fileId");
		}
		const rows: UploadRow[] = [];
		for (const fileId of opts.fileIds) {
			if (typeof fileId !== "string") throw invalidRequest("fileId 无效");
			const row = this.db.getUpload(fileId);
			if (!row || row.session_id !== sessionId) throw notFound("上传文件不存在或不属于该会话");
			if (!existsSync(row.path)) throw invalidRequest("上传文件已清理，请重新上传");
			rows.push(row);
		}
		return this.operation(sessionId, "upload", { tabId: opts.tabId, detail: `ref=${ref.slice(0, 60)} files=${rows.length}` }, async (ctx) => {
			this.requireActive(sessionId, ctx.active);
			const res = await ctx.ab.run(["upload", ref, ...rows.map((r) => r.path)], { timeoutMs: this.cmdTimeout });
			if (!res.ok) throw new AbError(res.code ?? "browser_error", res.message ?? "文件上传失败");
			await this.refreshLocked(sessionId, ctx.ab);
			return { uploaded: Number(res.data?.uploaded ?? rows.length), selector: String(res.data?.selector ?? ref), files: rows.map((r) => r.filename) };
		}, humanToken);
	}

	private downloadView(d: DownloadRow) {
		return {
			downloadId: d.id,
			filename: d.filename,
			size: d.size,
			url: d.url ? sanitizeUrl(d.url) : null,
			contentType: d.content_type ?? "application/octet-stream",
			createdAt: d.created_at,
			contentPath: `/api/v1/sessions/${d.session_id}/downloads/${d.id}/content`,
		};
	}

	async download(sessionId: string, opts: { tabId?: string; ref: string }, humanToken?: string): Promise<ReturnType<SessionManager["downloadView"]>> {
		const ref = this.validateRef(opts.ref);
		return this.operation(sessionId, "download", { tabId: opts.tabId, detail: `ref=${ref.slice(0, 60)}` }, async (ctx) => {
			const active = this.requireActive(sessionId, ctx.active);
			const reqId = `d_${randomBytes(5).toString("hex")}`;
			const watchDir = path.join(this.config.tmpDir, `dl-${reqId}`);
			mkdirSync(watchDir, { recursive: true, mode: 0o700 });
			try {
				await this.chromium.setTabDownloadDir(active.target_id, watchDir);
				const beforeUrl = active.url;
				const clickRes = await ctx.ab.run(["click", ref], { timeoutMs: this.cmdTimeout });
				if (!clickRes.ok) throw new AbError(clickRes.code ?? "browser_error", clickRes.message ?? "触发下载失败");
				const deadline = Date.now() + 15000;
				let completed: { path: string; name: string; size: number } | undefined;
				let lastSize = -1;
				let stableSince = 0;
				while (Date.now() < deadline && !completed) {
					const files = readdirSync(watchDir);
					const pending = files.some((f) => f.endsWith(".crdownload") || f.endsWith(".tmp"));
					const ready = files.filter((f) => !f.endsWith(".crdownload") && !f.endsWith(".tmp"));
					for (const name of ready) {
						const p = path.join(watchDir, name);
						const st = statSync(p);
						if (st.size > this.settings.maxDownloadBytes) throw invalidRequest("下载文件超过大小限制");
						if (st.size > 0 && st.size === lastSize) {
							if (!stableSince) stableSince = Date.now();
							if (Date.now() - stableSince >= 250) completed = { path: p, name, size: st.size };
						} else {
							lastSize = st.size;
							stableSince = 0;
						}
						if (completed) break;
					}
					if (completed) break;
					if (!pending && Date.now() - (deadline - 15000) > 2500) {
						// No file and page might have navigated instead of downloading.
						const urls = await ctx.ab.run(["get", "url"], { timeoutMs: 5000 });
						const nowUrl = urls.ok ? String(urls.data?.url ?? "") : "";
						if (nowUrl && nowUrl !== beforeUrl) break;
					}
					await new Promise((r) => setTimeout(r, 150));
				}
				if (!completed) throw timeoutError("等待下载超时，目标可能不是下载链接");
				const filename = sanitizeFilename(completed.name) || `download_${reqId}`;
				const finalDir = path.join(this.config.downloadsDir, sessionId);
				mkdirSync(finalDir, { recursive: true, mode: 0o700 });
				const finalPath = path.join(finalDir, `${reqId}__${filename}`);
				renameSync(completed.path, finalPath);
				const row: DownloadRow = {
					id: reqId,
					session_id: sessionId,
					tab_id: active.id,
					filename,
					path: finalPath,
					size: completed.size,
					url: sanitizeUrl(beforeUrl),
					content_type: guessContentType(filename),
					created_at: Date.now(),
				};
				this.db.insertDownload(row);
				await this.refreshLocked(sessionId, ctx.ab);
				return this.downloadView(row);
			} finally {
				try { rmSync(watchDir, { recursive: true, force: true }); } catch { /* ignore */ }
			}
		}, humanToken);
	}

	listDownloads(sessionId: string) {
		this.mustSession(sessionId);
		this.syncHumanDownloads(sessionId);
		return this.db.listDownloads(sessionId).map((d) => this.downloadView(d));
	}

	/** Downloads clicked by a human in takeover land in the tab's manual folder; import them into records. */
	private syncHumanDownloads(sessionId: string): void {
		const dir = path.join(this.config.downloadsDir, sessionId, "manual");
		if (!existsSync(dir)) return;
		let names: string[] = [];
		try { names = readdirSync(dir); } catch { return; }
		for (const name of names) {
			if (name.endsWith(".crdownload") || name.endsWith(".tmp")) continue;
			const source = path.join(dir, name);
			try {
				const st = statSync(source);
				if (!st.isFile() || st.size === 0 || st.size > this.settings.maxDownloadBytes) continue;
				if (Date.now() - st.mtimeMs < 120) continue;
				const downloadId = `d_${randomBytes(5).toString("hex")}`;
				const filename = sanitizeFilename(name) || `download_${downloadId}`;
				const finalDir = path.join(this.config.downloadsDir, sessionId);
				mkdirSync(finalDir, { recursive: true, mode: 0o700 });
				const finalPath = path.join(finalDir, `${downloadId}__${filename}`);
				renameSync(source, finalPath);
				const active = this.db.getTab(this.mustSession(sessionId).active_tab_id ?? "");
				this.db.insertDownload({
					id: downloadId,
					session_id: sessionId,
					tab_id: active?.id ?? null,
					filename,
					path: finalPath,
					size: st.size,
					url: active?.url ? sanitizeUrl(active.url) : null,
					content_type: guessContentType(filename),
					created_at: Date.now(),
				});
				this.record({ sessionId, action: "human.download", tabId: active?.id ?? null, url: active?.url ?? null, ok: true, detail: `size=${st.size}` });
			} catch { /* ignore individual file errors */ }
		}
	}

	getDownload(sessionId: string, downloadId: string): DownloadRow {
		const row = this.db.getDownload(downloadId);
		if (!row || row.session_id !== sessionId) throw notFound("下载记录不存在");
		if (!existsSync(row.path)) throw notFound("下载文件已不存在");
		return row;
	}

	deleteDownload(sessionId: string, downloadId: string) {
		const row = this.db.getDownload(downloadId);
		if (!row || row.session_id !== sessionId) throw notFound("下载记录不存在");
		try { rmSync(row.path, { force: true }); } catch { /* ignore */ }
		this.db.deleteDownload(downloadId);
		return { deleted: true as const };
	}

	/** Human copy selection: active element selection or page selection; passwords excluded, text never logged. */
	async copySelection(sessionId: string, humanToken: string, tabId?: string): Promise<{ text: string }> {
		return this.operation(sessionId, "human.copy", { tabId, detail: "selection" }, async (ctx) => {
			const active = this.requireActive(sessionId, ctx.active);
			const value = await this.chromium.evaluateOnTab(active.target_id, `(() => {
				const el = document.activeElement;
				if (el?.type === 'password') return '';
				if (el?.selectionStart != null) return String(el.value ?? '').slice(el.selectionStart, el.selectionEnd).slice(0, 65536);
				return (window.getSelection()?.toString() ?? '').slice(0, 65536);
			})()`);
			return { text: String(value ?? "") };
		}, humanToken);
	}

	/** Passive frame metadata: never request input names, contents or focus. */
	async fieldRects(sessionId: string, token: string, tabId: string) {
		const current = () => this.controller.verifyToken(sessionId, token) && this.mustSession(sessionId).active_tab_id === tabId;
		if (!current()) throw forbidden("not_controller", "未接管当前标签页");
		const tab = this.mustOwnTab(sessionId, tabId);
		const rects = await this.chromium.evaluateOnTab(tab.target_id, `Array.from(document.querySelectorAll('input,textarea,[contenteditable=true]'))
			.filter(el => !el.disabled && !el.readOnly && (el.isContentEditable || el.tagName === 'TEXTAREA' || ['text','number','email','tel','password','url','search'].includes(el.type)))
			.map(el => el.getBoundingClientRect()).filter(r => r.width && r.height && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth)
			.slice(0,128).map(r => [r.left/innerWidth,r.top/innerHeight,r.right/innerWidth,r.bottom/innerHeight])`, "passive");
		if (!current() || !Array.isArray(rects)) return [];
		return rects.slice(0, 128).filter(r => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite));
	}

	async selectAll(sessionId: string, token: string, tabId: string) {
		return this.operation(sessionId, "human.select_all", {}, async (ctx) => {
			if (!ctx.active || ctx.active.id !== tabId || !this.controller.verifyToken(sessionId, token)) throw forbidden("not_controller", "未接管当前标签页");
			await this.chromium.evaluateOnTab(ctx.active.target_id, `document.execCommand('selectAll')`);
			return { ok: true };
		}, token);
	}

	/** Complete a page file-chooser request from the human controller. */
	async uploadChooser(sessionId: string, humanToken: string, backendNodeId: number, fileIds: string[]): Promise<{ uploaded: number; files: string[] }> {
		if (!Number.isInteger(backendNodeId) || !Array.isArray(fileIds) || fileIds.length === 0 || fileIds.length > 10) {
			throw invalidRequest("文件选择参数无效");
		}
		return this.operation(sessionId, "human.upload", { detail: `files=${fileIds.length}` }, async () => {
			const chooser = this.pendingChoosers.get(sessionId);
			if (!chooser || chooser.backendNodeId !== backendNodeId || Date.now() - chooser.at > 300_000) throw invalidRequest("文件选择已失效");
			const rows: UploadRow[] = [];
			for (const fileId of fileIds) {
				if (typeof fileId !== "string") throw invalidRequest("fileId 无效");
				const row = this.db.getUpload(fileId);
				if (!row || row.session_id !== sessionId) throw notFound("上传文件不存在或不属于该会话");
				if (!existsSync(row.path)) throw invalidRequest("上传文件已清理，请重新上传");
				rows.push(row);
			}
			await this.chromium.setFileInputFiles(chooser.targetId, backendNodeId, rows.map((row) => row.path));
			this.pendingChoosers.delete(sessionId);
			return { uploaded: rows.length, files: rows.map((row) => row.filename) };
		}, humanToken);
	}

	// ---------------------------------------------------------------- takeover

	/** Wait for in-flight AI work, then hand control to a human (or resume with the same token). */
	async beginTakeover(sessionId: string, existingToken?: string): Promise<{ token: string; acquiredAt: number; resumed: boolean }> {
		this.mustSession(sessionId);
		return this.queue(sessionId, async () => {
			const res = this.controller.claim(sessionId, existingToken);
			this.record({ sessionId, action: "takeover.claim", ok: true, detail: res.resumed ? "resumed" : "new" });
			// Route any human-triggered download for this session's tabs into its manual folder.
			const dir = path.join(this.config.downloadsDir, sessionId, "manual");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			for (const tab of this.db.listTabs(sessionId)) {
				await this.chromium.setTabDownloadDir(tab.target_id, dir).catch(() => undefined);
			}
			return res;
		});
	}

	endTakeover(sessionId: string, token: string) {
		this.mustSession(sessionId);
		this.controller.release(sessionId, token);
		this.pendingChoosers.delete(sessionId);
		this.record({ sessionId, action: "takeover.release", ok: true });
		return this.controller.state(sessionId);
	}

	forceReleaseTakeover(sessionId: string) {
		this.mustSession(sessionId);
		this.controller.forceRelease(sessionId);
		this.record({ sessionId, action: "takeover.force_release", ok: true });
		return this.controller.state(sessionId);
	}

	// ---------------------------------------------------------------- streaming / resources / logs

	/** Port of the session's agent-browser WebSocket stream server (loopback only). */
	async ensureStreamPort(sessionId: string): Promise<number> {
		const cached = this.streamPorts.get(sessionId);
		if (cached) return cached;
		this.mustSession(sessionId);
		await this.ensureRecovered();
		return this.queue(sessionId, async () => {
			const again = this.streamPorts.get(sessionId);
			if (again) return again;
			const ctx = await this.reconcileLocked(sessionId);
			if (!ctx.tabs.length) throw new GatewayError("no_tabs", 404, "会话暂无标签页，无法提供实时画面");
			const res = await ctx.ab.run(["stream", "enable"], { timeoutMs: 10000 });
			if (!res.ok) throw upstreamError("无法开启实时画面");
			const port = Number(res.data?.port);
			if (!Number.isInteger(port) || port <= 0) throw upstreamError("实时画面端口无效");
			this.streamPorts.set(sessionId, port);
			return port;
		});
	}

	invalidateStream(sessionId: string) {
		this.streamPorts.delete(sessionId);
	}

	viewportInfo() {
		const vp = this.settings.viewport;
		return { width: vp.width, height: vp.height, dpr: vp.dpr, mobile: vp.mobile };
	}

	streamDefaults(sessionId: string) {
		const session = this.mustSession(sessionId);
		return { quality: this.qualityFor(session), maxFps: this.maxFpsFor(session) };
	}

	overview() {
		const sessions = this.db.listSessions();
		const tabs = this.db.listAllTabs();
		const info = this.chromium.getInfo();
		const resources = sampleResources(info.pid);
		return {
			browser: info,
			counts: {
				sessions: sessions.length,
				tabs: tabs.length,
				humanControlled: sessions.filter((s) => this.controller.isHuman(s.id)).length,
			},
			controller: {
				registry: "in-memory",
			},
			resources,
			settings: this.settings,
			config: this.config.publicInfo(),
			time: Date.now(),
		};
	}

	resources(): { browser: ReturnType<ChromiumManager["getInfo"]>; resources: ResourceSnapshot } {
		const info = this.chromium.getInfo();
		return { browser: info, resources: sampleResources(info.pid) };
	}

	listLogs(opts: { limit?: number; beforeId?: number; sessionId?: string; ok?: boolean }) {
		this.db.trimLogs(this.settings.logRetentionDays);
		const rows = this.db.listLogs(opts);
		return rows.map((r) => ({
			id: r.id,
			time: r.ts,
			sessionId: r.session_id,
			action: r.action,
			tabId: r.tab_id,
			url: r.url,
			ok: r.ok === 1,
			errorCode: r.error_code,
			error: r.error,
			durationMs: r.duration_ms,
			detail: r.detail,
		}));
	}
}

function sanitizeFilename(name: string): string {
	const base = path.basename(String(name ?? "")).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").replace(/^\.+/, "").trim();
	return base.slice(0, 120);
}

function guessContentType(filename: string): string {
	const ext = path.extname(filename).toLowerCase();
	const map: Record<string, string> = {
		".txt": "text/plain; charset=utf-8",
		".html": "text/html; charset=utf-8",
		".htm": "text/html; charset=utf-8",
		".json": "application/json",
		".csv": "text/csv",
		".pdf": "application/pdf",
		".png": "image/png",
		".jpg": "image/jpeg",
		".jpeg": "image/jpeg",
		".gif": "image/gif",
		".webp": "image/webp",
		".zip": "application/zip",
		".xml": "application/xml",
	};
	return map[ext] ?? "application/octet-stream";
}

export { conflict as takeoverConflict, forbidden as takeoverForbidden };
