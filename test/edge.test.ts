// Host Edge smoke: launch under Xvfb if available, then use the normal CDP/agent-browser path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createGateway, startMockSite } from "./helpers.ts";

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
		await gw.api("DELETE", `/api/v1/sessions/${sid}`);
	} finally {
		await gw.cleanup();
		await site.close();
	}
});
