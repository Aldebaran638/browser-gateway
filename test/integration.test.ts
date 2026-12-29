import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createGateway, startMockSite, createSessionWithPage, findRef, openStream, sleep, type GatewayHandle, type MockSite } from "./helpers.ts";

let gw: GatewayHandle;
let site: MockSite & { hits: string[] };

before(async () => {
	site = (await startMockSite()) as MockSite & { hits: string[] };
	gw = await createGateway();
});

after(async () => {
	await gw.cleanup();
	await site.close();
});

const S = (id: string) => `/api/v1/sessions/${id}`;

test("健康检查与 Bearer 鉴权", { timeout: 180000 }, async () => {
	const health = await fetch(`${gw.base}/healthz`);
	assert.equal(health.status, 200);
	const body = await health.json();
	assert.equal(body.ok, true);
	assert.equal(body.browser.running, true);

	const noAuth = await fetch(`${gw.base}/api/v1/sessions`);
	assert.equal(noAuth.status, 401);
	const bad = await fetch(`${gw.base}/api/v1/sessions`, { headers: { authorization: "Bearer wrong-token" } });
	assert.equal(bad.status, 401);
	const ok = await gw.api("GET", "/api/v1/sessions");
	assert.equal(ok.status, 200);
	assert.ok(Array.isArray(ok.body.sessions));
});

