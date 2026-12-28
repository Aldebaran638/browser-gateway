import { api, errorMessage } from "../lib/api.js";
import { confirmDialog, toast, updateScrollbar } from "../lib/dom.js";
import { bytes, dateTime, duration, esc } from "../lib/format.js";
import { icon } from "../lib/icons.js";
import type { ViewContext, ViewInstance } from "../app.js";

export function createBrowserView(_ctx: ViewContext): ViewInstance {
	const el = document.createElement("div");
	el.className = "view narrow";
	let timer: number | undefined;
	let disposed = false;
	let busy = false;

	el.innerHTML = `<div class="empty">${icon("browser", 26)}<span>正在读取浏览器状态…</span></div>`;

	async function load() {
		try {
			const data = await api<any>("GET", "/api/v1/resources");
			if (disposed) return;
			render(data);
		} catch (err) {
			if (disposed) return;
			el.innerHTML = `<div class="empty">${icon("alert", 26)}<span>${esc(errorMessage(err))}</span></div>`;
		}
	}

	function render(data: any) {
		const b = data.browser ?? {};
		const r = data.resources ?? {};
		const host = r.host ?? {};
		const gw = r.gateway ?? {};
		const br = r.browser ?? {};
		el.innerHTML = `
			<div class="view-header">
				<p class="view-sub grow" style="margin:0">所有会话共享同一个 Chromium 实例、用户配置与登录状态；调试端口仅绑定本机回环地址，不对外公开。</p>
				<button type="button" class="btn secondary small" id="restart-browser">${icon("refresh", 14)}重启浏览器</button>
			</div>
			<div class="grid">
				<section class="card">
					<h2 class="card-title">实例状态</h2>
					<div class="row" style="justify-content:space-between">
						<span class="badge ${b.running ? "ok" : "danger"}">${b.running ? "运行中" : "未运行"}</span>
						<span class="faint small">${esc(b.version || "-")}</span>
					</div>
					<div class="mt-sm">
						<div class="kv"><span class="kv-key">进程 PID</span><span class="kv-val">${b.pid ? esc(b.pid) : "-"}</span></div>
						<div class="kv"><span class="kv-key">运行时间</span><span class="kv-val">${esc(duration(b.uptimeMs))}</span></div>
						<div class="kv"><span class="kv-key">重启次数</span><span class="kv-val">${esc(b.restarts ?? 0)}</span></div>
						<div class="kv"><span class="kv-key">模式</span><span class="kv-val">${b.headless ? "无头模式" : "有界面模式"}</span></div>
						<div class="kv"><span class="kv-key">启动方式</span><span class="kv-val">${b.adopted ? "复用已有进程" : "网关启动"}</span></div>
					</div>
				</section>
				<section class="card">
					<h2 class="card-title">资源占用</h2>
					<div class="kv"><span class="kv-key">浏览器内存</span><span class="kv-val">${esc(bytes(br.rssBytes))}</span></div>
					<div class="kv"><span class="kv-key">网关内存</span><span class="kv-val">${esc(bytes(gw.rssBytes))}</span></div>
					<div class="kv"><span class="kv-key">系统可用内存</span><span class="kv-val">${esc(bytes(host.memoryAvailableBytes))} / ${esc(bytes(host.memoryTotalBytes))}</span></div>
					<div class="kv"><span class="kv-key">系统负载</span><span class="kv-val">${esc((host.loadAvg?.[0] ?? 0).toFixed(2))} / ${esc(host.cpus ?? "-")} 核</span></div>
					<div class="kv"><span class="kv-key">采样时间</span><span class="kv-val">${esc(dateTime(r.sampledAt))}</span></div>
				</section>
				<section class="card" style="grid-column:1/-1">
					<h2 class="card-title">用户数据目录</h2>
					<div class="kv"><span class="kv-key">Profile 路径</span><span class="kv-val mono">${esc(b.profile || "-")}</span></div>
					<div class="kv"><span class="kv-key">持久化内容</span><span class="kv-val">Cookie、LocalStorage、缓存、登录状态（仅存放在数据目录，不进入 Git）</span></div>
					<div class="kv"><span class="kv-key">异常恢复</span><span class="kv-val">进程崩溃自动重启，并按会话记录恢复标签页</span></div>
				</section>
			</div>`;
		const btn = el.querySelector<HTMLButtonElement>("#restart-browser");
		btn?.addEventListener("click", async () => {
			if (busy) return;
			busy = true;
			const ok = await confirmDialog({
				title: "重启浏览器",
				message: "将优雅关闭并重新启动共享 Chromium。所有会话的标签页会在重启后自动恢复，进程中断片刻。",
				confirmText: "重启",
			});
			if (!ok) {
				busy = false;
				return;
			}
			if (btn) btn.disabled = true;
			try {
				await api("POST", "/api/v1/browser/restart");
				toast("浏览器已重启，正在恢复会话标签");
				await load();
			} catch (err) {
				toast(errorMessage(err), "error");
			} finally {
				busy = false;
				if (btn) btn.disabled = false;
			}
		});
		requestAnimationFrame(() => updateScrollbar());
	}

	timer = window.setInterval(() => void load(), 4000);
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
