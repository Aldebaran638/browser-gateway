import test from "node:test";
import assert from "node:assert/strict";
import { redactText, sanitizeUrl, scrubUrls, safeText } from "../src/sanitize.ts";
import { ControllerRegistry } from "../src/browser/controller.ts";
import { normalizeSettings, DEFAULT_SETTINGS } from "../src/config.ts";
import { GatewayError } from "../src/errors.ts";
import { LOGIN_HELP_SCRIPT } from "../src/browser/chromium.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("sanitizeUrl 去除凭据、敏感查询参数与片段", () => {
	assert.equal(sanitizeUrl("about:blank"), "about:blank");
	const u = sanitizeUrl("https://user:pass@example.com/path?q=hello&token=abc123&code=999#frag");
	assert.ok(!u.includes("user"));
	assert.ok(!u.includes("pass"));
	assert.ok(!u.includes("abc123"));
	assert.ok(!u.includes("999"));
	assert.ok(!u.includes("#frag"));
	assert.ok(u.includes("q=hello"));
	assert.ok(u.includes("%2A%2A%2A") || u.includes("***"));
	assert.equal(sanitizeUrl("not a url"), "[invalid-url]");
});

test("redactText 脱敏常见凭据形态", () => {
	const raw = "Authorization: Bearer abcdefghijklmnop password=hunter2 cookie: sessionid=xyz eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc-def_ghi";
	const safe = redactText(raw);
	assert.ok(!safe.includes("abcdefghijklmnop"));
	assert.ok(!safe.includes("hunter2"));
	assert.ok(!safe.includes("sessionid=xyz"));
	assert.ok(!safe.includes("eyJhbGciOiJIUzI1NiJ9."));
	const scrubbed = scrubUrls("打开 https://x.test/a?token=secretvalue&ok=1 失败");
	assert.ok(!scrubbed.includes("secretvalue"));
	const limited = safeText("x".repeat(1000), 50);
	assert.ok(limited.length < 100);
});

test("Edge login helper removes platform passkey prompts only on Microsoft sign-in hosts", () => {
	assert.match(LOGIN_HELP_SCRIPT, /login\\.live\\.com/);
	assert.match(LOGIN_HELP_SCRIPT, /PublicKeyCredential/);
	assert.match(LOGIN_HELP_SCRIPT, /navigator.*credentials/s);
	assert.ok(LOGIN_HELP_SCRIPT.length < 1200);
});

test("normalizeSettings 限制范围并保留默认值", () => {
	const s = normalizeSettings({ viewport: { width: 10, height: 99999, dpr: 99, mobile: false }, streamQuality: 999, streamMaxFps: 0, maxUploadBytes: 1 });
	assert.equal(s.viewport.width, 200);
	assert.equal(s.viewport.height, 4096);
	assert.equal(s.viewport.dpr, 4);
	assert.equal(s.viewport.mobile, false);
	assert.equal(s.streamQuality, 95);
	assert.equal(s.streamMaxFps, 1);
	assert.equal(s.maxUploadBytes, 1024);
	assert.equal(normalizeSettings(undefined).viewport.width, DEFAULT_SETTINGS.viewport.width);
	assert.equal(normalizeSettings(undefined).userAgent, DEFAULT_SETTINGS.userAgent);
});

test("ControllerRegistry 单控制者互斥、令牌校验与断线重连", async () => {
	const reg = new ControllerRegistry(10);
	const changes: string[] = [];
	reg.setChangeHandler((id) => changes.push(id));
	assert.equal(reg.state("s1").mode, "ai");

	const claim = reg.claim("s1");
	assert.equal(claim.resumed, false);
	assert.equal(reg.isHuman("s1"), true);
	assert.throws(() => reg.claim("s1"), (err: any) => err instanceof GatewayError && err.code === "already_taken");
	const resumed = reg.claim("s1", claim.token);
	assert.equal(resumed.resumed, true);
	assert.equal(resumed.token, claim.token);
	assert.throws(() => reg.assertAi("s1"), (err: any) => err instanceof GatewayError && err.code === "human_takeover");

	assert.equal(reg.bindConnection("s1", "wrong", "conn1"), false);
	assert.equal(reg.bindConnection("s1", claim.token, "conn1"), true);
	assert.equal(reg.canInput("s1", "conn1"), true);
	assert.equal(reg.canInput("s1", "conn2"), false);
	// A second connection binding the same token takes over the input channel.
	assert.equal(reg.bindConnection("s1", claim.token, "conn2"), true);
	assert.equal(reg.canInput("s1", "conn1"), false);
	assert.equal(reg.canInput("s1", "conn2"), true);

	// Disconnect -> grace period keeps control, reconnect resumes.
	reg.unbindConnection("s1", "conn2");
	assert.equal(reg.isHuman("s1"), true);
	assert.equal(reg.state("s1").connected, false);
	assert.equal(reg.bindConnection("s1", claim.token, "conn3"), true);
	assert.equal(reg.isHuman("s1"), true);

	assert.throws(() => reg.release("s1", "wrong-token"), (err: any) => err instanceof GatewayError && err.code === "not_controller");
	reg.release("s1", claim.token);
	assert.equal(reg.state("s1").mode, "ai");
	assert.equal(reg.isHuman("s1"), false);
	assert.ok(changes.length >= 4);
});

test("ControllerRegistry 断线宽限期结束后自动交还 AI", async () => {
	const reg = new ControllerRegistry(0.05);
	const { token } = reg.claim("s2");
	reg.bindConnection("s2", token, "c1");
	reg.unbindConnection("s2", "c1");
	assert.equal(reg.isHuman("s2"), true);
	await sleep(120);
	assert.equal(reg.isHuman("s2"), false);
	assert.equal(reg.state("s2").mode, "ai");
	reg.assertAi("s2");

	const immediate = new ControllerRegistry(0);
	const claim2 = immediate.claim("s3");
	immediate.bindConnection("s3", claim2.token, "c2");
	immediate.unbindConnection("s3", "c2");
	assert.equal(immediate.isHuman("s3"), false);
});