test("AI 基础自动化：打开、快照、输入、点击、提取、截图、导航、等待", { timeout: 180000 }, async () => {
	const created = await gw.api("POST", "/api/v1/sessions", { label: "基础流程" });
	assert.equal(created.status, 200);
	const sid = created.body.session.id;

	// 默认 Android 手机视口 390×780 DPR2
	const opened = await gw.api("POST", `${S(sid)}/open`, { url: `${site.base}/login` });
	assert.equal(opened.status, 200, JSON.stringify(opened.body));
	assert.equal(opened.body.page.url, `${site.base}/login`);

	const who = await createSessionWithPage(gw, "whoami-check", `${site.base}/whoami`);
	const whoExtract = await gw.api("POST", `${S(who.sessionId)}/extract`, {});
	assert.ok(whoExtract.body.content.includes("390x780@2"), whoExtract.body.content);
	assert.ok(/Android/.test(whoExtract.body.content), whoExtract.body.content);
	await gw.api("DELETE", S(who.sessionId));

	let snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(snap.status, 200);
	const userRef = findRef(snap.body, "textbox", "用户名");
	const passRef = findRef(snap.body, "textbox", "密码");
	const buttonRef = findRef(snap.body, "button", "登录");

	const filledUser = await gw.api("POST", `${S(sid)}/fill`, { ref: userRef, text: "alice" });
	assert.equal(filledUser.status, 200);
	assert.ok(!JSON.stringify(filledUser.body).includes("hunter2"));
	const filledPass = await gw.api("POST", `${S(sid)}/fill`, { ref: passRef, text: "hunter2" });
	assert.equal(filledPass.status, 200);
	assert.ok(!JSON.stringify(filledPass.body).includes("hunter2"), "密码不能出现在快照中");
	assert.ok(filledPass.body.snapshot.includes("•") || filledPass.body.snapshot.includes("*") || !filledPass.body.snapshot.includes("hunter2"));

	// type 与 press
	const typed = await gw.api("POST", `${S(sid)}/type`, { ref: userRef, text: "bob" });
	assert.equal(typed.status, 200);
	assert.ok(!JSON.stringify(typed.body).includes("hunter2"));
	const pressed = await gw.api("POST", `${S(sid)}/press`, { key: "Tab" });
	assert.equal(pressed.status, 200);

	// 重新填入正确用户名再点击提交
	const refill = await gw.api("POST", `${S(sid)}/fill`, { ref: userRef, text: "alice" });
	const click = await gw.api("POST", `${S(sid)}/click`, { ref: buttonRef });
	assert.equal(click.status, 200, JSON.stringify(click.body));
	const afterClick = await gw.api("POST", `${S(sid)}/extract`, {});
	assert.ok(afterClick.body.content.includes("alice 已登录"), afterClick.body.content);
	assert.ok(!refill.body.snapshot.includes("hunter2"));

	const screenshot = await gw.api("POST", `${S(sid)}/screenshot`, { format: "png" });
	assert.equal(screenshot.status, 200);
	assert.equal(screenshot.body.mimeType, "image/png");
	const png = Buffer.from(screenshot.body.data, "base64");
	assert.equal(png.readUInt32BE(16), 780, "DPR2 下宽度应为 780");
	assert.equal(png.readUInt32BE(20), 1560, "DPR2 下高度应为 1560");

	// 滚动与等待
	await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/long` });
	const scrolled = await gw.api("POST", `${S(sid)}/scroll`, { direction: "down", amount: 3000 });
	assert.equal(scrolled.status, 200);
	assert.equal(scrolled.body.scrolled, "down");
	const waitSel = await gw.api("POST", `${S(sid)}/wait`, { selector: "#bottom", timeoutMs: 5000 });
	assert.equal(waitSel.status, 200);
	await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/wait` });
	const waitText = await gw.api("POST", `${S(sid)}/wait`, { text: "延迟内容出现", timeoutMs: 5000 });
	assert.equal(waitText.status, 200);
	assert.equal(waitText.body.waited, true);
	const waitTimeout = await gw.api("POST", `${S(sid)}/wait`, { text: "永远不会出现的文本", timeoutMs: 400 });
	assert.equal(waitTimeout.status, 504);

	// 前进/后退/刷新
	await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/nav1` });
	snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	const to2 = findRef(snap.body, "link", "下一页");
	const clicked = await gw.api("POST", `${S(sid)}/click`, { ref: to2 });
	assert.ok(clicked.body.url.endsWith("/nav2"), clicked.body.url);
	const back = await gw.api("POST", `${S(sid)}/back`, {});
	assert.equal(back.status, 200);
	assert.ok(back.body.page.url.endsWith("/nav1"), JSON.stringify(back.body));
	const fwd = await gw.api("POST", `${S(sid)}/forward`, {});
	assert.ok(fwd.body.page.url.endsWith("/nav2"), JSON.stringify(fwd.body));
	const reload = await gw.api("POST", `${S(sid)}/reload`, {});
	assert.ok(reload.body.page.url.endsWith("/nav2"));

	// 操作日志脱敏：不包含密码、Token、Cookie 值
	const logs = await gw.api("GET", "/api/v1/logs?limit=200");
	const logText = JSON.stringify(logs.body);
	assert.ok(!logText.includes("hunter2"), "日志不能包含输入密码");
	assert.ok(!logText.includes(gw.token), "日志不能包含网关 Token");
	assert.ok(!logText.includes("s3cr3t-cookie"), "日志不能包含 Cookie 值");
	assert.ok(logs.body.logs.some((l: any) => l.action === "click" && l.ok === true));

	await gw.api("DELETE", S(sid));
});

test("多会话并发共享登录、标签隔离", { timeout: 180000 }, async () => {
	const s1 = (await gw.api("POST", "/api/v1/sessions", { label: "agent-1" })).body.session.id;
	const s2 = (await gw.api("POST", "/api/v1/sessions", { label: "agent-2" })).body.session.id;
	const s3 = (await gw.api("POST", "/api/v1/sessions", { label: "agent-3" })).body.session.id;

	// 并发打开不同页面
	const results = await Promise.all([
		gw.api("POST", `${S(s1)}/open`, { url: `${site.base}/login` }),
		gw.api("POST", `${S(s2)}/open`, { url: `${site.base}/second` }),
		gw.api("POST", `${S(s3)}/open`, { url: `${site.base}/whoami` }),
	]);
	assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);

	// s1 登录（写入 localStorage + cookie）
	let snap1 = await gw.api("POST", `${S(s1)}/snapshot`, {});
	await gw.api("POST", `${S(s1)}/fill`, { ref: findRef(snap1.body, "textbox", "用户名"), text: "共享用户" });
	await gw.api("POST", `${S(s1)}/fill`, { ref: findRef(snap1.body, "textbox", "密码"), text: "pw123456" });
	await gw.api("POST", `${S(s1)}/click`, { ref: findRef(snap1.body, "button", "登录") });

	// s3 的 whoami 页在共享浏览器里读取同一份 Cookie/localStorage
	await gw.api("POST", `${S(s2)}/navigate`, { url: `${site.base}/whoami` });
	const who2 = await gw.api("POST", `${S(s2)}/extract`, {});
	assert.ok(who2.body.content.includes("user=共享用户"), who2.body.content);
	assert.ok(!who2.body.content.includes("s3cr3t-cookie"), "提取正文必须脱敏 Cookie");
	assert.ok(who2.body.content.includes("cookie=[redacted]"), who2.body.content);

	// 标签隔离：各自 list 只有自己的标签，且不泄露他人 URL/targetId
	const t1 = await gw.api("GET", `${S(s1)}/tabs`);
	const t2 = await gw.api("GET", `${S(s2)}/tabs`);
	const t3 = await gw.api("GET", `${S(s3)}/tabs`);
	assert.equal(t1.body.tabs.length, 1);
	assert.equal(t2.body.tabs.length, 1);
	assert.equal(t3.body.tabs.length, 1);
	assert.ok(t1.body.tabs[0].url.endsWith("/login"));
	assert.ok(t2.body.tabs[0].url.endsWith("/whoami"));
	assert.ok(t3.body.tabs[0].url.endsWith("/whoami"));
	assert.notEqual(t1.body.tabs[0].id, t2.body.tabs[0].id);

	// 跨会话操作他人标签：找不到（404）
	const tab2 = t2.body.tabs[0];
	const crossClose = await gw.api("DELETE", `${S(s1)}/tabs/${tab2.id}`);
	assert.equal(crossClose.status, 404);
	const crossActivate = await gw.api("POST", `${S(s1)}/tabs/${tab2.id}/activate`, {});
	assert.equal(crossActivate.status, 404);
	const crossSnapshot = await gw.api("POST", `${S(s1)}/snapshot`, { tabId: tab2.id });
	assert.equal(crossSnapshot.status, 404);
	const crossNav = await gw.api("POST", `${S(s1)}/navigate`, { url: `${site.base}/nav1`, tabId: tab2.id });
	assert.equal(crossNav.status, 404);

	// s2 的页面未被 s1 影响
	const snap2 = await gw.api("POST", `${S(s2)}/snapshot`, {});
	assert.equal(snap2.status, 200);
	assert.ok(snap2.body.url.endsWith("/whoami"));

	for (const id of [s1, s2, s3]) await gw.api("DELETE", S(id));
});

test("单会话多标签：新建、切换、关闭、定向导航", { timeout: 180000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "multi-tab" })).body.session.id;
	const tab1 = await gw.api("POST", `${S(sid)}/tabs`, { url: `${site.base}/login` });
	assert.equal(tab1.status, 200);
	const tab2 = await gw.api("POST", `${S(sid)}/tabs`, { url: `${site.base}/second` });
	const tab3 = await gw.api("POST", `${S(sid)}/tabs`, { url: `${site.base}/nav1` });
	assert.equal(tab3.status, 200);
	const tabs = await gw.api("GET", `${S(sid)}/tabs`);
	assert.equal(tabs.body.tabs.length, 3);
	const urls = tabs.body.tabs.map((t: any) => t.url);
	assert.ok(urls.some((u: string) => u.endsWith("/login")));
	assert.ok(urls.some((u: string) => u.endsWith("/second")));
	assert.ok(urls.some((u: string) => u.endsWith("/nav1")));
	assert.equal(tabs.body.tabs.filter((t: any) => t.active).length, 1);

	// 切换到第一个标签并验证快照来自它
	const firstId = tabs.body.tabs[0].id;
	const activated = await gw.api("POST", `${S(sid)}/tabs/${firstId}/activate`, {});
	assert.equal(activated.status, 200);
	assert.equal(activated.body.activeTab.id, firstId);
	const snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.ok(snap.body.url.endsWith("/login"), snap.body.url);

	// 定向导航到另一个标签：只改变该标签并成为活动标签
	const secondId = tabs.body.tabs.find((t: any) => t.url.endsWith("/second")).id;
	const nav = await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/whoami`, tabId: secondId });
	assert.equal(nav.status, 200);
	assert.equal(nav.body.page.tabId, secondId);
	assert.ok(nav.body.page.url.endsWith("/whoami"));
	const tabsAfterNav = await gw.api("GET", `${S(sid)}/tabs`);
	assert.equal(tabsAfterNav.body.tabs.length, 3);
	assert.ok(tabsAfterNav.body.tabs.find((t: any) => t.id === firstId).url.endsWith("/login"));

	// 关闭当前活动标签后自动选择相邻标签
	const closed = await gw.api("DELETE", `${S(sid)}/tabs/${secondId}`);
	assert.equal(closed.status, 200);
	assert.equal(closed.body.tabs.length, 2);
	assert.ok(closed.body.activeTab && closed.body.activeTab.id !== secondId);
	const snapAfter = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(snapAfter.status, 200);

	await gw.api("DELETE", S(sid));
});

