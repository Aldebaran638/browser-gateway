/** Runtime configuration: environment + persisted settings (SQLite). */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./db.ts";

export interface ViewportConfig {
	width: number;
	height: number;
	dpr: number;
	mobile: boolean;
}

export interface GatewaySettings {
	viewport: ViewportConfig;
	userAgent: string;
	streamQuality: number;
	streamMaxFps: number;
	defaultMaxFps: number;
	logRetentionDays: number;
	maxUploadBytes: number;
	maxDownloadBytes: number;
	takeoverGraceSeconds: number;
	commandTimeoutMs: number;
	snapshotMaxChars: number;
	extractMaxChars: number;
}

export const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));

export const DEFAULT_USER_AGENT =
	"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Mobile Safari/537.36";

export const DEFAULT_SETTINGS: GatewaySettings = {
	viewport: { width: 390, height: 780, dpr: 2, mobile: true },
	userAgent: DEFAULT_USER_AGENT,
	streamQuality: 70,
	streamMaxFps: 15,
	defaultMaxFps: 10,
	logRetentionDays: 14,
	maxUploadBytes: 20 * 1024 * 1024,
	maxDownloadBytes: 50 * 1024 * 1024,
	takeoverGraceSeconds: 15,
	commandTimeoutMs: 30000,
	snapshotMaxChars: 20000,
	extractMaxChars: 20000,
};

const SETTINGS_KEY = "settings";

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const n = typeof value === "number" ? Math.round(value) : Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

/** Validate a partial settings patch coming from the admin API / persisted store. */
export function normalizeSettings(input: unknown, base: GatewaySettings = DEFAULT_SETTINGS): GatewaySettings {
	const raw = (input && typeof input === "object" ? input : {}) as Record<string, any>;
	const vp = (raw.viewport && typeof raw.viewport === "object" ? raw.viewport : {}) as Record<string, any>;
	const baseVp = base.viewport;
	const viewport: ViewportConfig = {
		width: clampInt(vp.width, 200, 4096, baseVp.width),
		height: clampInt(vp.height, 200, 4096, baseVp.height),
		dpr: clampInt(vp.dpr, 1, 4, baseVp.dpr),
		mobile: typeof vp.mobile === "boolean" ? vp.mobile : baseVp.mobile,
	};
	const userAgent = typeof raw.userAgent === "string" && raw.userAgent.trim().length > 0 && raw.userAgent.length <= 512
		? raw.userAgent.trim()
		: base.userAgent;
	return {
		viewport,
		userAgent,
		streamQuality: clampInt(raw.streamQuality ?? base.streamQuality, 20, 95, base.streamQuality),
		streamMaxFps: clampInt(raw.streamMaxFps ?? base.streamMaxFps, 1, 30, base.streamMaxFps),
		defaultMaxFps: clampInt(raw.defaultMaxFps ?? base.defaultMaxFps, 1, 30, base.defaultMaxFps),
		logRetentionDays: clampInt(raw.logRetentionDays ?? base.logRetentionDays, 1, 365, base.logRetentionDays),
		maxUploadBytes: clampInt(raw.maxUploadBytes ?? base.maxUploadBytes, 1024, 200 * 1024 * 1024, base.maxUploadBytes),
		maxDownloadBytes: clampInt(raw.maxDownloadBytes ?? base.maxDownloadBytes, 1024, 500 * 1024 * 1024, base.maxDownloadBytes),
		takeoverGraceSeconds: clampInt(raw.takeoverGraceSeconds ?? base.takeoverGraceSeconds, 0, 300, base.takeoverGraceSeconds),
		commandTimeoutMs: clampInt(raw.commandTimeoutMs ?? base.commandTimeoutMs, 1000, 120000, base.commandTimeoutMs),
		snapshotMaxChars: clampInt(raw.snapshotMaxChars ?? base.snapshotMaxChars, 1000, 200000, base.snapshotMaxChars),
		extractMaxChars: clampInt(raw.extractMaxChars ?? base.extractMaxChars, 1000, 200000, base.extractMaxChars),
	};
}

