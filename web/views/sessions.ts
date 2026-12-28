import { api, errorMessage } from "../lib/api.js";
import { closePopovers, confirmDialog, toast, updateScrollbar } from "../lib/dom.js";
import { dateTime, esc, modeLabel, qualityLabel, shortId, timeShort } from "../lib/format.js";
import { icon } from "../lib/icons.js";
import { SessionStream, type ControllerState, type FrameMeta, type StreamReadyInfo, type StreamStatusInfo } from "../lib/stream.js";
import type { ViewContext, ViewInstance } from "../app.js";

interface TabInfo {
	id: string;
	url: string;
	title: string;
	active: boolean;
	createdAt: number;
	updatedAt: number;
}

interface SessionInfo {
	id: string;
	label: string | null;
	createdAt: number;
	updatedAt: number;
	controller: ControllerState;
	tabCount: number;
	activeTab: TabInfo | null;
	quality: number;
	maxFps: number;
	tabs?: TabInfo[];
}

export function createSessionsView(sessionId: string | undefined, ctx: ViewContext): ViewInstance {
	return sessionId ? createSessionDetail(sessionId, ctx) : createSessionList(ctx);
}

// ============================================================ 会话列表
function createSessionList(ctx: ViewContext): ViewInstance {
	const el = document.createElement("div");
	el.className = "view";
	let disposed = false;
	let timer: number | undefined;
	let sig = "";
	let creating = false;

	el.innerHTML = `
		<div class="view-header">
			<p class="view-sub grow" style="margin:0">每个会话拥有独立的标签页集合与人工接管状态，共享浏览器登录状态。</p>
			<button type="button" class="icon-btn" id="new-session" aria-label="新建会话" title="新建会话">${icon("plus", 20)}</button>
		</div>
		<div id="session-list"><div class="empty">${icon("sessions", 26)}<span>正在读取会话…</span></div></div>`;

	const listEl = el.querySelector<HTMLElement>("#session-list") as HTMLElement;
	const newBtn = el.querySelector<HTMLButtonElement>("#new-session") as HTMLButtonElement;

	newBtn.addEventListener("click", async () => {
		if (creating) return;
		creating = true;
		newBtn.disabled = true;
		try {
			const res = await api<any>("POST", "/api/v1/sessions", {});
			const id = res.session?.id;
			if (id) ctx.navigate(`#/sessions/${id}`);
		} catch (err) {
			toast(errorMessage(err), "error");
		} finally {
			creating = false;
			newBtn.disabled = false;
		}
	});

	listEl.addEventListener("click", (ev) => {
		const target = ev.target as Element;
		const card = target.closest<HTMLElement>("[data-sid]");
		if (card?.dataset.sid) ctx.navigate(`#/sessions/${card.dataset.sid}`);
	});

	async function load() {
		try {
			const data = await api<any>("GET", "/api/v1/sessions");
			if (disposed) return;
			const sessions: SessionInfo[] = data.sessions ?? [];
			const nextSig = JSON.stringify(sessions.map((s) => [s.id, s.label, s.updatedAt, s.tabCount, s.controller.mode, s.controller.connected, s.activeTab?.id, s.activeTab?.url, s.activeTab?.title]));
			if (nextSig === sig) return;
			sig = nextSig;
			if (!sessions.length) {
				listEl.innerHTML = `<div class="card empty">${icon("sessions", 28)}<span>还没有会话，点击右上角的加号新建一个。</span></div>`;
			} else {
				listEl.innerHTML = `<div class="grid">${sessions
					.map((s) => {
						const m = modeLabel(s.controller.mode, s.controller.connected);
						return `
						<button type="button" class="session-card" data-sid="${esc(s.id)}">
							<div class="session-card-head">
								<span class="session-name">${esc(s.label || "未命名会话")}</span>
								<span class="badge ${m.cls}">${esc(m.text)}</span>
							</div>
							<div class="session-url">${esc(s.activeTab ? s.activeTab.title || s.activeTab.url : "暂无打开的标签页")}</div>
							<div class="session-meta">
								<span class="mono">${esc(shortId(s.id))}</span>
								<span class="num">${esc(s.tabCount)} 个标签</span>
								<span>${esc(timeShort(s.updatedAt))}</span>
							</div>
						</button>`;
					})
					.join("")}</div>`;
			}
			requestAnimationFrame(() => updateScrollbar());
		} catch (err) {
			if (disposed) return;
			if ((err as any)?.status === 401) return;
			listEl.innerHTML = `<div class="empty">${icon("alert", 26)}<span>${esc(errorMessage(err))}</span></div>`;
		}
	}

	timer = window.setInterval(() => void load(), 4000);
	return {
		el,
		refresh() {
			sig = "";
			void load();
		},
		destroy() {
			disposed = true;
			if (timer) window.clearInterval(timer);
		},
	};
}

