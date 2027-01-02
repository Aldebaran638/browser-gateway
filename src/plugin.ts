/**
 * Aldera plugin bridge: one gateway session per Aldera session/principal and the nine
 * browser.* tool contracts mapped onto the gateway's authenticated HTTP operations.
 * Tool names/parameters match the legacy mobile browser tools; refs rN map to gateway @eN.
 */
import type { SessionManager } from "./browser/manager.ts";
import { conflict, invalidRequest } from "./errors.ts";

type Input = Record<string, unknown>;
const MAIN_REF = /^r(\d+)$/;

function only(input: Input, allowed: readonly string[]): void {
	for (const key of Object.keys(input)) {
		if (!allowed.includes(key)) throw invalidRequest(`不支持的参数：${key}`);
	}
}

function optString(value: unknown, name: string, max = 4096): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length > max) throw invalidRequest(`${name} 无效`);
	return value;
}

function reqString(value: unknown, name: string, max = 4096): string {
	const out = optString(value, name, max);
	if (!out) throw invalidRequest(`缺少 ${name}`);
	return out;
}

function refToGateway(ref: unknown): string {
	if (typeof ref !== "string") throw invalidRequest("缺少元素引用");
	if (/^@e\d+$/.test(ref)) return ref;
	const m = MAIN_REF.exec(ref);
	if (!m) throw invalidRequest("元素引用格式无效");
	return `@e${m[1]}`;
}

function toSnapshot(result: any) {
	const elements: Record<string, unknown>[] = [];
	for (const [key, info] of Object.entries<any>(result.refs ?? {})) {
		if (elements.length === 120) break;
		const m = /^e(\d+)$/.exec(key) ?? /^(\d+)$/.exec(key);
		const ref = m ? `r${m[1]}` : `r${elements.length + 1}`;
		elements.push({
			ref,
			role: info?.role ?? "unknown",
			label: String(info?.name ?? info?.label ?? ""),
			text: String(info?.text ?? info?.name ?? ""),
			tag: info?.role ?? undefined,
			type: info?.type,
			...(info?.value !== undefined ? { value: String(info.value) } : {}),
			...(info?.checked !== undefined ? { checked: Boolean(info.checked) } : {}),
		});
	}
	const text = String(result.snapshot ?? "");
	return { url: result.url, title: result.title, text: text.slice(0, 6000), elements,
		truncated: text.length > 6000 || Object.keys(result.refs ?? {}).length > elements.length };
}

function toPage(tab: { id?: string; tabId?: string; url: string; title: string }) {
	return { pageId: tab.id ?? tab.tabId, url: tab.url, title: tab.title };
}

async function tabList(manager: SessionManager, sessionId: string) {
	// The management API also serves human viewers. AI must not see even titles during takeover.
	const check = () => {
		if (manager.getSessionView(sessionId).controller.mode === "human") {
			throw conflict("human_takeover", "会话处于人工接管中，AI 暂时不能读取或操作页面");
		}
	};
	check();
	const tabs = await manager.listTabs(sessionId);
	check();
	return tabs.map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, active: tab.active }));
}

export function createPluginBridge(manager: SessionManager) {
	return async (body: unknown): Promise<unknown> => {
		if (!body || typeof body !== "object" || Array.isArray(body)) throw invalidRequest("插件请求格式无效");
		const { tool, input, sessionId } = body as Record<string, unknown>;
		if (typeof tool !== "string" || !/^[a-z][a-z0-9.]{1,60}$/.test(tool)) throw invalidRequest("工具名无效");
		if (typeof sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)) throw invalidRequest("会话标识无效");
		if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidRequest("工具参数无效");
		const params = input as Input;
		const sid = manager.pluginSessionFor(`aldera:${sessionId}`);
		const pageId = optString(params.pageId, "pageId", 128);

		switch (tool) {
			case "browser.open": {
				only(params, ["url", "pageId"]);
				const url = reqString(params.url, "url");
				if (pageId) return toPage(await manager.navigate(sid, url, pageId));
				return toPage(await manager.openTab(sid, url));
			}
			case "browser.snapshot": {
				only(params, ["pageId"]);
				return toSnapshot(await manager.snapshot(sid, { tabId: pageId }));
			}
			case "browser.read": {
				only(params, ["pageId", "offset", "keyword"]);
				const offset = params.offset ?? 0;
				if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw invalidRequest("offset 无效");
				const words = params.keyword === undefined ? [] : Array.isArray(params.keyword) ? params.keyword : [params.keyword];
				if (words.length > 10) throw invalidRequest("关键词过多");
				const keywords = words.map(word => reqString(word, "keyword", 200));
				return manager.extract(sid, { tabId: pageId, offset, keywords });
			}
			case "browser.screenshot": {
				only(params, ["pageId"]);
				const shot = await manager.screenshot(sid, { tabId: pageId, format: "jpeg" });
				return { mimeType: shot.mimeType, data: shot.data };
			}
			case "browser.click": {
				only(params, ["ref", "pageId"]);
				return toSnapshot(await manager.click(sid, { tabId: pageId, ref: refToGateway(params.ref) }));
			}
			case "browser.fill": {
				only(params, ["ref", "text", "pageId"]);
				const text = typeof params.text === "string" ? params.text : "";
				if (text.length > 4096) throw invalidRequest("文本过长");
				return toSnapshot(await manager.fill(sid, { tabId: pageId, ref: refToGateway(params.ref), text }));
			}
			case "browser.press": {
				only(params, ["key", "pageId"]);
				const key = reqString(params.key, "key", 64);
				return toSnapshot(await manager.press(sid, { tabId: pageId, key }));
			}
			case "browser.scroll": {
				only(params, ["direction", "amount", "pageId"]);
				const direction = reqString(params.direction, "direction", 8);
				const amount = params.amount === undefined ? 600 : Number(params.amount);
				if (!Number.isInteger(amount) || amount < 1 || amount > 10000) throw invalidRequest("滚动距离无效");
				const res = await manager.scroll(sid, { tabId: pageId, direction, amount });
				return { scrolled: res.scrolled };
			}
			case "browser.wait": {
				only(params, ["text", "timeoutMs", "pageId"]);
				const text = optString(params.text, "text", 500);
				const timeoutMs = params.timeoutMs === undefined ? 10000 : Number(params.timeoutMs);
				if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw invalidRequest("等待时间需在 100–30000 毫秒");
				if (text === undefined) await manager.waitFor(sid, { tabId: pageId, load: "load", timeoutMs });
				else await manager.waitFor(sid, { tabId: pageId, text, timeoutMs });
				return { found: text ?? "complete" };
			}
			case "browser.tabs": {
				only(params, ["action", "pageId"]);
				const action = params.action;
				const state = async () => {
					const pages = await tabList(manager, sid);
					return { pages, activeId: pages.find((tab) => tab.active)?.id, controller: "ai" };
				};
				if (action === "list") return tabList(manager, sid);
				if (action === "activate") {
					if (!pageId) throw invalidRequest("缺少 pageId");
					await manager.activateTab(sid, pageId);
					return state();
				}
				if (action === "close") {
					if (!pageId) throw invalidRequest("缺少 pageId");
					await manager.closeTab(sid, pageId);
					return state();
				}
				throw invalidRequest("tabs action 仅支持 list / activate / close");
			}
			default:
				throw invalidRequest(`未知浏览器工具：${tool}`);
		}
	};
}
