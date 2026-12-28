/** Browser Gateway 管理后台入口：鉴权门、固定外壳、哈希路由与视图切换。 */
import { api, clearToken, errorMessage, getToken, setToken } from "./lib/api.js";
import { initScrollbar, initUi, toast, updateScrollbar } from "./lib/dom.js";
import { icon } from "./lib/icons.js";
import { createOverviewView } from "./views/overview.js";
import { createSessionsView } from "./views/sessions.js";
import { createBrowserView } from "./views/browser.js";
import { createLogsView } from "./views/logs.js";
import { createConfigView } from "./views/config.js";

export interface ViewInstance {
	el: HTMLElement;
	destroy(): void;
	refresh?(): void;
}

export interface ViewContext {
	navigate(hash: string): void;
	setTitle(title: string): void;
}

type NavKey = "overview" | "sessions" | "browser" | "logs" | "config";

interface Route {
	name: NavKey;
	sessionId?: string;
}

const NAV_ITEMS: { key: NavKey; label: string; icon: string; hash: string }[] = [
	{ key: "overview", label: "概览", icon: "overview", hash: "#/overview" },
	{ key: "sessions", label: "会话", icon: "sessions", hash: "#/sessions" },
	{ key: "browser", label: "浏览器", icon: "browser", hash: "#/browser" },
	{ key: "logs", label: "日志", icon: "logs", hash: "#/logs" },
	{ key: "config", label: "配置", icon: "config", hash: "#/config" },
];

const ROUTE_TITLES: Record<NavKey, string> = {
	overview: "运行概览",
	sessions: "会话",
	browser: "浏览器实例",
	logs: "操作日志",
	config: "网关配置",
};

const appRoot = document.getElementById("app") as HTMLElement;
let currentView: ViewInstance | null = null;
let currentRoute: Route | null = null;
let statusTimer: number | undefined;
let shellReady = false;
let headerStatus: HTMLElement | null = null;
let headerTitle: HTMLElement | null = null;
let refreshBtn: HTMLButtonElement | null = null;

function parseHash(): Route {
	const raw = (location.hash || "#/overview").replace(/^#\/?/, "");
	const parts = raw.split("/").filter(Boolean);
	const first = parts[0] ?? "overview";
	if (first === "sessions" && parts[1]) return { name: "sessions", sessionId: decodeURIComponent(parts[1]) };
	if (["overview", "sessions", "browser", "logs", "config"].includes(first)) return { name: first as NavKey };
	return { name: "overview" };
}

function currentTheme(): "light" | "dark" {
	const attr = document.documentElement.getAttribute("data-theme");
	if (attr === "light" || attr === "dark") return attr;
	return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(theme: "light" | "dark") {
	document.documentElement.setAttribute("data-theme", theme);
	try {
		localStorage.setItem("gw_theme", theme);
	} catch { /* ignore */ }
	const btn = document.getElementById("theme-btn");
	if (btn) {
		btn.innerHTML = icon(theme === "dark" ? "sun" : "moon", 20);
		btn.setAttribute("aria-label", theme === "dark" ? "切换到浅色模式" : "切换到深色模式");
		btn.title = theme === "dark" ? "切换到浅色模式" : "切换到深色模式";
	}
}

function updateHeaderStatus(running: boolean | null) {
	if (!headerStatus) return;
	headerStatus.className = `status-dot${running === null ? "" : running ? " on" : " off"}`;
	headerStatus.title = running === null ? "状态未知" : running ? "浏览器运行中" : "浏览器未运行";
}

async function pollHeaderStatus() {
	if (!getToken()) return;
	try {
		const overview = await api("GET", "/api/v1/overview");
		updateHeaderStatus(Boolean(overview?.browser?.running));
	} catch {
		updateHeaderStatus(null);
	}
}

function showLogin(message = "") {
	if (currentView) {
		currentView.destroy();
		currentView = null;
	}
	if (statusTimer) {
		window.clearInterval(statusTimer);
		statusTimer = undefined;
	}
	shellReady = false;
	appRoot.innerHTML = `
		<div class="login-wrap">
			<form class="login-card" id="login-form" novalidate>
				<div class="login-brand">
					${icon("browser", 26)}
					<div>
						<h1 class="login-title">Browser Gateway</h1>
						<p class="login-desc">面向 AI Agent 的浏览器网关管理后台</p>
					</div>
				</div>
				<label class="field">
					<span class="field-label">访问令牌</span>
					<input class="input" id="login-token" type="password" autocomplete="current-password" placeholder="输入 Bearer Token" aria-label="访问令牌" />
				</label>
				<p class="inline-error" id="login-error" role="alert">${message}</p>
				<button class="btn" type="submit" id="login-submit">进入管理后台</button>
			</form>
		</div>`;
	const form = document.getElementById("login-form") as HTMLFormElement;
	const input = document.getElementById("login-token") as HTMLInputElement;
	const errorEl = document.getElementById("login-error") as HTMLElement;
	const submit = document.getElementById("login-submit") as HTMLButtonElement;
	input.focus();
	form.addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const token = input.value.trim();
		if (!token) {
			errorEl.textContent = "请输入访问令牌";
			input.focus();
			return;
		}
		submit.disabled = true;
		errorEl.textContent = "";
		setToken(token);
		try {
			await api("GET", "/api/v1/overview");
			showShell();
		} catch (err) {
			setToken("");
			errorEl.textContent = errorMessage(err);
			input.focus();
		} finally {
			submit.disabled = false;
		}
	});
}