test("弹窗自动归属发起会话并持久化，其他会话不可见", { timeout: 180000 }, async () => {
	const a = await gw.api("POST", "/api/v1/sessions", { label: "popup-owner" });
	const b = await gw.api("POST", "/api/v1/sessions", { label: "popup-other" });
	const owner = a.body.session.id;
	const other = b.body.session.id;
	assert.equal((await gw.api("POST", `${S(owner)}/open`, { url: `${site.base}/popup` })).status, 200);
	const snap = await gw.api("POST", `${S(owner)}/snapshot`, {});
	const link = findRef(snap.body, "link", "打开第二页");
	assert.equal((await gw.api("POST", `${S(owner)}/click`, { ref: link })).status, 200);
	let tabs: any[] = [];
	for (let i = 0; i < 80; i++) {
		tabs = (await gw.api("GET", `${S(owner)}/tabs`)).body.tabs ?? [];
		if (tabs.some((tab) => tab.url.endsWith("/second"))) break;
		await sleep(150);
	}
	assert.equal(tabs.length, 2, JSON.stringify(tabs));
	assert.ok(tabs.some((tab) => tab.url.endsWith("/second")), JSON.stringify(tabs));
	assert.equal(tabs.filter((tab) => tab.active).length, 1);
	const otherTabs = (await gw.api("GET", `${S(other)}/tabs`)).body.tabs;
	assert.equal(otherTabs.length, 0);
	const first = tabs.find((tab) => tab.url.endsWith("/popup"));
	assert.equal((await gw.api("POST", `${S(owner)}/tabs/${first.id}/activate`, {})).status, 200);
	const closed = await gw.api("DELETE", `${S(owner)}/tabs/${tabs.find((tab) => tab.url.endsWith("/second")).id}`);
	assert.equal(closed.status, 200);
	assert.equal(closed.body.tabs.length, 1);
	await gw.api("DELETE", S(owner));
	await gw.api("DELETE", S(other));
});

