/** 管理后台真实浏览器烟雾测试：真实 Chromium + 网关注入会话，验证布局与交互。 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { createGateway, startMockSite, sleep } from "./helpers.ts";

function findChromeBin(): string {
	const home = process.env.HOME ?? "";
	const candidates = [process.env.CHROME_BIN, `${home}/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome`, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].filter(Boolean) as string[];
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	// readFileSync on a binary works, so if nothing matched fall back to env
	throw new Error("未找到 UI 测试用 Chromium");
}

test("管理后台：登录、视图、实时画面、接管与响应式布局", { timeout: 300000 }, async () => {
	const site = await startMockSite();
	const profile = mkdtempSync(path.join(tmpdir(), "gw-ui-profile-"));
	let gw: Awaited<ReturnType<typeof createGateway>> | undefined;
	let child: ReturnType<typeof spawn> | undefined;
	let ws: WebSocket | undefined;
	try {
		gw = await createGateway();
		child = spawn(findChromeBin(), ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
		const session = (await gw.api("POST", "/api/v1/sessions", { label: "UI 演示会话" })).body.session.id;
		await gw.api("POST", `/api/v1/sessions/${session}/open`, { url: `${site.base}/login` });
		await gw.api("POST", `/api/v1/sessions/${session}/tabs`, { url: `${site.base}/second` });

		let port = 0;
		for (let i = 0; i < 200 && !port; i++) {
			try {
				port = Number(readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
			} catch { /* not ready */ }
			if (!port) await sleep(100);
		}
		assert.ok(port > 0, "UI 测试浏览器未启动");
		const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
		ws = new WebSocket(version.webSocketDebuggerUrl);
		const errors: string[] = [];
		const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
		let seq = 0;
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw));
			if (msg.id && pending.has(msg.id)) {
				const p = pending.get(msg.id)!;
				pending.delete(msg.id);
				msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
				return;
			}
			if (msg.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(msg.params.exceptionDetails).slice(0, 300)}`);
			if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
				errors.push(`console.error: ${(msg.params.args ?? []).map((a: any) => a.value ?? a.description).join(" ").slice(0, 300)}`);
			}
		});
		await new Promise<void>((resolve, reject) => {
			ws!.on("open", () => resolve());
			ws!.on("error", reject);
		});
		const bsend = (method: string, params: Record<string, unknown> = {}, sid?: string) =>
			new Promise<any>((resolve, reject) => {
				const id = ++seq;
				pending.set(id, { resolve, reject });
				ws!.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
			});
		const { targetId } = await bsend("Target.createTarget", { url: "about:blank" });
		const { sessionId: page } = await bsend("Target.attachToTarget", { targetId, flatten: true });
		await bsend("Page.enable", {}, page);
		await bsend("Runtime.enable", {}, page);
		const send = (method: string, params: Record<string, unknown> = {}) => bsend(method, params, page);
		const evalJs = async (expression: string) => {
			const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
			if (r.exceptionDetails) throw new Error(`页面脚本错误：${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
			return r.result?.value;
		};
		const setViewport = (width: number, height: number) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
		const waitFor = async (expression: string, timeoutMs = 25000, label = expression) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				try {
					if (await evalJs(expression)) return;
				} catch { /* page navigating */ }
				await sleep(120);
			}
			let snapshot = "";
			try {
				snapshot = String(await evalJs("location.href + ' | ready=' + document.readyState + ' | ' + (document.body?.innerText ?? '').slice(0, 160).replace(/\\n/g, ' ')"));
			} catch { /* ignore */ }
			throw new Error(`等待超时：${label}（${snapshot}）`);
		};
		const audit = async (name: string) => {
			for (const [w, h] of [[320, 680], [390, 780], [1440, 900]] as const) {
				await setViewport(w, h);
				await sleep(200);
				const a = await evalJs(`(() => {
					const vw = window.innerWidth;
					const main = document.getElementById('main-scroll');
					const clipped = [];
					document.querySelectorAll('button, .card, .nav-item, .tab-item, .session-card').forEach(el => {
						const r = el.getBoundingClientRect();
						if (r.width === 0 || r.height === 0) return;
						if (r.right > vw + 1 || r.left < -1) clipped.push((el.id || el.className || el.textContent || '').toString().trim().slice(0, 30));
					});
					return { overflow: document.documentElement.scrollWidth - vw, mainOverflow: main ? main.scrollWidth - main.clientWidth : 0, clipped };
				})()`);
				assert.ok(a.overflow <= 1, `${name} ${w}x${h} 横向溢出 ${a.overflow}`);
				assert.ok(a.mainOverflow <= 1, `${name} ${w}x${h} 内容区横向溢出 ${a.mainOverflow}`);
				assert.deepEqual(a.clipped, [], `${name} ${w}x${h} 控件被裁切`);
			}
			await setViewport(390, 780);
		};

		await setViewport(390, 780);
		await send("Page.navigate", { url: `${gw.base}/` });
		await waitFor("document.readyState === 'complete' && !!document.getElementById('login-form')", 30000, "登录页");
		await audit("登录页");
		await evalJs(`(() => { const i = document.getElementById('login-token'); i.value = ${JSON.stringify(gw.token)}; document.getElementById('login-submit').click(); return true; })()`);
		await waitFor("document.getElementById('hdr-title')?.textContent === '运行概览' && !!document.querySelector('.grid .card')", 10000, "概览页");
		await audit("概览页");

		await evalJs("location.hash = '#/sessions'");
		await waitFor("!!document.querySelector('.session-card')", 10000, "会话列表");
		await audit("会话列表");
		await evalJs("document.querySelector('.session-card').click()");
		await waitFor("!!document.getElementById('stage') && !!document.querySelector('.tab-item')", 10000, "会话详情");
		await waitFor("document.querySelector('#stage')?.classList.contains('has-frame')", 30000, "实时画面首帧");
		await audit("会话详情");

		// 帧率浮层锚定与选择
		await evalJs("document.querySelector('[data-pop=\"fps\"]').click()");
		await sleep(200);
		const pop = await evalJs("(() => { const p = document.querySelector('.popover.open'); if (!p) return null; const r = p.getBoundingClientRect(); return { left: r.left, right: r.right, vw: innerWidth }; })()");
		assert.ok(pop && pop.left >= 0 && pop.right <= pop.vw + 1, "帧率浮层应在视口内");
		await evalJs("document.querySelector('[data-pop-option=\"fps\"][data-value=\"20\"]').click()");
		await sleep(200);
		assert.equal(await evalJs("document.getElementById('fps-label').textContent"), "20");
		assert.equal(await evalJs("document.querySelectorAll('.popover.open').length"), 0, "选择后浮层应关闭");

		// 接管 → 禁止 AI → 交还
		await evalJs("document.getElementById('btn-takeover').click()");
		await waitFor("document.getElementById('takeover-label')?.textContent === '交还 AI' && !document.getElementById('input-text').disabled", 8000, "接管生效");
		assert.equal((await gw.api("GET", `/api/v1/sessions/${session}`)).body.session.controller.mode, "human");
		assert.equal((await gw.api("POST", `/api/v1/sessions/${session}/snapshot`, {})).status, 409, "接管期间 AI 快照应被拒绝");
		assert.equal(await evalJs("!!document.getElementById('human-upload') && !!document.getElementById('upload-prompt') && !!document.getElementById('download-list')"), true);
		await evalJs("document.getElementById('btn-takeover').click()");
		await waitFor("document.getElementById('takeover-label')?.textContent === '接管'", 8000, "交还生效");
		assert.equal((await gw.api("GET", `/api/v1/sessions/${session}`)).body.session.controller.mode, "ai");
		assert.equal((await gw.api("POST", `/api/v1/sessions/${session}/snapshot`, {})).status, 200, "交还后 AI 应恢复");

		// 标签页切换与关闭
		await evalJs("document.querySelector('.tab-main').click()");
		await waitFor("(() => { const active = document.querySelector('.tab-item.active .tab-url'); return !!active && active.textContent.includes('/login'); })()", 20000, "切换到登录标签页");
		await evalJs("(() => { const btns = document.querySelectorAll('[data-tab-close]'); if (btns.length > 1) btns[btns.length - 1].click(); return true; })()");
		await waitFor("document.querySelectorAll('.tab-item').length === 1", 20000, "关闭标签页后列表更新");

		// 人工接管：地址导航、历史、右键菜单、人工新建标签
		await evalJs("document.getElementById('btn-takeover').click()");
		await waitFor("document.getElementById('takeover-label')?.textContent === '交还 AI' && !document.getElementById('human-url').disabled", 8000, "再次接管");
		await evalJs(`(() => { const u = document.getElementById('human-url'); u.value = ${JSON.stringify(`${site.base}/select`)}; document.getElementById('human-go').click(); return true; })()`);
		await waitFor(`document.getElementById('info-url')?.textContent.includes('/select')`, 20000, "接管导航");
		await evalJs("document.getElementById('btn-back').click()");
		await waitFor(`document.getElementById('info-url')?.textContent.includes('/login')`, 20000, "接管后退");
		await evalJs("document.getElementById('btn-forward').click()");
		await waitFor(`document.getElementById('info-url')?.textContent.includes('/select')`, 20000, "接管前进");
		await evalJs("document.getElementById('btn-reload').click()");
		await sleep(600);
		await evalJs("document.getElementById('stage').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 })); true");
		await waitFor("document.getElementById('stage-menu').hidden === false", 5000, "右键菜单显示");
		await evalJs("document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); true");
		await waitFor("document.getElementById('stage-menu').hidden === true", 5000, "右键菜单关闭");
		await evalJs("document.getElementById('btn-new-tab').click()");
		await waitFor("document.querySelectorAll('.tab-item').length === 2", 20000, "人工新建标签");
		await evalJs("document.querySelectorAll('[data-tab-close]')[1].click()");
		await waitFor("document.querySelectorAll('.tab-item').length === 1", 20000, "人工关闭标签");
		await evalJs("document.getElementById('btn-takeover').click()");
		await waitFor("document.getElementById('takeover-label')?.textContent === '接管'", 8000, "第三次交还");

		// 其余页面可访问
		await evalJs("location.hash = '#/browser'");
		await waitFor("!!document.getElementById('restart-browser')", 8000, "浏览器页");
		await audit("浏览器页");
		await evalJs("location.hash = '#/logs'");
		await waitFor("document.querySelectorAll('.log-row').length > 0", 8000, "日志页");
		await audit("日志页");
		await evalJs("location.hash = '#/config'");
		await waitFor("!!document.getElementById('config-form')", 8000, "配置页");
		await audit("配置页");
		await evalJs("document.getElementById('config-save').click()");
		await waitFor("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('配置已保存'))", 8000, "配置保存提示");

		assert.deepEqual(errors, [], `控制台存在错误：${errors.join(" | ")}`);
	} finally {
		try { ws?.close(); } catch { /* ignore */ }
		try { child?.kill("SIGKILL"); } catch { /* ignore */ }
		try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
		if (gw) await gw.cleanup().catch(() => undefined);
		await site.close();
	}
});
