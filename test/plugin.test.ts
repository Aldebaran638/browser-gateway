import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { createGateway, startMockSite, sleep, type GatewayHandle, type MockSite } from "./helpers.ts";

let gw: GatewayHandle;
let site: MockSite;

before(async () => {
	site = await startMockSite();
	gw = await createGateway();
});
after(async () => {
	await gw.cleanup();
	await site.close();
});

async function invoke(tool: string, input: Record<string, unknown>, sessionId = "session-a", token = gw.token) {
	const res = await fetch(`${gw.base}/invoke`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ tool, input, sessionId }),
	});
	const body = await res.json();
	return { status: res.status, body };
}
const el = (snapshot: any, role: string, label: string) =>
	snapshot.elements.find((item: any) => item.role === role && String(item.label).includes(label));

test("Aldera /invoke: 十工具契约、rN 引用映射、会话隔离与接管拒绝", { timeout: 180000 }, async () => {
	assert.equal((await fetch(`${gw.base}/invoke`, { method: "POST", body: "{}" })).status, 401);
	assert.equal((await invoke("browser.open", { url: `${site.base}/login` }, "session-a", "wrong")).status, 401);

	const opened = await invoke("browser.open", { url: `${site.base}/login` });
	assert.equal(opened.status, 200, JSON.stringify(opened.body));
	const pageId = opened.body.pageId;
	assert.equal(typeof pageId, "string");
	const body = await invoke("browser.read", { pageId });
	assert.equal(body.status, 200);
	assert.equal(body.body.tabId, pageId);
	assert.ok(body.body.content.length > 0);
	const words = await invoke("browser.read", {pageId, keyword:[body.body.content.slice(0,2), "missing-0141"]});
	assert.ok(words.body.content.length > 0);
	assert.equal((await invoke("browser.read", {pageId, keyword:[false]})).status, 400);
	assert.equal((await invoke("browser.read", {pageId, keyword:"missing-0141"})).body.content, "");
	assert.equal((await invoke("browser.read", {pageId, offset:-1})).status, 400);
	let snap = await invoke("browser.snapshot", { pageId });
	assert.equal(snap.status, 200, JSON.stringify(snap.body));
	assert.match(snap.body.text, /登录/);
	const user = el(snap.body, "textbox", "用户名");
	const pass = el(snap.body, "textbox", "密码");
	const login = el(snap.body, "button", "登录");
	assert.ok(user?.ref && /^r\d+$/.test(user.ref), JSON.stringify(snap.body.elements));
	assert.ok(/^r\d+$/.test(pass.ref) && /^r\d+$/.test(login.ref));

	assert.equal((await invoke("browser.fill", { ref: user.ref, text: "alice", pageId })).status, 200);
	const passFilled = await invoke("browser.fill", { ref: pass.ref, text: "hunter2", pageId });
	assert.equal(passFilled.status, 200);
	assert.ok(!JSON.stringify(passFilled.body).includes("hunter2"));
	assert.equal((await invoke("browser.press", { key: "Tab", pageId })).status, 200);
	const clicked = await invoke("browser.click", { ref: login.ref, pageId });
	assert.equal(clicked.status, 200, JSON.stringify(clicked.body));
	assert.equal((await invoke("browser.wait", { text: "alice 已登录", timeoutMs: 5000, pageId })).status, 200);

	// scroll / wait / screenshot
	assert.equal((await invoke("browser.open", { url: `${site.base}/long`, pageId })).status, 200);
	const scrolled = await invoke("browser.scroll", { direction: "down", amount: 500, pageId });
	assert.equal(scrolled.status, 200);
	assert.equal(scrolled.body.scrolled, "down");
	assert.equal((await invoke("browser.open", { url: `${site.base}/wait`, pageId })).status, 200);
	const waited = await invoke("browser.wait", { text: "延迟内容出现", timeoutMs: 5000, pageId });
	assert.equal(waited.status, 200, JSON.stringify(waited.body));
	assert.equal(waited.body.found, "延迟内容出现");
	const shot = await invoke("browser.screenshot", { pageId });
	assert.equal(shot.status, 200);
	assert.equal(shot.body.mimeType, "image/jpeg");
	const jpg = Buffer.from(shot.body.data, "base64");
	assert.equal(jpg[0], 0xff);
	assert.equal(jpg[1], 0xd8);

	// tabs: open without pageId creates a new tab; list/activate/close accept pageId
	const second = await invoke("browser.open", { url: `${site.base}/second` });
	assert.equal(second.status, 200);
	assert.notEqual(second.body.pageId, pageId);
	let tabs = await invoke("browser.tabs", { action: "list" });
	assert.equal(tabs.status, 200);
	assert.equal(tabs.body.length, 2);
	assert.ok(tabs.body.some((tab: any) => tab.id === pageId));
	const activated = await invoke("browser.tabs", { action: "activate", pageId });
	assert.equal(activated.status, 200);
	assert.equal(activated.body.activeId, pageId);
	const closed = await invoke("browser.tabs", { action: "close", pageId: second.body.pageId });
	assert.equal(closed.status, 200);
	assert.equal(closed.body.pages.length, 1);

	// second Aldera session has its own gateway session and tabs
	const other = await invoke("browser.open", { url: `${site.base}/whoami` }, "session-b");
	assert.equal(other.status, 200);
	const otherTabs = await invoke("browser.tabs", { action: "list" }, "session-b");
	assert.equal(otherTabs.body.length, 1);
	assert.equal((await invoke("browser.tabs", { action: "list" })).body.length, 1);
	const otherSnap = await invoke("browser.snapshot", {}, "session-b");
	assert.match(otherSnap.body.url, /\/whoami$/);

	// human takeover blocks plugin tools for that session until release
	const sessions = await gw.api("GET", "/api/v1/sessions");
	const mapped = sessions.body.sessions.find((s: any) => s.label === "plugin:aldera:session-a");
	assert.ok(mapped, JSON.stringify(sessions.body.sessions));
	const claim = await gw.api("POST", `/api/v1/sessions/${mapped.id}/takeover`, {});
	assert.equal(claim.status, 200);
	assert.equal((await gw.api("POST", `/api/v1/sessions/${mapped.id}/takeover`, {})).status, 409);
	assert.equal((await invoke("browser.tabs", { action: "list" })).status, 409);
	assert.equal((await invoke("browser.tabs", { action: "close", pageId })).status, 409);
	assert.equal((await invoke("browser.screenshot", { pageId })).status, 409);
	assert.equal((await invoke("browser.snapshot", { pageId })).status, 409);
	assert.equal((await invoke("browser.read", { pageId })).status, 409);
	assert.equal((await invoke("browser.open", { url: `${site.base}/second` })).status, 409);
	await gw.api("POST", `/api/v1/sessions/${mapped.id}/release`, { controllerToken: claim.body.controllerToken });
	assert.equal((await invoke("browser.snapshot", { pageId })).status, 200);

	// strict parameter validation
	assert.equal((await invoke("browser.open", { url: `${site.base}/login`, extra: 1 })).status, 400);
	assert.equal((await invoke("browser.click", { ref: "bad-ref" })).status, 400);
	assert.equal((await invoke("browser.unknown", {})).status, 400);
	assert.equal((await invoke("browser.tabs", { action: "other" })).status, 400);
});