test("人工接管操作：导航、标签、历史、复制、上传、下载与令牌校验", { timeout: 180000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "human-ops" })).body.session.id;
	const opened = await createSessionWithPage(gw, "human-dummy", `${site.base}/download`);
	await gw.api("DELETE", `/api/v1/sessions/${opened.sessionId}`);
	await gw.api("POST", `${S(sid)}/open`, { url: `${site.base}/download` });
	const snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	const dlRef = findRef(snap.body, "link", "下载报告");
	const claim = await gw.api("POST", `${S(sid)}/takeover`, {});
	assert.equal(claim.status, 200);
	const ctrl = claim.body.controllerToken;
	const human = (path: string, body: Record<string, unknown> = {}) => gw.api("POST", `${S(sid)}${path}`, { controllerToken: ctrl, ...body });

	// 错误令牌一律拒绝
	assert.equal((await gw.api("POST", `${S(sid)}/human/navigate`, { controllerToken: "wrong", url: `${site.base}/second` })).status, 403);
	assert.equal((await gw.api("POST", `${S(sid)}/human/copy`, { controllerToken: "wrong" })).status, 403);
	assert.equal((await gw.api("POST", `${S(sid)}/snapshot`, {})).status, 409, "接管中 AI 仍被拒绝");

	// 人工点击页面下载链接：进入本会话手动下载目录并自动登记
	const stream0 = await openStream(gw.streamUrl(sid));
	stream0.send({ type: "controller", token: ctrl });
	await stream0.waitFor((m) => m.type === "controller" && m.ok === true);
	await stream0.waitFor((m) => m.type === "frame", 10000);
	await sleep(250);
	stream0.send({ type: "input_mouse", eventType: "mousePressed", x: 60, y: 40, button: "left", clickCount: 1 });
	stream0.send({ type: "input_mouse", eventType: "mouseReleased", x: 60, y: 40, button: "left", clickCount: 1 });
	let manual: any;
	for (let i = 0; i < 80 && !manual; i++) {
		const detail = await gw.api("GET", S(sid));
		manual = (detail.body.session.downloads ?? []).find((d: any) => d.filename.includes("report.txt"));
		if (!manual) await sleep(150);
	}
	assert.ok(manual, "人工点击下载应被登记");
	const manualContent = await fetch(`${gw.base}${manual.contentPath}`, { headers: { authorization: `Bearer ${gw.token}` } });
	assert.ok((await manualContent.text()).includes("report content"));
	stream0.close();

	// 下载（人工令牌指定 ref）
	const dl = await human("/human/download", { ref: dlRef });
	assert.equal(dl.status, 200, JSON.stringify(dl.body));
	assert.ok(dl.body.download.filename.includes("report.txt"));
	const content = await fetch(`${gw.base}${dl.body.download.contentPath}`, { headers: { authorization: `Bearer ${gw.token}` } });
	assert.ok((await content.text()).includes("report content"));

	// 导航、历史、标签
	assert.equal((await human("/human/navigate", { url: `${site.base}/nav1` })).status, 200);
	assert.ok((await human("/human/navigate", { url: `${site.base}/nav2` })).body.page.url.endsWith("/nav2"));
	assert.ok((await human("/human/history", { action: "back" })).body.page.url.endsWith("/nav1"));
	assert.ok((await human("/human/history", { action: "forward" })).body.page.url.endsWith("/nav2"));
	assert.equal((await human("/human/history", { action: "reload" })).status, 200);
	const newTab = await human("/human/tabs", { url: `${site.base}/select` });
	assert.equal(newTab.status, 200);
	assert.equal(newTab.body.tab.tabs.length, 2);
	const firstTab = newTab.body.tab.tabs.find((tab: any) => !tab.active);
	const activated = await human(`/human/tabs/${firstTab.id}/activate`, {});
	assert.equal(activated.status, 200);
	assert.equal(activated.body.activeTab.id, firstTab.id);

	// 复制选区（仅文本返回，不写日志）
	const selected = await human("/human/tabs", { url: `${site.base}/select` });
	const copyTab = selected.body.tab;
	assert.ok(copyTab.url.endsWith("/select"));
	const copied = await human("/human/copy", {});
	assert.equal(copied.status, 200);
	assert.match(copied.body.text, /hello-selection/);

	// 上传：点击页面文件控件触发 file_chooser，控制连接收到后上传票据文件
	const uploadTab = await human("/human/tabs", { url: `${site.base}/upload` });
	assert.equal(uploadTab.status, 200);
	const stream = await openStream(gw.streamUrl(sid));
	stream.send({ type: "controller", token: ctrl });
	await stream.waitFor((m) => m.type === "controller" && m.ok === true);
	await stream.waitFor((m) => m.type === "status" && m.connected && m.screencasting, 10000);
	await sleep(300);
	for (let attempt = 0; attempt < 3; attempt++) {
		stream.send({ type: "input_mouse", eventType: "mousePressed", x: 60, y: 40, button: "left", clickCount: 1 });
		stream.send({ type: "input_mouse", eventType: "mouseReleased", x: 60, y: 40, button: "left", clickCount: 1 });
		await sleep(400);
		if (stream.messages.some((m) => m.type === "file_chooser")) break;
	}
	const chooser = await stream.waitFor((m) => m.type === "file_chooser", 10000);
	const fileRes = await gw.raw("POST", `${S(sid)}/files?filename=note.txt`, Buffer.from("hello-file"), { "content-type": "application/octet-stream" });
	const file = await fileRes.json();
	const uploaded = await human("/human/upload", { backendNodeId: chooser.backendNodeId, fileIds: [file.fileId] });
	assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
	assert.equal(uploaded.body.uploaded, 1);
	assert.deepEqual(uploaded.body.files, ["note.txt"]);
	stream.close();

	// 交还后 AI 恢复并看到上传结果；日志不含选区/文件内容
	await gw.api("POST", `${S(sid)}/release`, { controllerToken: ctrl });
	const extract = await gw.api("POST", `${S(sid)}/extract`, {});
	assert.equal(extract.status, 200);
	assert.ok(extract.body.content.includes("已选择:note.txt"), extract.body.content);
	const logs = await gw.api("GET", "/api/v1/logs?limit=300");
	const text = JSON.stringify(logs.body);
	assert.ok(!text.includes("hello-selection"));
	assert.ok(!text.includes("hello-file"));
	await gw.api("DELETE", S(sid));
});

