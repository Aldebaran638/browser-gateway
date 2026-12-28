import { api, errorMessage } from "../lib/api.js";
import { updateScrollbar } from "../lib/dom.js";
import { elapsed, esc, shortId, timeShort } from "../lib/format.js";
import { icon } from "../lib/icons.js";
import type { ViewContext, ViewInstance } from "../app.js";

interface LogItem {
	id: number;
	time: number;
	sessionId: string | null;
	action: string;
	tabId: string | null;
	url: string | null;
	ok: boolean;
	errorCode: string | null;
	error: string | null;
	durationMs: number | null;
	detail: string | null;
}

export function createLogsView(_ctx: ViewContext): ViewInstance {
	const el = document.createElement("div");
	el.className = "view narrow";
	let disposed = false;
	let timer: number | undefined;
	let onlyFailed = false;
	let logs: LogItem[] = [];
	let hasMore = false;
	let loading = false;
	let lastSignature = "";

	el.innerHTML = `
		<div class="view-header">
			<p class="view-sub grow" style="margin:0">仅记录操作类别、脱敏后的地址与耗时；输入内容、密码、Cookie 与令牌不会写入日志。</p>
			<button type="button" class="chip" id="filter-failed" aria-pressed="false">仅失败</button>
		</div>
		<div class="log-list" id="log-list"></div>
		<div class="row mt" style="justify-content:center">
			<button type="button" class="btn secondary small" id="load-more" style="display:flex">加载更多</button>
		</div>`;

	const listEl = el.querySelector<HTMLElement>("#log-list") as HTMLElement;
	const moreEl = el.querySelector<HTMLButtonElement>("#load-more") as HTMLButtonElement;
	const filterEl = el.querySelector<HTMLButtonElement>("#filter-failed") as HTMLButtonElement;

	function rowHtml(item: LogItem): string {
		const detailParts: string[] = [];
		if (item.url) detailParts.push(item.url);
		if (!item.ok && item.error) detailParts.push(`${item.errorCode ? `[${item.errorCode}] ` : ""}${item.error}`);
		if (item.detail) detailParts.push(item.detail);
		const detail = detailParts.join(" · ");
		return `
			<div class="log-row">
				<span class="log-time">${esc(timeShort(item.time))}</span>
				<div class="log-main">
					<div class="log-action"><span class="log-dot${item.ok ? "" : " fail"}"></span>${esc(item.action)}${item.sessionId ? ` <span class="faint small">${esc(shortId(item.sessionId))}</span>` : ""}</div>
					${detail ? `<div class="log-detail${item.ok ? "" : " fail"}">${esc(detail)}</div>` : ""}
				</div>
				<span class="log-meta">${item.durationMs !== null && item.durationMs !== undefined ? esc(elapsed(item.durationMs)) : ""}</span>
			</div>`;
	}

	function render() {
		if (!logs.length) {
			listEl.innerHTML = `<div class="empty">${icon("logs", 26)}<span>暂无操作日志</span></div>`;
			moreEl.style.visibility = "hidden";
			requestAnimationFrame(() => updateScrollbar());
			return;
		}
		const sig = logs.map((l) => l.id).join(",");
		if (sig === lastSignature) {
			moreEl.style.visibility = hasMore ? "visible" : "hidden";
			return;
		}
		lastSignature = sig;
		listEl.innerHTML = logs.map(rowHtml).join("");
		moreEl.style.visibility = hasMore ? "visible" : "hidden";
		requestAnimationFrame(() => updateScrollbar());
	}

	async function fetchFirst() {
		if (loading) return;
		loading = true;
		try {
			const data = await api<any>("GET", `/api/v1/logs?limit=100${onlyFailed ? "&ok=false" : ""}`);
			if (disposed) return;
			logs = data.logs ?? [];
			lastSignature = "";
			hasMore = logs.length >= 100;
			render();
		} catch (err) {
			if (disposed) return;
			listEl.innerHTML = `<div class="empty">${icon("alert", 26)}<span>${esc(errorMessage(err))}</span></div>`;
		} finally {
			loading = false;
		}
	}

	async function fetchMore() {
		if (loading || !logs.length) return;
		loading = true;
		moreEl.disabled = true;
		try {
			const beforeId = logs[logs.length - 1].id;
			const data = await api<any>("GET", `/api/v1/logs?limit=100&beforeId=${beforeId}${onlyFailed ? "&ok=false" : ""}`);
			if (disposed) return;
			const more: LogItem[] = data.logs ?? [];
			hasMore = more.length >= 100;
			const existing = new Set(logs.map((l) => l.id));
			logs = [...logs, ...more.filter((l) => !existing.has(l.id))];
			render();
		} catch (err) {
			if (disposed) return;
			moreEl.parentElement?.replaceChildren(Object.assign(document.createElement("p"), { className: "inline-error", textContent: errorMessage(err) }));
		} finally {
			loading = false;
			moreEl.disabled = false;
		}
	}

	filterEl.addEventListener("click", () => {
		onlyFailed = !onlyFailed;
		filterEl.classList.toggle("on", onlyFailed);
		filterEl.setAttribute("aria-pressed", onlyFailed ? "true" : "false");
		void fetchFirst();
	});
	moreEl.addEventListener("click", () => void fetchMore());
	moreEl.style.visibility = "hidden";

	timer = window.setInterval(() => void fetchFirst(), 5000);
	return {
		el,
		refresh() {
			void fetchFirst();
		},
		destroy() {
			disposed = true;
			if (timer) window.clearInterval(timer);
		},
	};
}