// ============================================================ 会话详情（预览 + 接管 + 标签页）
function createSessionDetail(sessionId: string, ctx: ViewContext): ViewInstance {
	const el = document.createElement("div");
	el.className = "view session-view";
	const ctrlKey = `gw_ctrl_${sessionId}`;
	let disposed = false;
	let pollTimer: number | undefined;
	let loadingDetail = false;
	let pendingReload = false;

	let session: SessionInfo | null = null;
	let tabs: TabInfo[] = [];
	let controllerState: ControllerState = { mode: "ai", connected: false };
	let ctrlToken = "";
	try {
		ctrlToken = sessionStorage.getItem(ctrlKey) ?? "";
	} catch { /* ignore */ }
	let isController = false;
	let maxFps = 10;
	let quality = 70;
	let currentUrl = "";
	let frameMeta: FrameMeta | null = null;
	let streamConnected = false;
	let streamStatus: StreamStatusInfo | null = null;
	let streamErrorCode = "";
	let tabsSig = "";
	let lastFrameUrl = "";

	el.innerHTML = `
		<div class="view-header">
			<button type="button" class="icon-btn" id="s-back" aria-label="返回会话列表" title="返回">${icon("back", 20)}</button>
			<h2 class="view-title" id="s-name">会话</h2>
			<span class="badge" id="s-mode">加载中</span>
			<button type="button" class="icon-btn" id="s-delete" aria-label="删除会话" title="删除会话">${icon("trash", 18)}</button>
		</div>
		<p class="view-sub" id="s-sub">正在读取会话信息…</p>
		<div class="session-layout">
			<div class="preview-col">
				<div class="stage" id="stage" aria-label="浏览器实时画面">
					<img id="stage-img" alt="浏览器实时画面" draggable="false" />
					<div class="stage-placeholder" id="stage-ph">${icon("eye", 26)}<span id="stage-ph-text">正在连接实时画面…</span></div>
					<div class="stage-badge" id="stage-badge">仅观察</div>
					<div class="stage-status" id="stage-status">连接中…</div>
				</div>
				<div class="stage-controls">
					<button type="button" class="btn" id="btn-takeover">${icon("hand", 16)}<span id="takeover-label">接管</span></button>
					<div class="pop-anchor">
						<button type="button" class="atom-btn" data-pop="fps" aria-haspopup="menu" aria-expanded="false" aria-label="帧率" title="画面帧率">${icon("zap", 16)}<span class="num" id="fps-label">10</span></button>
						<div class="popover" role="menu" aria-label="帧率">
							<button type="button" class="popover-option" role="menuitem" data-pop-option="fps" data-value="5" data-fps="5">5<span class="opt-hint">省流</span></button>
							<button type="button" class="popover-option" role="menuitem" data-pop-option="fps" data-value="10" data-fps="10">10<span class="opt-hint">均衡</span></button>
							<button type="button" class="popover-option" role="menuitem" data-pop-option="fps" data-value="20" data-fps="20">20<span class="opt-hint">流畅</span></button>
						</div>
					</div>
					<div class="pop-anchor">
						<button type="button" class="atom-btn" data-pop="quality" aria-haspopup="menu" aria-expanded="false" aria-label="画质" title="会话画质">${icon("sliders", 16)}<span id="quality-label">中</span></button>
						<div class="popover" role="menu" aria-label="画质">
							<button type="button" class="popover-option" role="menuitem" data-pop-option="quality" data-value="40">低<span class="opt-hint">40</span></button>
							<button type="button" class="popover-option" role="menuitem" data-pop-option="quality" data-value="70">中<span class="opt-hint">70</span></button>
							<button type="button" class="popover-option" role="menuitem" data-pop-option="quality" data-value="90">高<span class="opt-hint">90</span></button>
						</div>
					</div>
				</div>
				<form class="input-bar" id="input-form">
					<input class="input" id="input-text" placeholder="接管后输入文字并发送" autocomplete="off" aria-label="输入文字" />
					<button type="submit" class="btn" id="btn-send" aria-label="发送文字" title="发送文字">${icon("send", 18)}</button>
				</form>
				<div class="keys-row" id="keys-row">
					<button type="button" class="chip" data-key="Enter">Enter</button>
					<button type="button" class="chip" data-key="Tab">Tab</button>
					<button type="button" class="chip" data-key="Escape">Esc</button>
					<button type="button" class="chip" data-key="Backspace">退格</button>
					<button type="button" class="chip" data-key="ArrowUp" aria-label="方向上">↑</button>
					<button type="button" class="chip" data-key="ArrowDown" aria-label="方向下">↓</button>
				</div>
			</div>
			<div class="stack">
				<section class="card">
					<div class="row">
						<h3 class="card-title grow" style="margin:0">标签页</h3>
						<button type="button" class="icon-btn small" id="tabs-refresh" aria-label="刷新标签页" title="刷新标签页">${icon("refresh", 16)}</button>
					</div>
					<div class="tab-list mt-sm" id="tab-list"></div>
				</section>
				<section class="card">
					<h3 class="card-title">会话信息</h3>
					<div class="kv"><span class="kv-key">会话 ID</span><span class="kv-val mono">${esc(sessionId)}</span></div>
					<div class="kv"><span class="kv-key">当前地址</span><span class="kv-val" id="info-url">-</span></div>
					<div class="kv"><span class="kv-key">控制状态</span><span class="kv-val" id="info-mode">-</span></div>
					<div class="kv"><span class="kv-key">画质 / 帧率</span><span class="kv-val" id="info-stream">-</span></div>
					<div class="kv"><span class="kv-key">创建时间</span><span class="kv-val" id="info-created">-</span></div>
					<div class="kv"><span class="kv-key">输入提示</span><span class="kv-val" id="info-hint">点击画面可触摸/鼠标操作，滚轮或双指滑动滚动</span></div>
				</section>
			</div>
		</div>`;

	const q = <T extends HTMLElement>(id: string) => el.querySelector<T>(`#${id}`) as T;
	const nameEl = q<HTMLElement>("s-name");
	const subEl = q<HTMLElement>("s-sub");
	const modeBadge = q<HTMLElement>("s-mode");
	const stage = q<HTMLElement>("stage");
	const stageImg = q<HTMLImageElement>("stage-img");
	const stagePhText = q<HTMLElement>("stage-ph-text");
	const stageBadge = q<HTMLElement>("stage-badge");
	const stageStatus = q<HTMLElement>("stage-status");
	const takeoverBtn = q<HTMLButtonElement>("btn-takeover");
	const fpsLabel = q<HTMLElement>("fps-label");
	const qualityLabelEl = q<HTMLElement>("quality-label");
	const inputForm = q<HTMLFormElement>("input-form");
	const inputText = q<HTMLInputElement>("input-text");
	const sendBtn = q<HTMLButtonElement>("btn-send");
	const keysRow = q<HTMLElement>("keys-row");
	const tabList = q<HTMLElement>("tab-list");
	const infoUrl = q<HTMLElement>("info-url");
	const infoMode = q<HTMLElement>("info-mode");
	const infoStream = q<HTMLElement>("info-stream");
	const infoCreated = q<HTMLElement>("info-created");
	const infoHint = q<HTMLElement>("info-hint");

	function canControl(): boolean {
		return isController && controllerState.mode === "human" && Boolean(stream?.wsOpen);
	}

	function applyController(state: ControllerState) {
		const wasMode = controllerState.mode;
		controllerState = state;
		if (state.mode === "ai") {
			isController = false;
			if (ctrlToken) {
				ctrlToken = "";
				try { sessionStorage.removeItem(ctrlKey); } catch { /* ignore */ }
			}
		}
		if (wasMode !== state.mode) updateModeUi();
		else updateControls();
	}

	function updateModeUi() {
		const m = modeLabel(controllerState.mode, controllerState.connected || isController);
		modeBadge.textContent = m.text;
		modeBadge.className = `badge ${m.cls}`;
		updateControls();
	}

	function updateControls() {
		const control = canControl();
		stage.classList.toggle("controlling", control);
		if (controllerState.mode === "human") {
			stageBadge.textContent = isController ? (stream?.wsOpen ? "人工控制中" : "控制重连中…") : "他人接管中";
			stageBadge.className = `stage-badge${isController ? " human" : ""}`;
		} else {
			stageBadge.textContent = "仅观察 · AI 操作中";
			stageBadge.className = "stage-badge";
		}
		const takeoverText = isController ? "交还 AI" : controllerState.mode === "human" ? "重新接管" : "接管";
		takeoverBtn.className = isController ? "btn secondary takeover-btn" : "btn takeover-btn";
		takeoverBtn.innerHTML = `${icon("hand", 16)}<span id="takeover-label">${takeoverText}</span>`;
		takeoverBtn.setAttribute("aria-label", takeoverText);
		takeoverBtn.title = takeoverText;
		inputText.disabled = !control;
		sendBtn.disabled = !control;
		for (const chip of keysRow.querySelectorAll<HTMLButtonElement>("[data-key]")) chip.disabled = !control;
		infoMode.textContent = `${controllerState.mode === "human" ? "人工接管" : "AI 操作"}${controllerState.mode === "human" ? (isController ? "（我）" : "（他人）") : ""}`;
		updateStatusUi();
	}

	function updateStatusUi() {
		const hasTabs = tabs.length > 0;
		if (!hasTabs) {
			stageStatus.textContent = "暂无标签页";
			stagePhText.textContent = "会话还没有打开的标签页，AI 打开页面后这里会显示实时画面";
		} else if (streamErrorCode === "no_tabs") {
			stageStatus.textContent = "暂无标签页";
			stagePhText.textContent = "打开标签页后显示实时画面";
		} else if (!streamConnected) {
			stageStatus.textContent = "连接中断，重连中…";
			stagePhText.textContent = "实时画面连接中断，正在自动重连";
		} else if (frameMeta) {
			stageStatus.textContent = "实时画面";
			stagePhText.textContent = "等待首帧画面…";
		} else {
			stageStatus.textContent = "已连接，等待画面…";
			stagePhText.textContent = "等待页面首次绘制…";
		}
		infoStream.textContent = `${qualityLabel(quality)}（${quality}）· ${maxFps} fps`;
	}

	function updateFpsUi() {
		fpsLabel.textContent = String(maxFps);
		for (const opt of el.querySelectorAll<HTMLElement>('[data-pop-option="fps"]')) {
			opt.classList.toggle("on", Number(opt.dataset.value) === maxFps);
		}
		updateStatusUi();
	}

	function updateQualityUi() {
		qualityLabelEl.textContent = qualityLabel(quality);
		for (const opt of el.querySelectorAll<HTMLElement>('[data-pop-option="quality"]')) {
			opt.classList.toggle("on", Number(opt.dataset.value) === quality);
		}
		updateStatusUi();
	}

	function renderHeader() {
		if (!session) return;
		const label = session.label || "未命名会话";
		nameEl.textContent = label;
		subEl.textContent = `ID ${session.id} · 创建于 ${dateTime(session.createdAt)}`;
		infoCreated.textContent = dateTime(session.createdAt);
		updateModeUi();
	}

	function renderTabs() {
		const sig = JSON.stringify(tabs.map((t) => [t.id, t.title, t.url, t.active]));
		if (sig !== tabsSig) {
			tabsSig = sig;
			if (!tabs.length) {
				tabList.innerHTML = `<div class="empty small">${icon("sessions", 22)}<span>暂无标签页</span></div>`;
			} else {
				tabList.innerHTML = tabs
					.map(
						(t) => `
						<div class="tab-item${t.active ? " active" : ""}">
							<button type="button" class="tab-main" data-tab-activate="${esc(t.id)}" ${t.active ? 'aria-current="true"' : ""}>
								<span class="tab-title">${esc(t.title || "未命名页面")}</span>
								<span class="tab-url">${esc(t.url)}</span>
							</button>
							<button type="button" class="icon-btn small" data-tab-close="${esc(t.id)}" aria-label="关闭标签页" title="关闭标签页">${icon("x", 15)}</button>
						</div>`,
					)
					.join("");
			}
		}
		const active = tabs.find((t) => t.active);
		if (active) currentUrl = active.url;
		infoUrl.textContent = currentUrl || "-";
		if (!currentUrl && session?.activeTab) infoUrl.textContent = session.activeTab.url;
		updateStatusUi();
		requestAnimationFrame(() => updateScrollbar());
	}

	async function loadDetail(showError = false) {
		if (disposed) return;
		if (loadingDetail) {
			pendingReload = true;
			return;
		}
		loadingDetail = true;
		try {
			const data = await api<any>("GET", `/api/v1/sessions/${encodeURIComponent(sessionId)}`);
			if (disposed) return;
			session = data.session as SessionInfo;
			tabs = session.tabs ?? [];
			quality = session.quality;
			if (!streamConnected) maxFps = session.maxFps;
			if (!stream?.wsOpen) applyController(session.controller);
			renderHeader();
			renderTabs();
			updateFpsUi();
			updateQualityUi();
		} catch (err) {
			if (disposed) return;
			if ((err as any)?.status === 404) {
				toast("会话不存在或已删除");
				ctx.navigate("#/sessions");
				return;
			}
			if (showError) toast(errorMessage(err), "error");
		} finally {
			loadingDetail = false;
			if (pendingReload && !disposed) {
				pendingReload = false;
				void loadDetail();
			}
		}
	}

	// ---------------- 实时画面 ----------------
	const stream = new SessionStream(
		sessionId,
		{
			onOpen() {
				streamConnected = true;
				if (ctrlToken) stream.bindController(ctrlToken);
				updateControls();
			},
			onClose() {
				streamConnected = false;
				isController = false;
				updateControls();
			},
			onReady(info: StreamReadyInfo) {
				streamErrorCode = "";
				applyController(info.controller);
				if (info.controller.mode === "human") {
					quality = info.config.quality ?? quality;
					// 帧率以用户设置为准；仅在首次连接时采用会话默认值
					updateFpsUi();
					updateQualityUi();
				}
				updateControls();
			},
			onStatus(status: StreamStatusInfo) {
				streamStatus = status;
				if (status.error) {
					streamErrorCode = status.error;
					streamConnected = false;
				} else {
					streamErrorCode = "";
					streamConnected = Boolean(status.connected);
				}
				updateStatusUi();
			},
			onUrl(url: string) {
				currentUrl = url;
				infoUrl.textContent = url || "-";
			},
			onFrame(dataUrl: string, meta: FrameMeta) {
				if (dataUrl === lastFrameUrl) return;
				lastFrameUrl = dataUrl;
				frameMeta = meta;
				stageImg.src = dataUrl;
				stage.classList.add("has-frame");
				updateStatusUi();
			},
			onController(state: ControllerState) {
				applyController(state);
			},
			onBound(ok: boolean) {
				if (ok) {
					isController = true;
					toast("已获得人工控制权");
				} else {
					isController = false;
					if (ctrlToken) {
						ctrlToken = "";
						try { sessionStorage.removeItem(ctrlKey); } catch { /* ignore */ }
					}
				}
				updateControls();
			},
			onError(code: string, message: string) {
				if (code === "not_controller") {
					isController = false;
					updateControls();
				} else if (code === "stream_unavailable") {
					updateStatusUi();
				} else {
					toast(message, "error");
				}
			},
		},
		{ maxFps: 10 },
	);
	stream.connect();

	// ---------------- 交互 ----------------
	q<HTMLButtonElement>("s-back").addEventListener("click", () => ctx.navigate("#/sessions"));
	q<HTMLButtonElement>("s-delete").addEventListener("click", async () => {
		const ok = await confirmDialog({
			title: "删除会话",
			message: `删除会话「${session?.label || sessionId}」会关闭它的全部标签页，操作不可恢复。`,
			confirmText: "删除",
		});
		if (!ok) return;
		try {
			await api("DELETE", `/api/v1/sessions/${encodeURIComponent(sessionId)}`);
			toast("会话已删除");
			ctx.navigate("#/sessions");
		} catch (err) {
			toast(errorMessage(err), "error");
		}
	});
	q<HTMLButtonElement>("tabs-refresh").addEventListener("click", () => void loadDetail(true));

	tabList.addEventListener("click", async (ev) => {
		const target = ev.target as Element;
		const closeBtn = target.closest<HTMLElement>("[data-tab-close]");
		if (closeBtn?.dataset.tabClose) {
			const id = closeBtn.dataset.tabClose;
			closeBtn.setAttribute("disabled", "true");
			try {
				await api("DELETE", `/api/v1/sessions/${encodeURIComponent(sessionId)}/tabs/${encodeURIComponent(id)}`);
				await loadDetail();
			} catch (err) {
				toast(errorMessage(err), "error");
				closeBtn.removeAttribute("disabled");
			}
			return;
		}
		const activateBtn = target.closest<HTMLElement>("[data-tab-activate]");
		if (activateBtn?.dataset.tabActivate) {
			const id = activateBtn.dataset.tabActivate;
			try {
				await api("POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/tabs/${encodeURIComponent(id)}/activate`, {});
				await loadDetail();
			} catch (err) {
				toast(errorMessage(err), "error");
			}
		}
	});

	takeoverBtn.addEventListener("click", async () => {
		if (isController) {
			takeoverBtn.disabled = true;
			try {
				const res = await api<any>("POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/release`, { controllerToken: ctrlToken });
				ctrlToken = "";
				try { sessionStorage.removeItem(ctrlKey); } catch { /* ignore */ }
				isController = false;
				applyController(res.controller);
				closePopovers();
				toast("已交还 AI");
			} catch (err) {
				toast(errorMessage(err), "error");
			} finally {
				takeoverBtn.disabled = false;
				updateControls();
			}
			return;
		}
		takeoverBtn.disabled = true;
		try {
			const res = await api<any>("POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/takeover`, ctrlToken ? { token: ctrlToken } : {});
			ctrlToken = res.controllerToken;
			try { sessionStorage.setItem(ctrlKey, ctrlToken); } catch { /* ignore */ }
			applyController(res.controller);
			if (stream.wsOpen) stream.bindController(ctrlToken);
			toast(res.resumed ? "已恢复人工接管" : "已接管，可以直接操作页面");
		} catch (err) {
			toast(errorMessage(err), "error");
			const code = (err as any)?.code;
			if (code === "already_taken" || code === "not_controller") {
				ctrlToken = "";
				try { sessionStorage.removeItem(ctrlKey); } catch { /* ignore */ }
			}
		} finally {
			takeoverBtn.disabled = false;
			updateControls();
		}
	});

	el.addEventListener("click", (ev) => {
		const target = ev.target as Element;
		const opt = target.closest<HTMLElement>("[data-pop-option]");
		if (!opt) return;
		const kind = opt.dataset.popOption;
		const value = Number(opt.dataset.value);
		closePopovers();
		if (kind === "fps") {
			if (!Number.isFinite(value)) return;
			maxFps = value;
			stream.setMaxFps(value);
			updateFpsUi();
		} else if (kind === "quality") {
			if (!Number.isFinite(value)) return;
			const prev = quality;
			quality = value;
			updateQualityUi();
			api<any>("PATCH", `/api/v1/sessions/${encodeURIComponent(sessionId)}`, { quality: value })
				.then(() => {
					toast("会话画质已更新，实时画面将重新连接");
				})
				.catch((err) => {
					quality = prev;
					updateQualityUi();
					toast(errorMessage(err), "error");
				});
		}
	});

	inputForm.addEventListener("submit", (ev) => {
		ev.preventDefault();
		if (!canControl()) {
			toast("请先接管该会话再输入", "error");
			return;
		}
		const text = inputText.value;
		if (!text) return;
		stream.inputText(text);
		inputText.value = "";
	});
	keysRow.addEventListener("click", (ev) => {
		const btn = (ev.target as Element).closest<HTMLButtonElement>("[data-key]");
		if (!btn?.dataset.key) return;
		if (!canControl()) {
			toast("请先接管该会话再操作", "error");
			return;
		}
		stream.inputKey(btn.dataset.key);
	});

	// 指针与滚轮映射到页面 CSS 像素
	function mapPoint(clientX: number, clientY: number): { x: number; y: number } {
		const rect = stage.getBoundingClientRect();
		const clamp = (v: number) => Math.max(0, Math.min(1, v));
		const rx = clamp((clientX - rect.left) / Math.max(1, rect.width));
		const ry = clamp((clientY - rect.top) / Math.max(1, rect.height));
		const meta = frameMeta ?? { deviceWidth: 390, deviceHeight: 780 };
		return { x: rx * (meta.deviceWidth || 390), y: ry * (meta.deviceHeight || 780) };
	}
	let activePointer: number | null = null;
	let activePointerType = "";
	let downPoint = { x: 0, y: 0 };

	stage.addEventListener("pointerdown", (ev) => {
		if (!canControl() || activePointer !== null) return;
		ev.preventDefault();
		activePointer = ev.pointerId;
		activePointerType = ev.pointerType;
		const p = mapPoint(ev.clientX, ev.clientY);
		downPoint = p;
		try { stage.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
		if (activePointerType === "touch") {
			stream.inputTouch("touchStart", [{ ...p, id: 1 }]);
		} else {
			stream.inputMouse("mouseMoved", p.x, p.y, { button: "none", clickCount: 0 });
			stream.inputMouse("mousePressed", p.x, p.y, { button: "left", clickCount: 1 });
		}
	});
	stage.addEventListener("pointermove", (ev) => {
		if (activePointer !== ev.pointerId) return;
		const p = mapPoint(ev.clientX, ev.clientY);
		if (activePointerType === "touch") {
			stream.inputTouch("touchMove", [{ ...p, id: 1 }]);
		} else {
			stream.inputMouse("mouseMoved", p.x, p.y, { button: "left", clickCount: 1 });
		}
	});
	const finishPointer = (ev: PointerEvent, cancelled: boolean) => {
		if (activePointer !== ev.pointerId) return;
		const p = mapPoint(ev.clientX, ev.clientY);
		if (activePointerType === "touch") {
			stream.inputTouch(cancelled ? "touchCancel" : "touchEnd", []);
		} else {
			stream.inputMouse("mouseReleased", p.x, p.y, { button: "left", clickCount: 1 });
		}
		activePointer = null;
		activePointerType = "";
		try { stage.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
	};
	stage.addEventListener("pointerup", (ev) => finishPointer(ev, false));
	stage.addEventListener("pointercancel", (ev) => finishPointer(ev, true));
	let lastWheel = 0;
	stage.addEventListener(
		"wheel",
		(ev) => {
			if (!canControl()) return;
			ev.preventDefault();
			const now = Date.now();
			if (now - lastWheel < 70) return;
			lastWheel = now;
			const p = mapPoint(ev.clientX, ev.clientY);
			const dx = Math.round(Math.max(-500, Math.min(500, ev.deltaX / 2)));
			const dy = Math.round(Math.max(-500, Math.min(500, ev.deltaY / 2)));
			stream.inputWheel(p.x, p.y, dx, dy);
		},
		{ passive: false },
	);

	updateFpsUi();
	updateQualityUi();
	updateControls();
	infoHint.textContent = "接管后：点击画面触摸/点击，拖动模拟触摸滑动，滚轮滚动页面";

	pollTimer = window.setInterval(() => void loadDetail(), 4000);

	return {
		el,
		refresh() {
			void loadDetail(true);
		},
		destroy() {
			disposed = true;
			if (pollTimer) window.clearInterval(pollTimer);
			stream.close();
			closePopovers();
		},
	};
}