test("文件上传与下载", { timeout: 180000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "files" })).body.session.id;

	// 下载
	await gw.api("POST", `${S(sid)}/open`, { url: `${site.base}/download` });
	let snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	const dlRef = findRef(snap.body, "link", "下载报告");
	const dl = await gw.api("POST", `${S(sid)}/download`, { ref: dlRef });
	assert.equal(dl.status, 200, JSON.stringify(dl.body));
	const info = dl.body.download;
	assert.equal(info.filename, "report.txt");
	assert.ok(info.size > 0);
	const contentRes = await gw.raw("GET", info.contentPath);
	assert.equal(contentRes.status, 200);
	assert.equal(await contentRes.text(), "report content 1234567890\n");
	const list = await gw.api("GET", `${S(sid)}/downloads`);
	assert.equal(list.body.downloads.length, 1);
	const delDl = await gw.api("DELETE", `${S(sid)}/downloads/${info.downloadId}`);
	assert.equal(delDl.status, 200);

	// 非下载链接不应误报下载
	await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/second` });
	snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	const homeRef = findRef(snap.body, "link", "去登录");
	const badDl = await gw.api("POST", `${S(sid)}/download`, { ref: homeRef });
	assert.ok(badDl.status >= 400, JSON.stringify(badDl.body));

	// 上传：文件先进入网关上传区，浏览器只用网关管理的文件
	const upNav = await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/upload` });
	assert.equal(upNav.status, 200, JSON.stringify(upNav.body));
	snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(snap.status, 200, JSON.stringify(snap.body));
	const fileRef = findRef(snap.body, "button", "Choose File");
	const uploadRes = await gw.raw("POST", `${S(sid)}/files?filename=${encodeURIComponent("说明.txt")}`, Buffer.from("upload body 内容"), { "content-type": "application/octet-stream" });
	assert.equal(uploadRes.status, 200);
	const up = await uploadRes.json();
	assert.equal(up.filename, "说明.txt");
	const attached = await gw.api("POST", `${S(sid)}/upload`, { ref: fileRef, fileIds: [up.fileId] });
	assert.equal(attached.status, 200, JSON.stringify(attached.body));
	assert.equal(attached.body.uploaded, 1);
	const extracted = await gw.api("POST", `${S(sid)}/extract`, {});
	assert.ok(extracted.body.content.includes("已选择:说明.txt"), extracted.body.content);

	// 其他会话不能复用该 fileId
	const other = (await gw.api("POST", "/api/v1/sessions", { label: "other" })).body.session.id;
	await gw.api("POST", `${S(other)}/open`, { url: `${site.base}/upload` });
	const otherSnap = await gw.api("POST", `${S(other)}/snapshot`, {});
	const otherRef = findRef(otherSnap.body, "button", "Choose File");
	const crossUpload = await gw.api("POST", `${S(other)}/upload`, { ref: otherRef, fileIds: [up.fileId] });
	assert.equal(crossUpload.status, 404);

	await gw.api("DELETE", S(sid));
	await gw.api("DELETE", S(other));
});

test("URL 校验与页面侧防护代理阻止访问调试端口/网关端口", { timeout: 180000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "security" })).body.session.id;
	for (const url of ["file:///etc/passwd", "javascript:alert(1)", "chrome://version", "devtools://devtools", "data:text/html,<h1>x</h1>"]) {
		const res = await gw.api("POST", `${S(sid)}/navigate`, { url });
		assert.equal(res.status, 403, `${url} 应被拒绝: ${JSON.stringify(res.body)}`);
		assert.equal(res.body.error.code, "forbidden_url");
	}
	const cdpPort = Number(readFileSync(path.join(gw.dataDir, "chromium-profile", "DevToolsActivePort"), "utf8").split("\n")[0]);
	assert.ok(cdpPort > 0);
	const directCdp = await gw.api("POST", `${S(sid)}/navigate`, { url: `http://127.0.0.1:${cdpPort}/json/version` });
	assert.equal(directCdp.status, 403);
	const directGw = await gw.api("POST", `${S(sid)}/navigate`, { url: `${gw.base}/healthz` });
	assert.equal(directGw.status, 403);

	// 页面脚本直接 fetch 调试端口与网关端口也必须被防护代理拦截
	const probe = async (target: string) => {
		const nav = await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/fetch?u=${encodeURIComponent(target)}` });
		assert.equal(nav.status, 200, JSON.stringify(nav.body));
		const waited = await gw.api("POST", `${S(sid)}/wait`, { text: "STATUS:", timeoutMs: 8000 }).catch(() => ({ status: 0 }));
		const ex = await gw.api("POST", `${S(sid)}/extract`, {});
		assert.equal(ex.status, 200, JSON.stringify(ex.body));
		return { waited: waited.status === 200, content: String(ex.body.content ?? "") };
	};
	const cdpProbe = await probe(`http://127.0.0.1:${cdpPort}/json/version`);
	assert.ok(cdpProbe.content.includes("STATUS:403"), cdpProbe.content);
	assert.ok(!cdpProbe.content.includes("webSocketDebuggerUrl"), cdpProbe.content);
	const gwProbe = await probe(`${gw.base}/api/v1/sessions`);
	assert.ok(gwProbe.content.includes("STATUS:403"), gwProbe.content);

	await gw.api("DELETE", S(sid));
});