test("Aldera 接入包清单与构建产物可核对", async () => {
	const { readFileSync } = await import("node:fs");
	const path = await import("node:path");
	const root = path.resolve(import.meta.dirname, "..");
	const manifest = JSON.parse(readFileSync(path.join(root, "aldera/plugin.json"), "utf8"));
	assert.equal(manifest.id, "browser");
	assert.equal(manifest.publisher, "aldebaran");
	assert.equal(manifest.service.mode, "external");
	assert.equal(manifest.service.health, "/healthz");
	assert.deepEqual(manifest.tools.map((t: any) => t.id), ["open", "snapshot", "read", "screenshot", "click", "fill", "press", "scroll", "wait", "tabs"]);
	assert.equal(manifest.permissions.includes("network:request"), true);
	assert.deepEqual(manifest.entries, [{ id: "browser", title: "浏览器", slot: "composer", page: "ui/browser.html", bridge: "browser-session", permissions: ["network:request"] }]);
	const bundle = JSON.parse(readFileSync(path.join(root, "aldera/browser.plugin.json"), "utf8"));
	assert.ok(Array.isArray(bundle) && bundle.length === 2 && bundle[0][0] === "plugin.json" && bundle[1][0] === "ui/browser.html");
	assert.deepEqual(JSON.parse(bundle[0][1]), manifest);
	assert.ok(String(bundle[1][1]).includes("aldera:page:v1"));
});
