import { api, errorMessage } from "../lib/api.js";
import { toast, updateScrollbar } from "../lib/dom.js";
import { esc } from "../lib/format.js";
import { icon } from "../lib/icons.js";
import type { ViewContext, ViewInstance } from "../app.js";

interface Settings {
	viewport: { width: number; height: number; dpr: number; mobile: boolean };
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

export function createConfigView(_ctx: ViewContext): ViewInstance {
	const el = document.createElement("div");
	el.className = "view narrow";
	let disposed = false;
	let runtime: any = {};
	let busy = false;
	const MB = 1024 * 1024;

	el.innerHTML = `<div class="empty">${icon("config", 26)}<span>正在读取网关配置…</span></div>`;

	async function load() {
		try {
			const data = await api<any>("GET", "/api/v1/config");
			if (disposed) return;
			runtime = data.runtime ?? {};
			render(data.settings as Settings);
		} catch (err) {
			if (disposed) return;
			el.innerHTML = `<div class="empty">${icon("alert", 26)}<span>${esc(errorMessage(err))}</span></div>`;
		}
	}

	function render(s: Settings) {
		const vp = s.viewport;
		el.innerHTML = `
			<p class="view-sub">配置保存在数据目录的 SQLite 中；视口与 UA 修改后会立即应用到所有已打开标签页。</p>
			<form class="form" id="config-form" novalidate>
				<section class="card form-section">
					<h3 class="card-title">默认设备与视口</h3>
					<div class="field-row three">
						<label class="field"><span class="field-label">宽度（CSS 像素）</span><input class="input num" type="number" name="width" min="200" max="4096" step="1" value="${esc(vp.width)}" required /></label>
						<label class="field"><span class="field-label">高度（CSS 像素）</span><input class="input num" type="number" name="height" min="200" max="4096" step="1" value="${esc(vp.height)}" required /></label>
						<label class="field"><span class="field-label">设备像素比</span><input class="input num" type="number" name="dpr" min="1" max="4" step="0.5" value="${esc(vp.dpr)}" required /></label>
					</div>
					<label class="check-row">
						<input type="checkbox" name="mobile" ${vp.mobile ? "checked" : ""} />
						<span>模拟手机（启用触摸事件与移动端布局）</span>
					</label>
					<label class="field">
						<span class="field-label">User-Agent</span>
						<textarea class="input" name="userAgent" rows="2" maxlength="512">${esc(s.userAgent)}</textarea>
					</label>
				</section>
				<section class="card form-section">
					<h3 class="card-title">实时画面默认值</h3>
					<div class="field-row">
						<label class="field">
							<span class="field-label">默认画质（20–95）</span>
							<input class="input num" type="number" name="streamQuality" min="20" max="95" step="1" value="${esc(s.streamQuality)}" required />
							<span class="field-hint">数值越高越清晰，带宽占用越大</span>
						</label>
						<label class="field">
							<span class="field-label">会话默认帧率上限（1–30）</span>
							<input class="input num" type="number" name="defaultMaxFps" min="1" max="30" step="1" value="${esc(s.defaultMaxFps)}" required />
							<span class="field-hint">单个观看者可在预览中继续调低</span>
						</label>
					</div>
					<label class="field">
						<span class="field-label">上游推流帧率上限（1–30）</span>
						<input class="input num" type="number" name="streamMaxFps" min="1" max="30" step="1" value="${esc(s.streamMaxFps)}" required />
					</label>
				</section>
				<section class="card form-section">
					<h3 class="card-title">安全与限制</h3>
					<div class="field-row">
						<label class="field">
							<span class="field-label">上传大小上限（MB）</span>
							<input class="input num" type="number" name="maxUploadMb" min="1" max="200" step="1" value="${esc(Math.round(s.maxUploadBytes / MB))}" required />
						</label>
						<label class="field">
							<span class="field-label">下载大小上限（MB）</span>
							<input class="input num" type="number" name="maxDownloadMb" min="1" max="500" step="1" value="${esc(Math.round(s.maxDownloadBytes / MB))}" required />
						</label>
					</div>
					<div class="field-row">
						<label class="field">
							<span class="field-label">人工接管断线宽限（秒）</span>
							<input class="input num" type="number" name="takeoverGraceSeconds" min="0" max="300" step="1" value="${esc(s.takeoverGraceSeconds)}" required />
							<span class="field-hint">0 表示断线立即交还 AI</span>
						</label>
						<label class="field">
							<span class="field-label">命令超时（毫秒）</span>
							<input class="input num" type="number" name="commandTimeoutMs" min="1000" max="120000" step="500" value="${esc(s.commandTimeoutMs)}" required />
						</label>
					</div>
					<div class="field-row">
						<label class="field">
							<span class="field-label">日志保留天数</span>
							<input class="input num" type="number" name="logRetentionDays" min="1" max="365" step="1" value="${esc(s.logRetentionDays)}" required />
						</label>
						<label class="field">
							<span class="field-label">快照最大字符数</span>
							<input class="input num" type="number" name="snapshotMaxChars" min="1000" max="200000" step="1000" value="${esc(s.snapshotMaxChars)}" required />
						</label>
					</div>
					<label class="field">
						<span class="field-label">正文提取最大字符数</span>
						<input class="input num" type="number" name="extractMaxChars" min="1000" max="200000" step="1000" value="${esc(s.extractMaxChars)}" required />
					</label>
				</section>
				<section class="card form-section">
					<h3 class="card-title">运行信息（只读）</h3>
					<div class="kv"><span class="kv-key">监听地址</span><span class="kv-val mono">${esc(runtime.host)}:${esc(runtime.port)}</span></div>
					<div class="kv"><span class="kv-key">数据目录</span><span class="kv-val mono">${esc(runtime.dataDir)}</span></div>
					<div class="kv"><span class="kv-key">Chromium</span><span class="kv-val mono">${esc(runtime.chromeBin)}</span></div>
					<div class="kv"><span class="kv-key">令牌来源</span><span class="kv-val">${runtime.tokenSource === "env" ? "环境变量 GATEWAY_TOKEN" : "数据目录 token 文件"}</span></div>
				</section>
				<div class="form-actions">
					<button type="submit" class="btn" id="config-save">保存配置</button>
					<button type="button" class="btn secondary" id="config-reset">重新加载</button>
				</div>
			</form>`;

		const form = el.querySelector<HTMLFormElement>("#config-form") as HTMLFormElement;
		const saveBtn = el.querySelector<HTMLButtonElement>("#config-save") as HTMLButtonElement;
		el.querySelector<HTMLButtonElement>("#config-reset")?.addEventListener("click", () => void load());
		form.addEventListener("submit", async (ev) => {
			ev.preventDefault();
			if (busy) return;
			const fd = new FormData(form);
			const num = (key: string) => Number(fd.get(key));
			const payload = {
				viewport: {
					width: num("width"),
					height: num("height"),
					dpr: num("dpr"),
					mobile: form.querySelector<HTMLInputElement>('input[name="mobile"]')?.checked ?? false,
				},
				userAgent: String(fd.get("userAgent") ?? "").trim(),
				streamQuality: num("streamQuality"),
				streamMaxFps: num("streamMaxFps"),
				defaultMaxFps: num("defaultMaxFps"),
				logRetentionDays: num("logRetentionDays"),
				maxUploadBytes: Math.round(num("maxUploadMb") * MB),
				maxDownloadBytes: Math.round(num("maxDownloadMb") * MB),
				takeoverGraceSeconds: num("takeoverGraceSeconds"),
				commandTimeoutMs: num("commandTimeoutMs"),
				snapshotMaxChars: num("snapshotMaxChars"),
				extractMaxChars: num("extractMaxChars"),
			};
			for (const [k, v] of Object.entries(payload.viewport)) {
				if (!Number.isFinite(Number(v)) && typeof v !== "boolean") {
					toast("视口参数无效", "error");
					return;
				}
			}
			busy = true;
			saveBtn.disabled = true;
			try {
				const res = await api<any>("PATCH", "/api/v1/config", payload);
				runtime = res.runtime ?? runtime;
				render(res.settings as Settings);
				toast("配置已保存");
			} catch (err) {
				toast(errorMessage(err), "error");
			} finally {
				busy = false;
				const btn = el.querySelector<HTMLButtonElement>("#config-save");
				if (btn) btn.disabled = false;
			}
		});
		requestAnimationFrame(() => updateScrollbar());
	}

	return {
		el,
		refresh() {
			void load();
		},
		destroy() {
			disposed = true;
		},
	};
}