test("人工接管互斥、接管期间禁止 AI 读取/操作、实时画面与输入、断线宽限", { timeout: 180000 }, async () => {
	await gw.api("PATCH", "/api/v1/config", { takeoverGraceSeconds: 1 });
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "takeover" })).body.session.id;
	await gw.api("POST", `${S(sid)}/open`, { url: `${site.base}/anim` });
	const before = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(before.status, 200);

	// 观察者 A 连接实时画面
	const observer = await openStream(gw.streamUrl(sid));
	const ready = await observer.waitFor((m) => m.type === "ready");
	assert.equal(ready.sessionId, sid);
	const frame = await observer.waitFor((m) => m.type === "frame");
	assert.ok(frame.data.length > 100);
	assert.equal(frame.metadata.deviceWidth, 390);
	assert.equal(frame.metadata.deviceHeight, 780);
	assert.ok(!observer.types.has("tabs"), "上游 tabs 消息不能透传");
	assert.ok(!observer.types.has("console"), "上游 console 消息不能透传");

	// 观察者未接管时不能输入
	observer.send({ type: "input_mouse", eventType: "mousePressed", x: 50, y: 40, button: "left", clickCount: 1 });
	const rejected = await observer.waitFor((m) => m.type === "error" && m.code === "not_controller");
	assert.equal(rejected.code, "not_controller");

	// 接管
	const tk = await gw.api("POST", `${S(sid)}/takeover`, {});
	assert.equal(tk.status, 200);
	const token = tk.body.controllerToken;
	assert.ok(token && token.length > 10);
	assert.equal(tk.body.controller.mode, "human");

	// AI 在接管期间禁止读取快照/截图/提取/操作
	for (const [method, p, body] of [
		["POST", `${S(sid)}/snapshot`, {}],
		["POST", `${S(sid)}/screenshot`, {}],
		["POST", `${S(sid)}/extract`, {}],
		["POST", `${S(sid)}/click`, { ref: "@e1" }],
		["POST", `${S(sid)}/navigate`, { url: `${site.base}/login` }],
		["POST", `${S(sid)}/tabs`, { url: `${site.base}/login` }],
	] as const) {
		const res = await gw.api(method, p, body);
		assert.equal(res.status, 409, `${p} 应被人工接管阻止：${JSON.stringify(res.body)}`);
		assert.equal(res.body.error.code, "human_takeover");
	}

	// 第二个人工接管被拒绝
	const tk2 = await gw.api("POST", `${S(sid)}/takeover`, {});
	assert.equal(tk2.status, 409);
	assert.equal(tk2.body.error.code, "already_taken");
	// 相同令牌可恢复（幂等）
	const resumed = await gw.api("POST", `${S(sid)}/takeover`, { token });
	assert.equal(resumed.status, 200);
	assert.equal(resumed.body.resumed, true);
	assert.equal(resumed.body.controllerToken, token);

	// 绑定控制者通道并发送触摸事件与鼠标点击（点击顶部整宽链接跳转到 /second）
	observer.send({ type: "controller", token });
	const bound = await observer.waitFor((m) => m.type === "controller" && m.ok === true);
	assert.equal(bound.ok, true);
	observer.send({ type: "input_touch", eventType: "touchStart", touchPoints: [{ x: 100, y: 40, id: 1 }] });
	observer.send({ type: "input_touch", eventType: "touchEnd", touchPoints: [] });
	observer.send({ type: "input_mouse", eventType: "mousePressed", x: 100, y: 40, button: "left", clickCount: 1 });
	observer.send({ type: "input_mouse", eventType: "mouseReleased", x: 100, y: 40, button: "left", clickCount: 1 });
	let navigated = false;
	for (let i = 0; i < 30; i++) {
		const tabs = await gw.api("GET", `${S(sid)}/tabs`);
		if (tabs.body.tabs[0]?.url.endsWith("/second")) { navigated = true; break; }
		await sleep(150);
	}
	assert.ok(navigated, "人工输入应能驱动页面跳转");

	// 第二个观察者只读：能收帧但不能输入
	const observer2 = await openStream(gw.streamUrl(sid));
	await observer2.waitFor((m) => m.type === "frame");
	observer2.send({ type: "input_keyboard", eventType: "keyDown", key: "Enter" });
	const rej2 = await observer2.waitFor((m) => m.type === "error" && m.code === "not_controller");
	assert.equal(rej2.code, "not_controller");
	observer2.close();

	// 错误令牌不能交还
	const wrongRelease = await gw.api("POST", `${S(sid)}/release`, { controllerToken: "nope" });
	assert.equal(wrongRelease.status, 403);

	// 控制者断线：宽限期内保持接管，宽限期后自动交还 AI
	observer.close();
	await sleep(250);
	const tabsState = await gw.api("GET", S(sid));
	assert.equal(tabsState.body.session.controller.mode, "human", "宽限期内仍为人工接管");
	await sleep(1400);
	const afterGrace = await gw.api("GET", S(sid));
	assert.equal(afterGrace.body.session.controller.mode, "ai", "宽限期结束后应自动交还 AI");
	const snapAfter = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(snapAfter.status, 200);

	// 显式交还 AI
	const tk3 = await gw.api("POST", `${S(sid)}/takeover`, {});
	const stream3 = await openStream(gw.streamUrl(sid));
	await stream3.waitFor((m) => m.type === "ready");
	stream3.send({ type: "controller", token: tk3.body.controllerToken });
	await stream3.waitFor((m) => m.type === "controller" && m.ok === true);
	const released = await gw.api("POST", `${S(sid)}/release`, { controllerToken: tk3.body.controllerToken });
	assert.equal(released.status, 200);
	assert.equal(released.body.controller.mode, "ai");
	const ctrlMsg = await stream3.waitFor((m) => m.type === "controller" && m.state?.mode === "ai");
	stream3.close();
	assert.equal(ctrlMsg.state.mode, "ai");
	const snapFinal = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(snapFinal.status, 200);

	await gw.api("PATCH", "/api/v1/config", { takeoverGraceSeconds: 15 });
	await gw.api("DELETE", S(sid));
});

