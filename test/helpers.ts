/** Test harness: mock website + gateway lifecycle + API/WS helpers. */
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => resolve(port));
		});
	});
}

export interface MockSite {
	base: string;
	port: number;
	close(): Promise<void>;
}

export async function startMockSite(): Promise<MockSite> {
	const hits: string[] = [];
	const page = (title: string, body: string, script = "") =>
		`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;

	const routes: Record<string, () => { type: string; body: string; headers?: Record<string, string> }> = {
		"/login": () => ({
			type: "text/html; charset=utf-8",
			body: page(
				"Login",
				`<h1>登录</h1><form id="f"><input id="user" placeholder="用户名" /><input id="pass" type="password" placeholder="密码" /><button type="submit">登录</button></form><p id="out">未登录</p>`,
				`document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); const u = document.getElementById('user').value; localStorage.setItem('user', u); document.cookie = 'sessionid=s3cr3t-cookie; path=/'; document.getElementById('out').textContent = u + ' 已登录'; }); const u = localStorage.getItem('user'); if (u) document.getElementById('out').textContent = u + ' 已登录';`,
			),
		}),
		"/whoami": () => ({
			type: "text/html; charset=utf-8",
			body: page(
				"Who Am I",
				`<h1>身份</h1><p id="user"></p><p id="cookie"></p><p id="cookieState"></p><p id="env"></p>`,
				`document.getElementById('user').textContent = 'user=' + (localStorage.getItem('user') || 'none'); document.getElementById('cookie').textContent = 'cookie=' + (document.cookie || 'none'); document.getElementById('cookieState').textContent = 'cookieHasSession=' + ((document.cookie || '').includes('sessionid=')); document.getElementById('env').textContent = 'env=' + navigator.userAgent + ' | ' + innerWidth + 'x' + innerHeight + '@' + devicePixelRatio + ' | touch=' + ('ontouchstart' in window);`,
			),
		}),
		"/second": () => ({
			type: "text/html; charset=utf-8",
			body: page("Second Page", `<h1>第二页</h1><a id="home" href="/login">去登录</a><a id="dl-page" href="/download">下载页</a>`),
		}),
		"/nav1": () => ({ type: "text/html; charset=utf-8", body: page("Nav One", `<h1>导航一</h1><a id="to2" href="/nav2">下一页</a>`) }),
		"/popup": () => ({ type: "text/html; charset=utf-8", body: page("Popup", `<h1>弹窗</h1><a id="open-popup" href="/second" target="_blank">打开第二页</a>`) }),
		"/select": () => ({ type: "text/html; charset=utf-8", body: page("Select", `<h1>选区</h1><p id="sel">hello-selection</p>`, `const r=document.createRange(); r.selectNodeContents(document.getElementById('sel')); const s=getSelection(); s.removeAllRanges(); s.addRange(r);`) }),
		"/nav2": () => ({ type: "text/html; charset=utf-8", body: page("Nav Two", `<h1>导航二</h1><a id="back1" href="/nav1">上一页</a>`) }),
		"/anim": () => ({
			type: "text/html; charset=utf-8",
			body: page(
				"Animated",
				`<style>@keyframes m{from{transform:translateX(0)}to{transform:translateX(120px)}}#box{width:40px;height:40px;background:#e33;animation:m .6s infinite alternate}</style><div id="box"></div><a id="go" href="/second" style="position:fixed;left:0;top:0;width:390px;height:90px;display:block;background:#ddd">去第二页</a><p id="info"></p>`,
				`document.getElementById('info').textContent = 'inner=' + innerWidth + 'x' + innerHeight + '@' + devicePixelRatio;`,
			),
		}),
		"/download": () => ({
			type: "text/html; charset=utf-8",
			body: page("Download", `<h1>下载</h1><a id="dl" href="/report.txt" download="report.txt" style="position:fixed;left:0;top:0;width:140px;height:80px;display:block;z-index:9">下载报告</a>`),
		}),
		"/report.txt": () => ({ type: "text/plain; charset=utf-8", body: "report content 1234567890\n", headers: { "content-disposition": "attachment; filename=report.txt" } }),
		"/upload": () => ({
			type: "text/html; charset=utf-8",
			body: page(
				"Upload",
				`<h1>上传</h1><input type="file" id="file" style="position:fixed;left:0;top:0;width:120px;height:80px;z-index:9" /><p id="picked">未选择</p>`,
				`document.getElementById('file').addEventListener('change', (e) => { document.getElementById('picked').textContent = '已选择:' + e.target.files[0].name; });`,
			),
		}),
		"/wait": () => ({
			type: "text/html; charset=utf-8",
			body: page("Wait", `<h1>等待</h1><div id="holder"></div>`, `setTimeout(() => { const p = document.createElement('p'); p.id = 'late'; p.textContent = '延迟内容出现'; document.getElementById('holder').appendChild(p); }, 350);`),
		}),
		"/fetch": () => ({
			type: "text/html; charset=utf-8",
			body: page(
				"Fetch Probe",
				`<h1>探测</h1><pre id="out">待探测</pre>`,
				`const u = new URLSearchParams(location.search).get('u'); fetch(u).then(async r => { const t = await r.text(); document.getElementById('out').textContent = 'STATUS:' + r.status + '\\n' + t; }).catch(e => { document.getElementById('out').textContent = 'FETCH_ERROR'; });`,
			),
		}),
		"/long": () => ({
			type: "text/html; charset=utf-8",
			body: page("Long Page", `<h1>长页面</h1><div style="height:2400px;background:linear-gradient(#fff,#ccc)">顶部</div><a id="bottom" href="/second">底部链接</a>`),
		}),
		"/slow": () => ({ type: "text/html; charset=utf-8", body: page("Slow", `<h1>慢页面</h1>`) }),
	};

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		hits.push(url.pathname);
		const route = routes[url.pathname];
		if (!route) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end("not found");
			return;
		}
		const out = route();
		res.writeHead(200, { "content-type": out.type, "cache-control": "no-store", ...(out.headers ?? {}) });
		res.end(out.body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	return {
		base: `http://127.0.0.1:${port}`,
		port,
		hits: hits as unknown as string[],
		close: () => new Promise<void>((resolve) => {
			try { (server as any).closeAllConnections?.(); } catch { /* ignore */ }
			const timer = setTimeout(resolve, 2000);
			server.close(() => { clearTimeout(timer); resolve(); });
		}),
	} as MockSite & { hits: string[] };
}

