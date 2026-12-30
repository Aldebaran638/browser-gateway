// Host Edge smoke: launch under Xvfb if available, then use the normal CDP/agent-browser path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createGateway, startMockSite } from "./helpers.ts";
import { ControllerRegistry } from "../src/browser/controller.ts";
import { edgeSignInOwner } from "../src/browser/manager.ts";

test("无来源登录页只匹配唯一接管中的 Edge 配置页，拒绝歧义和仿冒域名", () => {
	const controller = new ControllerRegistry(10);
	const tab = { id: "a", session_id: "one", target_id: "first", url: "edge://settings/profiles", title: "", position: 0, active: 1, created_at: 1, updated_at: 1 };
	const other = { ...tab, id: "b", session_id: "two", target_id: "second" };
	const url = "https://login.live.com/";
	assert.equal(edgeSignInOwner(url, [tab], controller), undefined);
	controller.claim("one");
	assert.equal(edgeSignInOwner(url, [tab, other], controller), tab);
	assert.equal(edgeSignInOwner(url, [{ ...tab, active: 0 }], controller), undefined);
	assert.equal(edgeSignInOwner("https://login.live.com.example.org", [tab], controller), undefined);
	assert.equal(edgeSignInOwner("http://login.live.com", [tab], controller), undefined);
	controller.claim("two");
	assert.equal(edgeSignInOwner(url, [tab, other], controller), undefined);
});

const candidates = [
	`${process.env.HOME}/.local/opt/microsoft-edge/msedge/msedge`,
	"/opt/microsoft/msedge/msedge",
	"/usr/bin/microsoft-edge-stable",
	"/usr/bin/microsoft-edge",
];
const edge = candidates.find((p) => existsSync(p));

test("Edge 可直接启动、打开页面与获取快照", { timeout: 120000, skip: edge ? false : "本机未安装 Edge" }, async () => {
	const site = await startMockSite();
	const gw = await createGateway({ env: { CHROME_BIN: edge! } });
	try {
		const overview = await gw.api("GET", "/api/v1/overview");
		assert.equal(overview.body.browser.running, true);
		assert.equal(overview.body.browser.engine, "edge");
		assert.match(overview.body.browser.version, /Edg\//);
		const created = await gw.api("POST", "/api/v1/sessions", { label: "edge" });
		const sid = created.body.session.id;
		const opened = await gw.api("POST", `/api/v1/sessions/${sid}/open`, { url: `${site.base}/login` });
		assert.equal(opened.status, 200, JSON.stringify(opened.body));
		const snap = await gw.api("POST", `/api/v1/sessions/${sid}/snapshot`, {});
		assert.equal(snap.status, 200);
		assert.ok(snap.body.snapshot.includes("登录"));
		const route = `/api/v1/sessions/${sid}`;
		const url = 'edge://settings/profiles';
		assert.equal((await gw.api('POST', `${route}/navigate`, {url})).status, 403);
		const claim = await gw.api('POST', `${route}/takeover`, {});
		assert.equal(claim.status, 200);
		const controllerToken = claim.body.controllerToken;
		const settings = await gw.api('POST', `${route}/human/navigate`, {url, controllerToken});
		assert.equal(settings.status, 200, settings.body.error?.message);
		assert.match(settings.body.page.url, /^edge:\/\/settings\/profiles/);
		assert.equal((await gw.api('POST', `${route}/release`, {controllerToken})).status, 200);
		await gw.api("DELETE", `/api/v1/sessions/${sid}`);
	} finally {
		await gw.cleanup();
		await site.close();
	}
});
