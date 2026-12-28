/** 展示格式化与安全转义。 */

export function esc(value: unknown): string {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function bytes(n: number | null | undefined): string {
	const v = Number(n ?? 0);
	if (!Number.isFinite(v) || v <= 0) return "0 B";
	if (v < 1024) return `${Math.round(v)} B`;
	if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
	if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
	return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function duration(ms: number | null | undefined): string {
	const v = Number(ms ?? 0);
	if (!Number.isFinite(v) || v <= 0) return "0 秒";
	const s = Math.floor(v / 1000);
	if (s < 60) return `${s} 秒`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m} 分 ${s % 60} 秒`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h} 小时 ${m % 60} 分`;
	return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

export function elapsed(ms: number | null | undefined): string {
	const v = Number(ms ?? 0);
	if (!Number.isFinite(v) || v <= 0) return "-";
	if (v < 1000) return `${Math.round(v)}ms`;
	return `${(v / 1000).toFixed(1)}s`;
}

function pad(n: number): string {
	return n < 10 ? `0${n}` : `${n}`;
}

export function timeShort(ts: number | null | undefined): string {
	if (!ts) return "-";
	const d = new Date(ts);
	const now = new Date();
	const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
	if (sameDay) return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function dateTime(ts: number | null | undefined): string {
	if (!ts) return "-";
	const d = new Date(ts);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function shortId(id: string | null | undefined): string {
	if (!id) return "-";
	return id.length <= 12 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`;
}

export function qualityLabel(q: number): string {
	if (q < 55) return "低";
	if (q < 82) return "中";
	return "高";
}

export function modeLabel(mode: string, connected: boolean): { text: string; cls: string } {
	if (mode === "human") return { text: connected ? "人工控制中" : "人工接管（等待重连）", cls: "warn" };
	return { text: "AI 操作中", cls: "ok" };
}