/** Locate a Chromium/Edge binary: env override, Playwright/system Chromium, then host Edge. */
export function findChrome(): string | undefined {
	const candidates: string[] = [];
	if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);
	const cache = path.join(homedir(), ".cache/ms-playwright");
	try {
		const dirs = readdirSync(cache)
			.filter((d) => d.startsWith("chromium-") && !d.includes("headless"))
			.sort()
			.reverse();
		for (const d of dirs) {
			candidates.push(path.join(cache, d, "chrome-linux64/chrome"));
			candidates.push(path.join(cache, d, "chrome-linux/chrome"));
		}
	} catch { /* no playwright cache */ }
	candidates.push(
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/snap/bin/chromium",
		path.join(homedir(), ".local/opt/microsoft-edge/msedge/msedge"),
		"/opt/microsoft/msedge/msedge",
		"/usr/bin/microsoft-edge-stable",
		"/usr/bin/microsoft-edge",
	);
	return candidates.find((p) => existsSync(p));
}

export interface GatewayRuntimeConfig {
	host: string;
	port: number;
	dataDir: string;
	chromeBin: string;
	headless: boolean;
}

export class Config {
	readonly host: string;
	readonly port: number;
	readonly dataDir: string;
	readonly chromeBin: string;
	readonly token: string;
	readonly headless: boolean;
	readonly tokenSource: "env" | "data";
	readonly rootDir = ROOT_DIR;
	readonly profileDir: string;
	readonly socketDir: string;
	readonly uploadsDir: string;
	readonly downloadsDir: string;
	readonly tmpDir: string;
	readonly runtime: GatewayRuntimeConfig;

	private db?: Db;
	private settings: GatewaySettings = DEFAULT_SETTINGS;

	constructor(overrides: Partial<{ host: string; port: number; dataDir: string; chromeBin: string; token: string }> = {}) {
		this.host = overrides.host ?? process.env.HOST ?? "127.0.0.1";
		this.port = overrides.port ?? Number(process.env.PORT ?? 4786);
		this.dataDir = path.resolve(overrides.dataDir ?? process.env.DATA_DIR ?? path.join(ROOT_DIR, "data"));
		mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
		this.profileDir = path.join(this.dataDir, "chromium-profile");
		this.socketDir = path.join(this.dataDir, "ab-sockets");
		this.uploadsDir = path.join(this.dataDir, "uploads");
		this.downloadsDir = path.join(this.dataDir, "downloads");
		this.tmpDir = path.join(this.dataDir, "tmp");
		for (const dir of [this.profileDir, this.socketDir, this.uploadsDir, this.downloadsDir, this.tmpDir]) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		const found = overrides.chromeBin ?? findChrome();
		if (!found) throw new Error("未找到 Chromium，请设置 CHROME_BIN 或安装 Chromium");
		this.chromeBin = found;
		this.headless = process.env.HEADLESS !== "false";
		const envToken = (process.env.GATEWAY_TOKEN ?? "").trim();
		const overrideToken = (overrides.token ?? "").trim();
		if (overrideToken) {
			this.token = overrideToken;
			this.tokenSource = "env";
		} else if (envToken) {
			this.token = envToken;
			this.tokenSource = "env";
		} else {
			this.token = this.loadOrCreateToken();
			this.tokenSource = "data";
		}
		this.runtime = { host: this.host, port: this.port, dataDir: this.dataDir, chromeBin: this.chromeBin, headless: this.headless };
	}

	private loadOrCreateToken(): string {
		const file = path.join(this.dataDir, "token");
		try {
			const existing = readFileSync(file, "utf8").trim();
			if (existing.length >= 16) return existing;
		} catch { /* create below */ }
		const token = randomBytes(32).toString("base64url");
		writeFileSync(file, `${token}\n`, { mode: 0o600 });
		try { chmodSync(file, 0o600); } catch { /* best effort */ }
		return token;
	}

	attachDb(db: Db) {
		this.db = db;
		const saved = db.getSetting<Partial<GatewaySettings>>(SETTINGS_KEY);
		this.settings = normalizeSettings(saved ?? {}, DEFAULT_SETTINGS);
		if (!saved) db.setSetting(SETTINGS_KEY, this.settings);
	}

	get settingsValue(): GatewaySettings {
		return this.settings;
	}

	updateSettings(patch: unknown): GatewaySettings {
		this.settings = normalizeSettings(patch, this.settings);
		this.db?.setSetting(SETTINGS_KEY, this.settings);
		return this.settings;
	}

	/** Public (safe) view of runtime config; never includes tokens or the CDP endpoint. */
	publicInfo() {
		return {
			host: this.host,
			port: this.port,
			dataDir: this.dataDir,
			chromeBin: this.chromeBin,
			headless: this.headless,
			tokenSource: this.tokenSource === "env" ? "env" : "data/token",
		};
	}
}
