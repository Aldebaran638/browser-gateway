/**
 * Lifecycle of the single shared Chromium instance:
 * launch with a private profile + random loopback debugging port, adopt on restart,
 * health checks, crash recovery, and gateway-side CDP helpers (orphan cleanup, downloads).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import type { Config } from "../config.ts";
import type { GuardProxy } from "./guard-proxy.ts";
import { CdpClient } from "./cdp.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface BrowserPublicInfo {
	running: boolean;
	version: string;
	pid: number | null;
	uptimeMs: number;
	restarts: number;
	adopted: boolean;
	headless: boolean;
	engine: "edge" | "chromium";
	profile: string;
}

export const LOGIN_HELP_SCRIPT = `(() => {
  try {
    if (!/(^|\\.)(login\\.live\\.com|login\\.microsoftonline\\.com|login\\.microsoft\\.com|account\\.live\\.com)$/.test(location.hostname)) return;
    try { Object.defineProperty(window, "PublicKeyCredential", { value: undefined, configurable: true }); } catch {}
    try { Object.defineProperty(navigator, "credentials", { get() { return undefined; }, configurable: true }); } catch {}
  } catch {}
})();`;

interface TargetInfo {
	targetId: string;
	type: string;
	title?: string;
	url?: string;
	attached?: boolean;
}

export class ChromiumManager extends EventEmitter {
	private child?: ChildProcess;
	private cdpClient?: CdpClient;
	private cdpPort = 0;
	private version = "";
	private startedAt = 0;
	private restarts = 0;
	private adopted = false;
	private launchPromise?: Promise<void>;
	private monitorTimer?: NodeJS.Timeout;
	private healthFailures = 0;
	private stopping = false;
	private paused = false;
	private relaunchScheduled = false;
	private restartedPending = false;
	private readonly downloadSessions = new Map<string, string>();
	private readonly loginScripted = new Set<string>();
	private readonly fileIntercept = new Set<string>();
	private usesXvfb = false;

	constructor(private readonly config: Config, private readonly guard: GuardProxy) {
		super();
		this.guard.blockPort(config.port);
	}

	get port() {
		return this.cdpPort;
	}

	get running() {
		return Boolean(this.cdpClient && !this.cdpClient.closed);
	}

	get cdp(): CdpClient | undefined {
		return this.cdpClient;
	}

	getInfo(): BrowserPublicInfo {
		return {
			running: this.running,
			version: this.version,
			pid: this.child?.pid ?? null,
			uptimeMs: this.startedAt && this.running ? Date.now() - this.startedAt : 0,
			restarts: this.restarts,
			adopted: this.adopted,
			headless: this.config.headless && !this.usesXvfb,
			engine: /msedge/i.test(path.basename(this.config.chromeBin)) ? "edge" : "chromium",
			profile: this.config.profileDir,
		};
	}

	async ensure(): Promise<void> {
		if (this.running) return;
		this.launchPromise ??= this.launchOrAdopt().finally(() => { this.launchPromise = undefined; });
		try {
			await this.launchPromise;
		} catch (err) {
			this.scheduleRelaunch(1500);
			throw err;
		}
	}

	/** Explicit restart (admin action). Tabs are recreated by the session manager on "restarted". */
	async restart(): Promise<void> {
		this.paused = true;
		try {
			await this.stopBrowser();
		} finally {
			this.paused = false;
		}
		this.restarts++;
		this.restartedPending = true;
		await this.ensure();
		this.flushRestarted();
	}

	private flushRestarted() {
		if (!this.restartedPending) return;
		this.restartedPending = false;
		this.emit("restarted", { restarts: this.restarts });
	}

	private scheduleRelaunch(delayMs = 800) {
		if (this.stopping || this.relaunchScheduled || this.running) return;
		this.relaunchScheduled = true;
		setTimeout(() => {
			this.relaunchScheduled = false;
			if (this.stopping || this.running) return;
			this.restarts++;
			this.restartedPending = true;
			this.ensure()
				.then(() => this.flushRestarted())
				.catch(() => this.scheduleRelaunch(2000));
		}, delayMs).unref?.();
	}

	private async launchOrAdopt() {
		if (this.stopping) throw new Error("浏览器实例正在关闭");
		if (await this.adoptExisting()) return;
		await this.clearStaleProfileOwner();
		await this.launchFresh();
	}

	/**
	 * An Edge/Chromium left alive after a gateway crash can hold the profile lock while its
	 * DevToolsActivePort file is gone, so adopt fails and every relaunch exits early. On Linux,
	 * follow the SingletonLock hostname-pid target and kill it only when its command line owns
	 * this exact profile directory.
	 */
	private async clearStaleProfileOwner() {
		if (process.platform !== "linux") return;
		const lock = path.join(this.config.profileDir, "SingletonLock");
		let target = "";
		try { target = readlinkSync(lock); } catch { return; }
		const split = target.lastIndexOf("-");
		if (split <= 0) return;
		if (target.slice(0, split) !== hostname()) return;
		const pid = Number(target.slice(split + 1));
		if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
		let cmdline = "";
		try { cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch { return; }
		if (!cmdline.includes(`--user-data-dir=${this.config.profileDir}`)) return;
		try { process.kill(pid, "SIGKILL"); } catch { return; }
		for (let attempt = 0; attempt < 30; attempt++) {
			await sleep(100);
			try { process.kill(pid, 0); } catch { return; }
		}
	}

	/** Reconnect to a browser still running from a previous gateway process using our profile. */
	private async adoptExisting(): Promise<boolean> {
		const portFile = path.join(this.config.profileDir, "DevToolsActivePort");
		if (!existsSync(portFile)) return false;
		try {
			const port = Number(readFileSync(portFile, "utf8").split("\n")[0]?.trim());
			if (!Number.isInteger(port) || port <= 0) return false;
			const version = await this.fetchVersion(port, 1500);
			if (!version?.webSocketDebuggerUrl) return false;
			const client = await CdpClient.connect(version.webSocketDebuggerUrl);
			const info = await client.send<{ product: string }>("Browser.getVersion", {}, undefined, 3000);
			this.attachClient(client, port, info.product ?? "", true);
			return true;
		} catch {
			try { rmSync(path.join(this.config.profileDir, "DevToolsActivePort"), { force: true }); } catch { /* ignore */ }
			return false;
		}
	}

	private async fetchVersion(port: number, timeoutMs: number): Promise<{ webSocketDebuggerUrl?: string; Browser?: string } | undefined> {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
			if (!res.ok) return undefined;
			return (await res.json()) as { webSocketDebuggerUrl?: string; Browser?: string };
		} catch {
			return undefined;
		}
	}

	private async launchFresh() {
		const guardPort = this.guard.listenPort || (await this.guard.start());
		mkdirSync(this.config.profileDir, { recursive: true, mode: 0o700 });
		const portFile = path.join(this.config.profileDir, "DevToolsActivePort");
		try { rmSync(portFile, { force: true }); } catch { /* ignore */ }
		const vp = this.config.settingsValue.viewport;
		const isEdge = /msedge/i.test(path.basename(this.config.chromeBin));
		const xvfb = isEdge && existsSync("/usr/bin/xvfb-run");
		this.usesXvfb = xvfb;
		const args = [
			...(this.config.headless && !xvfb ? ["--headless=new"] : []),
			"--no-sandbox",
			"--disable-gpu",
			"--disable-dev-shm-usage",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-session-crashed-bubble",
			"--disable-features=Translate,MediaRouter,OptimizationHints",
			"--password-store=basic",
			"--hide-scrollbars",
			"--remote-debugging-address=127.0.0.1",
			"--remote-debugging-port=0",
			`--user-data-dir=${this.config.profileDir}`,
			`--window-size=${vp.width},${vp.height}`,
			`--proxy-server=http://127.0.0.1:${guardPort}`,
			"--proxy-bypass-list=<-loopback>",
			"about:blank",
		];
		const child = spawn(xvfb ? "/usr/bin/xvfb-run" : this.config.chromeBin, xvfb ? ["-a", this.config.chromeBin, ...args] : args, { stdio: ["ignore", "ignore", "ignore"] });
		this.child = child;
		let exited = false;
		child.once("exit", () => {
			exited = true;
			if (this.child !== child) return;
			this.child = undefined;
			if (this.paused || this.stopping) return;
			const client = this.cdpClient;
			this.cdpClient = undefined;
			client?.close();
			this.handleLoss();
		});
		child.once("error", () => { exited = true; });

		const deadline = Date.now() + 30000;
		let attached = false;
		while (Date.now() < deadline && !attached) {
			if (exited) throw new Error(`Chromium 提前退出（${this.config.chromeBin}）`);
			try {
				const first = readFileSync(portFile, "utf8").split("\n")[0]?.trim();
				const port = Number(first);
				if (Number.isInteger(port) && port > 0) {
					const v = await this.fetchVersion(port, 500);
					if (v?.webSocketDebuggerUrl) {
						const client = await CdpClient.connect(v.webSocketDebuggerUrl);
						const info = await client.send<{ product: string }>("Browser.getVersion", {}, undefined, 3000);
						this.attachClient(client, port, info.product ?? v.Browser ?? "", false);
						attached = true;
					}
				}
			} catch { /* not ready yet */ }
			if (!attached) await sleep(120);
		}
		if (!attached) {
			try { child.kill("SIGKILL"); } catch { /* ignore */ }
			throw new Error("Chromium 调试端口未就绪");
		}
	}

	private attachClient(client: CdpClient, port: number, version: string, adopted: boolean) {
		const previous = this.cdpClient;
		this.cdpClient = client;
		this.downloadSessions.clear();
		this.loginScripted.clear();
		this.fileIntercept.clear();
		if (previous && previous !== client) previous.close();
		this.cdpPort = port;
		this.version = version;
		this.startedAt = Date.now();
		this.adopted = adopted;
		this.healthFailures = 0;
		this.downloadSessions.clear();
		this.guard.blockPort(port);
		client.on("Target.targetCreated", (params: any) => this.emit("targetCreated", params?.targetInfo));
		client.on("Target.targetInfoChanged", (params: any) => this.emit("targetInfoChanged", params?.targetInfo));
		client.on("Target.targetDestroyed", (params: any) => this.emit("targetDestroyed", params));
		client.on("Page.fileChooserOpened", (params: any, sessionId?: string) => {
			if (!sessionId) return;
			const targetId = [...this.downloadSessions.entries()].find(([, id]) => id === sessionId)?.[0];
			if (targetId) this.emit("fileChooser", { targetId, backendNodeId: params?.backendNodeId, mode: params?.mode });
		});
		client.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
		client.onClose(() => {
			if (this.cdpClient !== client) return;
			this.cdpClient = undefined;
			this.handleLoss();
		});
		this.startMonitor();
	}

	private startMonitor() {
		if (this.monitorTimer) clearInterval(this.monitorTimer);
		this.monitorTimer = setInterval(() => void this.checkHealth(), 5000);
		this.monitorTimer.unref?.();
	}

	private async checkHealth() {
		const client = this.cdpClient;
		if (this.stopping || !client || client.closed) return;
		try {
			await client.send("Browser.getVersion", {}, undefined, 3000);
			this.healthFailures = 0;
		} catch {
			this.healthFailures++;
			if (this.healthFailures >= 2 && this.cdpClient === client) {
				this.cdpClient = undefined;
				client.close();
				this.handleLoss();
			}
		}
	}

	private handleLoss() {
		if (this.stopping || this.paused) return;
		this.version = "";
		this.cdpPort = 0;
		this.restartedPending = true;
		if (this.monitorTimer) { clearInterval(this.monitorTimer); this.monitorTimer = undefined; }
		if (this.child) {
			// A live child process with a dead CDP socket: kill it so relaunching can reuse the profile.
			try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
			this.child = undefined;
		}
		this.emit("down");
		this.scheduleRelaunch();
	}

	/** Close page targets the gateway does not own (leftovers from a crash or prior run). */
	async closeOrphanTargets(ownedTargetIds: Set<string>): Promise<number> {
		if (!this.cdpClient) return 0;
		try {
			const { targetInfos } = await this.cdpClient.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
			const pages = (targetInfos ?? []).filter((t) => t.type === "page");
			const hasOwned = pages.some((t) => ownedTargetIds.has(t.targetId));
			let closed = 0;
			for (const t of pages) {
				if (ownedTargetIds.has(t.targetId)) continue;
				// Non-headless Edge exits when its last window closes; keep one blank page when no owned tab exists.
				if (!hasOwned && pages.length - closed <= 1) break;
				await this.cdpClient.send("Target.closeTarget", { targetId: t.targetId }).catch(() => {});
				closed++;
			}
			return closed;
		} catch {
			return 0;
		}
	}

	private async attachTabSession(targetId: string): Promise<string | undefined> {
		const client = this.cdpClient;
		if (!client) return undefined;
		let sessionId = this.downloadSessions.get(targetId);
		if (sessionId) return sessionId;
		try {
			const attached = await client.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
			sessionId = attached.sessionId;
			this.downloadSessions.set(targetId, sessionId);
			return sessionId;
		} catch {
			return undefined;
		}
	}

	/** Route downloads triggered by a specific tab into a gateway-controlled directory. */
	async setTabDownloadDir(targetId: string, downloadDir: string): Promise<void> {
		const client = this.cdpClient;
		if (!client) throw new Error("浏览器未运行");
		mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
		const sessionId = await this.attachTabSession(targetId);
		if (!sessionId) throw new Error("目标标签页不可用");
		await client.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir }, sessionId);
	}

	/** Apply page-level emulation (user agent + touch) to one tab over CDP; viewport is set via agent-browser `set viewport`. */
	async applyPageEmulation(targetId: string, emu: { mobile: boolean; userAgent: string }): Promise<boolean> {
		const client = this.cdpClient;
		if (!client) return false;
		const sessionId = await this.attachTabSession(targetId);
		if (!sessionId) return false;
		try {
			if (!this.loginScripted.has(sessionId)) {
				await client.send("Page.addScriptToEvaluateOnNewDocument", { source: LOGIN_HELP_SCRIPT }, sessionId).catch(() => undefined);
				this.loginScripted.add(sessionId);
			}
			if (!this.fileIntercept.has(sessionId)) {
				await client.send("Page.enable", {}, sessionId).catch(() => undefined);
				await client.send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId).catch(() => undefined);
				this.fileIntercept.add(sessionId);
			}
			await client.send("Emulation.setUserAgentOverride", {
				userAgent: emu.userAgent,
				platform: emu.mobile ? "Android" : "Linux x86_64",
			}, sessionId);
			await client.send("Emulation.setTouchEmulationEnabled", {
				enabled: emu.mobile,
				maxTouchPoints: emu.mobile ? 5 : 1,
			}, sessionId);
			return true;
		} catch {
			return false;
		}
	}

	async evaluateOnTab(targetId: string, expression: string, mode: "gesture" | "passive" = "gesture"): Promise<unknown> {
		const client = this.cdpClient;
		if (!client) throw new Error("浏览器未运行");
		const sessionId = await this.attachTabSession(targetId);
		if (!sessionId) throw new Error("目标标签页不可用");
		const r = await client.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", {
			expression, returnByValue: true, awaitPromise: true, userGesture: mode === "gesture",
		}, sessionId);
		if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? "页面脚本错误");
		return r.result?.value;
	}

	async setFileInputFiles(targetId: string, backendNodeId: number, files: string[]): Promise<void> {
		const client = this.cdpClient;
		if (!client) throw new Error("浏览器未运行");
		const sessionId = await this.attachTabSession(targetId);
		if (!sessionId) throw new Error("目标标签页不可用");
		await client.send("DOM.setFileInputFiles", { backendNodeId, files }, sessionId);
	}

	async close() {
		this.stopping = true;
		if (this.monitorTimer) clearInterval(this.monitorTimer);
		await this.stopBrowser();
		await this.guard.close();
	}

	private async stopBrowser() {
		const client = this.cdpClient;
		this.cdpClient = undefined;
		const child = this.child;
		this.child = undefined;
		if (client && !client.closed) {
			await client.send("Browser.close", {}, undefined, 3000).catch(() => {});
			client.close();
		}
		if (child && child.exitCode === null && child.signalCode === null) {
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(t1);
					clearTimeout(t2);
					resolve();
				};
				const t1 = setTimeout(() => {
					try { child.kill("SIGTERM"); } catch { /* ignore */ }
				}, 1500);
				const t2 = setTimeout(() => {
					try { child.kill("SIGKILL"); } catch { /* ignore */ }
					finish();
				}, 3500);
				child.once("exit", finish);
			});
		}
		this.cdpPort = 0;
		this.version = "";
		this.startedAt = 0;
	}
}