test("实时画面帧率控制与 ack 节流", { timeout: 180000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "stream" })).body.session.id;
	await gw.api("POST", `${S(sid)}/open`, { url: `${site.base}/anim` });
	const client = await openStream(gw.streamUrl(sid));
	await client.waitFor((m) => m.type === "status");
	client.send({ type: "config", maxFps: 2 });
	await client.waitFor((m) => m.type === "config" && m.maxFps === 2);
	const startCount = client.frames.length;
	await sleep(1500);
	const added = client.frames.length - startCount;
	assert.ok(added >= 1 && added <= 5, `2fps 上限下 1.5 秒内的帧数异常：${added}`);

	// 切换到 ack 节流：未 ack 前不再发送新帧
	client.send({ type: "config", pacing: "ack" });
	await client.waitFor((m) => m.type === "config" && m.pacing === "ack");
	const waitFrame = async (min: number) => {
		for (let i = 0; i < 40 && client.frames.length < min; i++) await sleep(100);
	};
	await waitFrame(client.frames.length + 1);
	const inFlight = client.frames[client.frames.length - 1];
	client.send({ type: "ack", seq: inFlight.seq });
	await client.waitFor((m) => m.type === "frame" && m.seq > inFlight.seq, 5000);
	client.close();
	await gw.api("DELETE", S(sid));
});

test("会话画质配置与宿主资源信息", { timeout: 180000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "quality" })).body.session.id;
	const upd = await gw.api("PATCH", S(sid), { quality: 40, maxFps: 5 });
	assert.equal(upd.status, 200);
	assert.equal(upd.body.session.quality, 40);
	assert.equal(upd.body.session.maxFps, 5);
	const invalid = await gw.api("PATCH", S(sid), { quality: 5 });
	assert.equal(invalid.status, 400);
	const res = await gw.api("GET", "/api/v1/resources");
	assert.equal(res.status, 200);
	assert.ok(res.body.resources.gateway.rssBytes > 0);
	assert.ok(res.body.resources.host.memoryTotalBytes > 0);
	assert.ok(res.body.browser.running);
	const overview = await gw.api("GET", "/api/v1/overview");
	assert.ok(overview.body.counts.sessions >= 1);
	const cfg = await gw.api("GET", "/api/v1/config");
	assert.ok(cfg.body.runtime && !JSON.stringify(cfg.body).includes(gw.token), "配置接口不能返回 Token");
	await gw.api("DELETE", S(sid));
});

