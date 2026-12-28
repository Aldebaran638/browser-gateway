/** 通用轻量组件：Toast、确认弹窗、锚定浮层、悬浮滚动条。 */
import { esc } from "./format.js";

const portal = () => document.getElementById("portal") as HTMLElement;

// ---------------- Toast ----------------
let toastBox: HTMLElement | null = null;

export function toast(message: string, kind: "info" | "error" = "info") {
	if (!toastBox) {
		toastBox = document.createElement("div");
		toastBox.className = "toasts";
		toastBox.setAttribute("role", "status");
		toastBox.setAttribute("aria-live", "polite");
		portal().appendChild(toastBox);
	}
	const el = document.createElement("div");
	el.className = `toast${kind === "error" ? " error" : ""}`;
	el.textContent = message;
	toastBox.appendChild(el);
	requestAnimationFrame(() => el.classList.add("in"));
	setTimeout(() => {
		el.classList.remove("in");
		setTimeout(() => el.remove(), 260);
	}, kind === "error" ? 4200 : 2600);
}

// ---------------- 确认弹窗（常驻 DOM，状态用 transform/opacity 切换） ----------------
interface ModalRefs {
	backdrop: HTMLElement;
	title: HTMLElement;
	message: HTMLElement;
	cancel: HTMLButtonElement;
	confirm: HTMLButtonElement;
	close: HTMLButtonElement;
}
let modalRefs: ModalRefs | null = null;
let modalResolver: ((ok: boolean) => void) | null = null;
let modalReturnFocus: HTMLElement | null = null;

function ensureModal(): ModalRefs {
	if (modalRefs) return modalRefs;
	const backdrop = document.createElement("div");
	backdrop.className = "modal-backdrop";
	backdrop.setAttribute("aria-hidden", "true");
	backdrop.innerHTML = `
		<section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
			<div class="modal-head">
				<h2 class="modal-title" id="modal-title"></h2>
				<button type="button" class="icon-btn small" data-modal-close aria-label="关闭">×</button>
			</div>
			<div class="modal-body"></div>
			<div class="modal-foot">
				<button type="button" class="btn secondary" data-modal-cancel>取消</button>
				<button type="button" class="btn danger" data-modal-confirm>确认</button>
			</div>
		</section>`;
	portal().appendChild(backdrop);
	const refs: ModalRefs = {
		backdrop,
		title: backdrop.querySelector(".modal-title") as HTMLElement,
		message: backdrop.querySelector(".modal-body") as HTMLElement,
		cancel: backdrop.querySelector("[data-modal-cancel]") as HTMLButtonElement,
		confirm: backdrop.querySelector("[data-modal-confirm]") as HTMLButtonElement,
		close: backdrop.querySelector("[data-modal-close]") as HTMLButtonElement,
	};
	const finish = (ok: boolean) => {
		backdrop.classList.remove("open");
		const resolver = modalResolver;
		modalResolver = null;
		if (resolver) resolver(ok);
		if (modalReturnFocus && document.contains(modalReturnFocus)) modalReturnFocus.focus();
		modalReturnFocus = null;
	};
	refs.cancel.addEventListener("click", () => finish(false));
	refs.close.addEventListener("click", () => finish(false));
	refs.confirm.addEventListener("click", () => finish(true));
	backdrop.addEventListener("click", (ev) => {
		if (ev.target === backdrop) finish(false);
	});
	modalRefs = refs;
	return refs;
}

export function confirmDialog(opts: { title: string; message: string; confirmText?: string; danger?: boolean }): Promise<boolean> {
	const refs = ensureModal();
	refs.title.textContent = opts.title;
	refs.message.textContent = opts.message;
	refs.confirm.textContent = opts.confirmText ?? "确认";
	refs.confirm.className = `btn${opts.danger === false ? "" : " danger"}`;
	refs.backdrop.setAttribute("aria-hidden", "false");
	modalReturnFocus = document.activeElement as HTMLElement | null;
	requestAnimationFrame(() => refs.backdrop.classList.add("open"));
	setTimeout(() => refs.cancel.focus(), 60);
	return new Promise((resolve) => {
		modalResolver = resolve;
	});
}

function modalOpen(): boolean {
	return Boolean(modalRefs?.backdrop.classList.contains("open"));
}

function closeModalAsCancel() {
	if (!modalOpen()) return;
	modalRefs!.backdrop.classList.remove("open");
	const resolver = modalResolver;
	modalResolver = null;
	if (resolver) resolver(false);
}

