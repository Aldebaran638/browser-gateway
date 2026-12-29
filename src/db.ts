/** SQLite persistence via Node's built-in node:sqlite (no native build dependency). */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

export interface SessionRow {
	id: string;
	label: string | null;
	created_at: number;
	updated_at: number;
	quality: number | null;
	max_fps: number | null;
	active_tab_id: string | null;
}

export interface TabRow {
	id: string;
	session_id: string;
	target_id: string;
	url: string;
	title: string;
	position: number;
	active: number;
	created_at: number;
	updated_at: number;
}

export interface LogRow {
	id: number;
	ts: number;
	session_id: string | null;
	action: string;
	tab_id: string | null;
	url: string | null;
	ok: number;
	error_code: string | null;
	error: string | null;
	duration_ms: number | null;
	detail: string | null;
}

export interface DownloadRow {
	id: string;
	session_id: string;
	tab_id: string | null;
	filename: string;
	path: string;
	size: number;
	url: string | null;
	content_type: string | null;
	created_at: number;
}

export interface UploadRow {
	id: string;
	session_id: string;
	filename: string;
	path: string;
	size: number;
	created_at: number;
}

export class Db {
	private readonly db: DatabaseSync;

	constructor(dataDir: string) {
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		this.db = new DatabaseSync(path.join(dataDir, "gateway.sqlite"));
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
		this.migrate();
	}