function navMarkup(side: boolean): string {
	return NAV_ITEMS.map((item) => {
		const label = side ? "" : `<span class="nav-label">${item.label}</span>`;
		const aria = side ? ` aria-label="${item.label}" title="${item.label}"` : "";
		return `<button type="button" class="nav-item" data-nav="${item.key}" data-hash="${item.hash}"${aria}>${icon(item.icon, 21)}${label}</button>`;
	}).join("");
}

function showShell() {
	shellReady = true;
	appRoot.innerHTML = `
		<header class="topbar">
			<h1 class="topbar-title" id="hdr-title">运行概览</h1>
			<span class="status-dot" id="hdr-status" title="状态未知" aria-hidden="true"></span>
			<div class="topbar-spacer"></div>
			<button type="button" class="icon-btn" id="refresh-btn" aria-label="刷新当前页面" title="刷新">${icon("refresh", 20)}</button>
			<button type="button" class="icon-btn" id="theme-btn" aria-label="切换深色/浅色模式" title="切换主题"></button>
		</header>
		<main class="main" id="main-scroll" tabindex="-1"></main>
		<nav class="bottom-nav" aria-label="主导航">${navMarkup(false)}</nav>
		<aside class="side-nav" aria-label="主导航">${navMarkup(true)}</aside>`;
	headerStatus = document.getElementById("hdr-status");
	headerTitle = document.getElementById("hdr-title");
	refreshBtn = document.getElementById("refresh-btn") as HTMLButtonElement;
	applyTheme(currentTheme());
	document.getElementById("theme-btn")?.addEventListener("click", () => {
		applyTheme(currentTheme() === "dark" ? "light" : "dark");
	});
	refreshBtn.addEventListener("click", () => {
		if (currentView?.refresh) currentView.refresh();
		else renderRoute();
		toast("已刷新");
	});
	for (const el of document.querySelectorAll<HTMLButtonElement>("[data-nav]")) {
		el.addEventListener("click", () => {
			const hash = el.dataset.hash ?? "#/overview";
			if (location.hash === hash) renderRoute();
			else location.hash = hash;
		});
	}
	if (!location.hash) location.hash = "#/overview";
	renderRoute();
	void pollHeaderStatus();
	if (statusTimer) window.clearInterval(statusTimer);
	statusTimer = window.setInterval(() => void pollHeaderStatus(), 6000);
}

function renderRoute() {
	if (!shellReady) return;
	const route = parseHash();
	currentRoute = route;
	if (currentView) {
		currentView.destroy();
		currentView = null;
	}
	const scroll = document.getElementById("main-scroll");
	if (!scroll) return;
	const activeKey = route.name;
	if (headerTitle) headerTitle.textContent = ROUTE_TITLES[activeKey];
	for (const el of document.querySelectorAll<HTMLElement>("[data-nav]")) {
		if (el.dataset.nav === activeKey) el.setAttribute("aria-current", "page");
		else el.removeAttribute("aria-current");
	}
	const ctx: ViewContext = {
		navigate(hash: string) {
			if (location.hash === hash) renderRoute();
			else location.hash = hash;
		},
		setTitle(title: string) {
			if (headerTitle) headerTitle.textContent = title;
		},
	};
	let view: ViewInstance;
	switch (route.name) {
		case "sessions":
			view = createSessionsView(route.sessionId, ctx);
			break;
		case "browser":
			view = createBrowserView(ctx);
			break;
		case "logs":
			view = createLogsView(ctx);
			break;
		case "config":
			view = createConfigView(ctx);
			break;
		case "overview":
		default:
			view = createOverviewView(ctx);
			break;
	}
	currentView = view;
	scroll.replaceChildren(view.el);
	scroll.scrollTop = 0;
	requestAnimationFrame(() => updateScrollbar());
	view.refresh?.();
}

function boot() {
	initUi();
	initScrollbar();
	window.addEventListener("hashchange", () => renderRoute());
	window.addEventListener("gw-unauthorized", () => {
		clearToken();
		showLogin("访问令牌无效，请重新输入");
	});
	window.addEventListener("resize", () => requestAnimationFrame(() => updateScrollbar()));
	if (!getToken()) {
		showLogin();
		return;
	}
	api("GET", "/api/v1/overview")
		.then(() => showShell())
		.catch((err) => {
			if (getToken()) showLogin(errorMessage(err));
			else showLogin();
		});
}

boot();

export { currentRoute };
