import { api, errorMessage } from "../lib/api.js";
import { updateScrollbar } from "../lib/dom.js";
import { bytes, dateTime, duration, esc, qualityLabel } from "../lib/format.js";
import { icon } from "../lib/icons.js";
import type { ViewContext, ViewInstance } from "../app.js";

export function createOverviewView(ctx: ViewContext): ViewInstance {
	const el = document.createElement("div");
	el.className = "view";
	let timer: number | undefined;
	let disposed = false;

	el.innerHTML = `<div class="empty">${icon("overview", 26)}<span>正在读取运行概览…</span></div>`;
	timer = window.setInterval(() => void load(), 4000);

	async function load() {
		try {
			const data = await api<any>("GET", "/api/v1/overview");
			if (disposed) return;
			render(data);
		} catch (err) {
			if (disposed) return;
			if (!(err as any)?.status || (err as any).status !== 401) {
				el.innerHTML = `<div class="empty">${icon("alert", 26)}<span>${esc(errorMessage(err))}</span></div>`;
			}
		}
	}

	function render(data: any) {
		const b = data.browser ?? {};
		const c = data.counts ?? {};
		const r = data.resources ?? {};
		const gw = r.gateway ?? {};
		const br = r.browser ?? {};
		const host = r.host ?? {};
		const s = data.settings ?? {};
		const vp = s.viewport ?? {};
		const streamMap: Record<string, number> = data.streams ?? {};
		const viewers = Object.values(streamMap).reduce((a, b) => a + Number(b || 0), 0);
		const streamSessions = Object.keys(streamMap).length;
		const loadAvg = Array.isArray(host.loadAvg) ? Number(host.loadAvg[0] ?? 0) : 0;
		const memoryPct = host.memoryTotalBytes ? Math.round(((host.memoryTotalBytes - host.memoryAvailableBytes) / host.memoryTotalBytes) * 100) : 0;
		el.innerHTML = `
			<div class="grid">
				<section class="card">
					<h2 class="card-title">浏览器实例</h2>
					<div class="row" style="justify-content:space-between">
						<span class="badge ${b.running ? "ok" : "danger"}">${b.running ? "运行中" : "未运行"}</span>
						<span class="faint small">${esc(b.version || "-")}</span>
					</div>
					<div class="mt-sm">
						<div class="kv"><span class="kv-key">运行时间</span><span class="kv-val">${esc(duration(b.uptimeMs))}</span></div>
						<div class="kv"><span class="kv-key">崩溃重启次数</span><span class="kv-val">${esc(b.restarts ?? 0)}</span></div>
					</div>
				</section>
				<section class="card">
					<h2 class="card-title">会话与标签页</h2>
					<div class="row" style="gap:18px">
						<div class="stat"><span class="stat-value">${esc(c.sessions ?? 0)}</span><span class="stat-unit">会话</span></div>
						<div class="stat"><span class="stat-value">${esc(c.tabs ?? 0)}</span><span class="stat-unit">标签页</span></div>
					</div>
					<div class="mt-sm">
						<div class="kv"><span class="kv-key">人工接管中</span><span class="kv-val">${esc(c.humanControlled ?? 0)}</span></div>
						<div class="kv"><span class="kv-key">实时画面观看者</span><span class="kv-val">${esc(viewers)}（${esc(streamSessions)} 个会话）</span></div>
					</div>
				</section>
				<section class="card">
					<h2 class="card-title">资源占用</h2>
					<div class="kv"><span class="kv-key">网关内存</span><span class="kv-val">${esc(bytes(gw.rssBytes))}</span></div>
					<div class="kv"><span class="kv-key">浏览器内存</span><span class="kv-val">${esc(bytes(br.rssBytes))}</span></div>
					<div class="kv"><span class="kv-key">系统可用内存</span><span class="kv-val">${esc(bytes(host.memoryAvailableBytes))} <span class="faint">（已用 ${esc(memoryPct)}%）</span></span></div>
					<div class="kv"><span class="kv-key">系统负载</span><span class="kv-val">${esc(loadAvg.toFixed(2))} / ${esc(host.cpus ?? "-")} 核</span></div>
				</section>
				<section class="card">
					<h2 class="card-title">网关配置摘要</h2>
					<div class="kv"><span class="kv-key">默认视口</span><span class="kv-val">${esc(vp.width)}×${esc(vp.height)} @${esc(vp.dpr)}x ${vp.mobile ? "手机" : "桌面"}</span></div>
					<div class="kv"><span class="kv-key">默认画质 / 帧率</span><span class="kv-val">${esc(qualityLabel(Number(s.streamQuality ?? 0)))}（${esc(s.streamQuality ?? "-")}）· ${esc(s.defaultMaxFps ?? "-")} fps</span></div>
					<div class="kv"><span class="kv-key">上传 / 下载上限</span><span class="kv-val">${esc(bytes(s.maxUploadBytes))} / ${esc(bytes(s.maxDownloadBytes))}</span></div>
					<div class="kv"><span class="kv-key">运行时间</span><span class="kv-val">${esc(duration(gw.uptimeSeconds ? gw.uptimeSeconds * 1000 : 0))}</span></div>
				</section>
			</div>
			<div class="row wrap mt" style="justify-content:space-between">
				<span class="faint small">采样时间 ${esc(dateTime(data.time ?? Date.now()))}</span>
				<button type="button" class="btn secondary small" data-goto-sessions>查看全部会话 ${icon("chevronRight", 14)}</button>
			</div>`;
		el.querySelector("[data-goto-sessions]")?.addEventListener("click", () => ctx.navigate("#/sessions"));
		requestAnimationFrame(() => updateScrollbar());
	}

	return {
		el,
		refresh() {
			void load();
		},
		destroy() {
			disposed = true;
			if (timer) window.clearInterval(timer);
		},
	};
}