test("浏览器崩溃后自动重启并恢复会话标签", { timeout: 240000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "crash" })).body.session.id;
	await gw.api("POST", `${S(sid)}/open`, { url: `${site.base}/login` });
	const snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	const fu = await gw.api("POST", `${S(sid)}/fill`, { ref: findRef(snap.body, "textbox", "用户名"), text: "崩溃前的用户" });
	assert.equal(fu.status, 200, JSON.stringify(fu.body));
	const fp = await gw.api("POST", `${S(sid)}/fill`, { ref: findRef(snap.body, "textbox", "密码"), text: "pw-crash" });
	assert.equal(fp.status, 200, JSON.stringify(fp.body));
	const clicked = await gw.api("POST", `${S(sid)}/click`, { ref: findRef(snap.body, "button", "登录") });
	assert.equal(clicked.status, 200, JSON.stringify(clicked.body));
	const afterLogin = await gw.api("POST", `${S(sid)}/extract`, {});
	assert.ok(afterLogin.body.content.includes("崩溃前的用户 已登录"), JSON.stringify(afterLogin.body));

	// 先做一次优雅的浏览器重启，让 profile 中的登录状态确实落盘（Chrome 对 localStorage 有批量落盘延迟），
	// 也顺带验证浏览器的受控重启与标签恢复。
	const pid0 = await gw.chromiumPid();
	const restart = await gw.api("POST", "/api/v1/browser/restart", {});
	assert.equal(restart.status, 200);
	let pid1: number | null = null;
	for (let i = 0; i < 120; i++) {
		await sleep(300);
		const overview = await gw.api("GET", "/api/v1/overview");
		if (overview.body.browser?.running && overview.body.browser.pid && overview.body.browser.pid !== pid0) {
			pid1 = overview.body.browser.pid;
			break;
		}
	}
	assert.ok(pid1 && pid1 !== pid0, "浏览器应完成受控重启");
	for (let i = 0; i < 80; i++) {
		const tabs = await gw.api("GET", `${S(sid)}/tabs`);
		const list = tabs.body.tabs ?? [];
		if (list.length === 1 && list[0].url.endsWith("/login")) break;
		await sleep(300);
	}

	const second = await gw.api("POST", `${S(sid)}/tabs`, { url: `${site.base}/second` });
	assert.equal(second.status, 200, JSON.stringify(second.body));
	const beforeTabs = await gw.api("GET", `${S(sid)}/tabs`);
	assert.equal(beforeTabs.body.tabs.length, 2);
	const activeBefore = beforeTabs.body.tabs.find((t: any) => t.active).url;

	// 模拟浏览器进程崩溃
	const pid = await gw.chromiumPid();
	assert.ok(pid && pid > 1);
	process.kill(pid, "SIGKILL");

	let newPid: number | null = null;
	for (let i = 0; i < 120; i++) {
		await sleep(300);
		const overview = await gw.api("GET", "/api/v1/overview");
		if (overview.body.browser?.running && overview.body.browser.pid && overview.body.browser.pid !== pid) {
			newPid = overview.body.browser.pid;
			break;
		}
	}
	assert.ok(newPid && newPid !== pid, "Chromium 应自动重启");

	let restored: any[] = [];
	for (let i = 0; i < 100; i++) {
		const tabs = await gw.api("GET", `${S(sid)}/tabs`);
		restored = tabs.body.tabs ?? [];
		if (restored.length === 2 && restored.every((t: any) => !t.url.startsWith("about:"))) break;
		await sleep(300);
	}
	assert.equal(restored.length, 2, JSON.stringify(restored));
	const urls = restored.map((t: any) => t.url).sort();
	assert.deepEqual(urls, [`${site.base}/login`, `${site.base}/second`].sort());
	const activeAfter = restored.find((t: any) => t.active)?.url;
	assert.equal(activeAfter, activeBefore, "恢复后活动标签应保持");

	const snapAfter = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(snapAfter.status, 200);
	await gw.api("POST", `${S(sid)}/navigate`, { url: `${site.base}/whoami` });
	const who = await gw.api("POST", `${S(sid)}/extract`, {});
	assert.ok(who.body.content.includes("cookieHasSession=true"), `登录 Cookie 应跨重启与崩溃保留：${who.body.content}`);
	assert.ok(who.body.content.includes("390x780@2"), who.body.content);
	assert.ok(!who.body.content.includes("pw-crash"), who.body.content);

	await gw.api("DELETE", S(sid));
});

test("服务重启后恢复会话、标签与登录状态", { timeout: 240000 }, async () => {
	const sid = (await gw.api("POST", "/api/v1/sessions", { label: "restart" })).body.session.id;
	await gw.api("POST", `${S(sid)}/open`, { url: `${site.base}/login` });
	const snap = await gw.api("POST", `${S(sid)}/snapshot`, {});
	await gw.api("POST", `${S(sid)}/fill`, { ref: findRef(snap.body, "textbox", "用户名"), text: "重启前的用户" });
	await gw.api("POST", `${S(sid)}/click`, { ref: findRef(snap.body, "button", "登录") });
	const tab2 = await gw.api("POST", `${S(sid)}/tabs`, { url: `${site.base}/second` });
	assert.equal(tab2.status, 200);
	const before = await gw.api("GET", `${S(sid)}/tabs`);
	assert.equal(before.body.tabs.length, 2);
	// 删除其他遗留会话，避免干扰断言
	for (const s of (await gw.api("GET", "/api/v1/sessions")).body.sessions) {
		if (s.id !== sid) await gw.api("DELETE", S(s.id));
	}

	// 重启网关进程（同一数据目录与端口）
	await gw.stop();
	await gw.start();

	const sessions = await gw.api("GET", "/api/v1/sessions");
	assert.equal(sessions.body.sessions.length, 1);
	assert.equal(sessions.body.sessions[0].id, sid);
	assert.equal(sessions.body.sessions[0].controller.mode, "ai");

	let tabs: any[] = [];
	for (let i = 0; i < 80; i++) {
		const res = await gw.api("GET", `${S(sid)}/tabs`);
		tabs = res.body.tabs ?? [];
		if (tabs.length === 2 && tabs.every((t: any) => !t.url.startsWith("about:"))) break;
		await sleep(300);
	}
	assert.equal(tabs.length, 2);
	assert.ok(tabs.some((t: any) => t.url.endsWith("/login")));
	assert.ok(tabs.some((t: any) => t.url.endsWith("/second")));

	const snapAfter = await gw.api("POST", `${S(sid)}/snapshot`, {});
	assert.equal(snapAfter.status, 200, JSON.stringify(snapAfter.body));
	const newTab = await gw.api("POST", `${S(sid)}/tabs`, { url: `${site.base}/whoami` });
	assert.equal(newTab.status, 200);
	const who = await gw.api("POST", `${S(sid)}/extract`, {});
	assert.ok(who.body.content.includes("user=重启前的用户"), who.body.content);
	assert.ok(who.body.content.includes("390x780@2"), who.body.content);

	await gw.api("DELETE", S(sid));
});