// ---------------- 点击触发锚定浮层 ----------------
/** 让浮层留在视口内：默认右对齐，越界时改左对齐或向上展开。 */
function positionPopover(menu: HTMLElement) {
	const margin = 10;
	const rect = menu.getBoundingClientRect();
	if (rect.left < margin) {
		const rightAligned = rect;
		menu.classList.add("align-left");
		const adjusted = menu.getBoundingClientRect();
		if (adjusted.right > window.innerWidth - margin && rightAligned.right <= window.innerWidth - margin) {
			menu.classList.remove("align-left");
		}
	} else if (rect.right > window.innerWidth - margin) {
		menu.classList.add("align-left");
		const adjusted = menu.getBoundingClientRect();
		if (adjusted.right > window.innerWidth - margin) {
			menu.classList.remove("align-left");
		}
	}
	const vr = menu.getBoundingClientRect();
	if (vr.bottom > window.innerHeight - margin) {
		const upRect = menu.getBoundingClientRect();
		menu.classList.add("up");
		const after = menu.getBoundingClientRect();
		if (after.top < margin && upRect.bottom <= window.innerHeight - margin) menu.classList.remove("up");
	}
}

export function closePopovers(except?: HTMLElement) {
	for (const el of document.querySelectorAll<HTMLElement>(".popover.open")) {
		if (except && el === except) continue;
		el.classList.remove("open");
		const anchor = el.closest(".pop-anchor");
		anchor?.querySelector<HTMLElement>("[data-pop]")?.setAttribute("aria-expanded", "false");
	}
}

export function initUi() {
	document.addEventListener("click", (ev) => {
		const target = ev.target as HTMLElement;
		if (!(target instanceof Element)) return;
		const trigger = target.closest<HTMLElement>("[data-pop]");
		if (trigger) {
			const anchor = trigger.closest(".pop-anchor");
			const menu = anchor?.querySelector<HTMLElement>(".popover");
			if (menu) {
				const willOpen = !menu.classList.contains("open");
				closePopovers(willOpen ? menu : undefined);
				menu.classList.remove("align-left", "up");
				menu.classList.toggle("open", willOpen);
				trigger.setAttribute("aria-expanded", willOpen ? "true" : "false");
				if (willOpen) positionPopover(menu);
			}
			return;
		}
		if (target.closest("[data-pop-option]")) {
			closePopovers();
			return;
		}
		if (!target.closest(".popover")) closePopovers();
	});
	document.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape") return;
		if (modalOpen()) {
			closeModalAsCancel();
			return;
		}
		closePopovers();
	});
}

/** 弹窗（渲染动态内容的只读抽屉/详情）— 预留：当前用确认弹窗即可。 */

// ---------------- 悬浮滚动条 ----------------
let scrollTimer: number | undefined;
let scrollBound = false;

export function updateScrollbar() {
	const view = document.getElementById("main-scroll");
	const track = document.getElementById("ov-track");
	const thumb = document.getElementById("ov-thumb");
	if (!view || !track || !thumb) return;
	const max = view.scrollHeight - view.clientHeight;
	if (max <= 2) {
		thumb.style.height = "0px";
		return;
	}
	const trackH = track.clientHeight || window.innerHeight;
	const thumbH = Math.max(28, Math.round((view.clientHeight / view.scrollHeight) * trackH));
	const y = Math.round((view.scrollTop / max) * Math.max(0, trackH - thumbH));
	thumb.style.height = `${thumbH}px`;
	thumb.style.transform = `translateY(${y}px)`;
}

export function initScrollbar() {
	if (scrollBound) return;
	scrollBound = true;
	const view = document.getElementById("main-scroll");
	const track = document.getElementById("ov-track");
	if (!view || !track) return;
	view.addEventListener("scroll", () => {
		updateScrollbar();
		track.classList.add("on");
		if (scrollTimer) window.clearTimeout(scrollTimer);
		scrollTimer = window.setTimeout(() => track.classList.remove("on"), 900);
	}, { passive: true });
	window.addEventListener("resize", () => updateScrollbar());
	if (typeof ResizeObserver !== "undefined") {
		const ro = new ResizeObserver(() => updateScrollbar());
		ro.observe(view);
	}
	updateScrollbar();
}

// ---------------- 简易 HTML 模板工具 ----------------
export function html(strings: TemplateStringsArray, ...values: unknown[]): string {
	let out = "";
	strings.forEach((s, i) => {
		out += s;
		if (i < values.length) {
			const v = values[i];
			out += v === undefined || v === null ? "" : String(v);
		}
	});
	return out;
}

export { esc };