export interface ApiResult {
	status: number;
	body: any;
}

export interface GatewayHandle {
	base: string;
	port: number;
	token: string;
	dataDir: string;
	api(method: string, apiPath: string, body?: unknown): Promise<ApiResult>;
	raw(method: string, apiPath: string, body?: Buffer, headers?: Record<string, string>): Promise<Response>;
	streamUrl(sessionId: string): string;
	chromiumPid(): Promise<number | null>;
	logs(): string[];
	stop(): Promise<void>;
	start(): Promise<void>;
	cleanup(): Promise<void>;
}

export interface StartOptions {
	dataDir?: string;
	token?: string;
	env?: Record<string, string>;
}

export async function createGateway(opts: StartOptions = {}): Promise<GatewayHandle> {
	const port = await freePort();
	const token = opts.token ?? `test-token-${Math.random().toString(36).slice(2)}`;
	const dataDir = opts.dataDir ?? mkdtempSync(path.join(tmpdir(), "gw-test-"));
	const base = `http://127.0.0.1:${port}`;
	let child: ChildProcess | undefined;
	let output = "";
	const logs: string[] = [];

	async function waitHealthy(timeoutMs = 90000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			try {
				const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1500) });
				const body = await res.json();
				if (res.ok && body?.ok) return;
			} catch { /* not up */ }
			await sleep(200);
		}
		throw new Error(`网关未就绪：\n${output.slice(-2000)}`);
	}

	async function start() {
		output = "";
		child = spawn(process.execPath, ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", path.join(ROOT, "src/index.ts")], {
			env: {
				...process.env,
				HOST: "127.0.0.1",
				PORT: String(port),
				DATA_DIR: dataDir,
				GATEWAY_TOKEN: token,
				AGENT_BROWSER_SOCKET_DIR: "",
				...(opts.env ?? {}),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout?.on("data", (d) => { output += String(d); logs.push(String(d)); if (process.env.TEST_VERBOSE) process.stderr.write(`[gw-out] ${String(d)}`); });
		child.stderr?.on("data", (d) => { output += String(d); logs.push(String(d)); if (process.env.TEST_VERBOSE) process.stderr.write(`[gw-err] ${String(d)}`); });
		try {
			await waitHealthy();
		} catch (err) {
			try { child.kill("SIGKILL"); } catch { /* ignore */ }
			child = undefined;
			throw err;
		}
	}

	async function stop() {
		const c = child;
		if (!c || c.exitCode !== null) return;
		c.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			let done = false;
			const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
			const timer = setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* ignore */ } finish(); }, 6000);
			c.once("exit", finish);
		});
		child = undefined;
	}

	try {
		await start();
	} catch (err) {
		try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
		throw err;
	}

	const handle: GatewayHandle = {
		base,
		port,
		token,
		dataDir,
		async api(method, apiPath, body) {
			const res = await fetch(base + apiPath, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body !== undefined ? { "content-type": "application/json" } : {}),
				},
				body: body !== undefined ? JSON.stringify(body) : undefined,
			});
			const text = await res.text();
			let parsed: any = text;
			try { parsed = JSON.parse(text); } catch { /* keep text */ }
			return { status: res.status, body: parsed };
		},
		async raw(method, apiPath, body, headers = {}) {
			return fetch(base + apiPath, {
				method,
				headers: { authorization: `Bearer ${token}`, ...headers },
				body: body ? new Uint8Array(body) : undefined,
			});
		},
		streamUrl(sessionId) {
			return `ws://127.0.0.1:${port}/api/v1/sessions/${sessionId}/stream?token=${encodeURIComponent(token)}`;
		},
		async chromiumPid() {
			const res = await handle.api("GET", "/api/v1/overview");
			return res.body?.browser?.pid ?? null;
		},
		logs() { return logs; },
		stop,
		start,
		async cleanup() {
			await stop();
			try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
		},
	};
	return handle;
}