	private migrate() {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS sessions (
				id TEXT PRIMARY KEY,
				label TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				quality INTEGER,
				max_fps INTEGER,
				active_tab_id TEXT
			);
			CREATE TABLE IF NOT EXISTS tabs (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				target_id TEXT NOT NULL,
				url TEXT NOT NULL DEFAULT 'about:blank',
				title TEXT NOT NULL DEFAULT '',
				position INTEGER NOT NULL DEFAULT 0,
				active INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_tabs_session ON tabs(session_id, position);
			CREATE TABLE IF NOT EXISTS logs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ts INTEGER NOT NULL,
				session_id TEXT,
				action TEXT NOT NULL,
				tab_id TEXT,
				url TEXT,
				ok INTEGER NOT NULL,
				error_code TEXT,
				error TEXT,
				duration_ms INTEGER,
				detail TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC);
			CREATE TABLE IF NOT EXISTS downloads (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				tab_id TEXT,
				filename TEXT NOT NULL,
				path TEXT NOT NULL,
				size INTEGER NOT NULL,
				url TEXT,
				content_type TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS uploads (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				filename TEXT NOT NULL,
				path TEXT NOT NULL,
				size INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS plugin_sessions (
				principal TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
		`);
	}

	close() {
		this.db.close();
	}

	// ---- settings ----
	getSetting<T>(key: string): T | undefined {
		const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
		if (!row) return undefined;
		try {
			return JSON.parse(row.value) as T;
		} catch {
			return undefined;
		}
	}

	setSetting(key: string, value: unknown) {
		this.db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, JSON.stringify(value));
	}

	// ---- sessions ----
	createSession(row: SessionRow) {
		this.db.prepare("INSERT INTO sessions(id, label, created_at, updated_at, quality, max_fps, active_tab_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(row.id, row.label, row.created_at, row.updated_at, row.quality, row.max_fps, row.active_tab_id);
	}

	getSession(id: string): SessionRow | undefined {
		return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
	}

	listSessions(): SessionRow[] {
		return this.db.prepare("SELECT * FROM sessions ORDER BY created_at ASC").all() as unknown as SessionRow[];
	}

	updateSession(id: string, patch: Partial<Pick<SessionRow, "label" | "updated_at" | "quality" | "max_fps" | "active_tab_id">>) {
		const keys = Object.keys(patch) as (keyof typeof patch)[];
		if (!keys.length) return;
		const sets = keys.map((k) => `${k} = ?`).join(", ");
		this.db.prepare(`UPDATE sessions SET ${sets} WHERE id = ?`).run(...keys.map((k) => (patch[k] ?? null) as any), id);
	}

	deleteSession(id: string) {
		this.db.prepare("DELETE FROM tabs WHERE session_id = ?").run(id);
		this.db.prepare("DELETE FROM downloads WHERE session_id = ?").run(id);
		this.db.prepare("DELETE FROM uploads WHERE session_id = ?").run(id);
		this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
	}

	// ---- tabs ----
	insertTab(row: TabRow) {
		this.db.prepare(`INSERT INTO tabs(id, session_id, target_id, url, title, position, active, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.session_id, row.target_id, row.url, row.title, row.position, row.active, row.created_at, row.updated_at);
	}

	getTab(id: string): TabRow | undefined {
		return this.db.prepare("SELECT * FROM tabs WHERE id = ?").get(id) as TabRow | undefined;
	}

	listTabs(sessionId: string): TabRow[] {
		return this.db.prepare("SELECT * FROM tabs WHERE session_id = ? ORDER BY position ASC, created_at ASC").all(sessionId) as unknown as TabRow[];
	}

	listAllTabs(): TabRow[] {
		return this.db.prepare("SELECT * FROM tabs ORDER BY session_id ASC, position ASC").all() as unknown as TabRow[];
	}

	findTabByTarget(targetId: string): TabRow | undefined {
		return this.db.prepare("SELECT * FROM tabs WHERE target_id = ?").get(targetId) as TabRow | undefined;
	}

	updateTab(id: string, patch: Partial<Pick<TabRow, "target_id" | "url" | "title" | "position" | "active" | "updated_at">>) {
		const keys = Object.keys(patch) as (keyof typeof patch)[];
		if (!keys.length) return;
		const sets = keys.map((k) => `${k} = ?`).join(", ");
		this.db.prepare(`UPDATE tabs SET ${sets} WHERE id = ?`).run(...keys.map((k) => (patch[k] ?? null) as any), id);
	}

	deleteTab(id: string) {
		this.db.prepare("DELETE FROM tabs WHERE id = ?").run(id);
	}

	// ---- logs ----
	insertLog(row: Omit<LogRow, "id">): number {
		const r = this.db.prepare(`INSERT INTO logs(ts, session_id, action, tab_id, url, ok, error_code, error, duration_ms, detail)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.ts, row.session_id, row.action, row.tab_id, row.url, row.ok, row.error_code, row.error, row.duration_ms, row.detail);
		return Number(r.lastInsertRowid);
	}

	listLogs(opts: { limit?: number; beforeId?: number; sessionId?: string; ok?: boolean }): LogRow[] {
		const where: string[] = [];
		const params: any[] = [];
		if (opts.beforeId) { where.push("id < ?"); params.push(opts.beforeId); }
		if (opts.sessionId) { where.push("session_id = ?"); params.push(opts.sessionId); }
		if (opts.ok !== undefined) { where.push("ok = ?"); params.push(opts.ok ? 1 : 0); }
		const sql = `SELECT * FROM logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
		params.push(Math.min(Math.max(opts.limit ?? 100, 1), 500));
		return this.db.prepare(sql).all(...params) as unknown as LogRow[];
	}

	trimLogs(retentionDays: number) {
		if (retentionDays <= 0) return;
		const cutoff = Date.now() - retentionDays * 24 * 3600 * 1000;
		this.db.prepare("DELETE FROM logs WHERE ts < ?").run(cutoff);
	}

	// ---- downloads / uploads ----
	insertDownload(row: DownloadRow) {
		this.db.prepare(`INSERT INTO downloads(id, session_id, tab_id, filename, path, size, url, content_type, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.session_id, row.tab_id, row.filename, row.path, row.size, row.url, row.content_type, row.created_at);
	}

	getDownload(id: string): DownloadRow | undefined {
		return this.db.prepare("SELECT * FROM downloads WHERE id = ?").get(id) as DownloadRow | undefined;
	}

	listDownloads(sessionId: string): DownloadRow[] {
		return this.db.prepare("SELECT * FROM downloads WHERE session_id = ? ORDER BY created_at DESC LIMIT 100").all(sessionId) as unknown as DownloadRow[];
	}

	deleteDownload(id: string) {
		this.db.prepare("DELETE FROM downloads WHERE id = ?").run(id);
	}

	getPluginSession(principal: string): string | undefined {
		const row = this.db.prepare("SELECT session_id FROM plugin_sessions WHERE principal = ?").get(principal) as { session_id: string } | undefined;
		return row?.session_id;
	}

	setPluginSession(principal: string, sessionId: string) {
		this.db.prepare("INSERT INTO plugin_sessions(principal, session_id, created_at) VALUES (?, ?, ?) ON CONFLICT(principal) DO UPDATE SET session_id = excluded.session_id, created_at = excluded.created_at")
			.run(principal, sessionId, Date.now());
	}

	insertUpload(row: UploadRow) {
		this.db.prepare("INSERT INTO uploads(id, session_id, filename, path, size, created_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(row.id, row.session_id, row.filename, row.path, row.size, row.created_at);
	}

	getUpload(id: string): UploadRow | undefined {
		return this.db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as UploadRow | undefined;
	}

	deleteUpload(id: string) {
		this.db.prepare("DELETE FROM uploads WHERE id = ?").run(id);
	}
}