export interface StreamClient {
	ws: WebSocket;
	types: Map<string, number>;
	frames: any[];
	messages: any[];
	waitFor(pred: (msg: any) => boolean, timeoutMs?: number): Promise<any>;
	send(msg: unknown): void;
	close(): void;
}

export function openStream(url: string): Promise<StreamClient> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		const types = new Map<string, number>();
		const frames: any[] = [];
		const messages: any[] = [];
		const waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
		ws.on("message", (data) => {
			let msg: any;
			try { msg = JSON.parse(String(data)); } catch { return; }
			types.set(msg.type, (types.get(msg.type) ?? 0) + 1);
			if (msg.type === "frame") frames.push(msg);
			messages.push(msg);
			for (const w of [...waiters]) {
				if (w.pred(msg)) {
					waiters.splice(waiters.indexOf(w), 1);
					w.resolve(msg);
				}
			}
		});
		ws.once("error", reject);
		ws.once("open", () => {
			resolve({
				ws,
				types,
				frames,
				messages,
				waitFor(pred, timeoutMs = 8000) {
					const existing = messages.find(pred);
					if (existing) return Promise.resolve(existing);
					return new Promise((resolveMsg, rejectMsg) => {
						const timer = setTimeout(() => rejectMsg(new Error(`等待流消息超时；已收到类型：${[...types.keys()].join(",")}`)), timeoutMs);
						waiters.push({
							pred,
							resolve: (m) => { clearTimeout(timer); resolveMsg(m); },
						});
					});
				},
				send(msg) { ws.send(JSON.stringify(msg)); },
				close() { try { ws.close(); } catch { /* ignore */ } },
			});
		});
	});
}

/** Create a session and open a URL; returns ids. */
export async function createSessionWithPage(gw: GatewayHandle, label: string, url: string) {
	const created = await gw.api("POST", "/api/v1/sessions", { label });
	const sessionId = created.body.session.id as string;
	const opened = await gw.api("POST", `/api/v1/sessions/${sessionId}/open`, { url });
	if (opened.status !== 200) throw new Error(`open 失败: ${JSON.stringify(opened.body)}`);
	return { sessionId, tabId: opened.body.page.tabId as string };
}

export function findRef(snapshotBody: any, role: string, nameIncludes?: string): string {
	const refs = snapshotBody.refs ?? {};
	for (const [ref, info] of Object.entries<any>(refs)) {
		if (info.role !== role) continue;
		if (nameIncludes && !String(info.name ?? "").includes(nameIncludes)) continue;
		return `@${ref}`;
	}
	throw new Error(`未找到元素 role=${role} name=${nameIncludes ?? ""} refs=${JSON.stringify(refs)}`);
}
