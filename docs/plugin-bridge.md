# Aldera 插件桥（浏览器接入包）

`aldera/plugin.json` 是浏览器插件的 Aldera 接入包清单（服务外部连接，健康检查 `/healthz`，9 个 `browser.*` 工具）。`npm run build:aldera` 生成只含 `plugin.json` 的文本包 `aldera/browser.plugin.json`，`npm run test:aldera-bundle` 可核对生成物未过期。

## 连接与鉴权

- 清单为 `mode: external`，由用户在 Aldera 插件中心连接已有网关，使用网关 Bearer Token（清单 `credentialRef: gateway-token` 只是本地引用；Token 不进包或日志）。
- Aldera 调用的入口是 `POST /invoke`（Bearer 鉴权，和其他 `/api/v1` 同一令牌），请求体 `{ "tool": "browser.open", "input": {...}, "sessionId": "<Aldera 会话标识>" }`；`sessionId` 只用于映射独立网关会话，跨会话不共享标签。映射存入网关 SQLite `plugin_sessions`，重启保留。
- `/invoke` 的表单与工具名保持原 `browser.*` 九个动作；`pageId` 直接对应网关标签 ID（`id`/`tabId`）。快照返回 `{url,title,text,elements}`；元素引用输出为 `rN`（网关内部 `@eN`），再传给 click/fill 时转换回去。截图返回 JPEG base64 JSON（`{mimeType,data}`），这是文本包模式的输出；Alderda 页面接入后可再适配图像内容块。
- 人工智能工具在网关接管态（human takeover）返回 409，插件侧按失败处理；人工接管使用网关自己的 `human/*` API/页面或后续接入包的专属传输。

## 工具映射

| Aldera 工具 | 参数 | 网关动作 | 说明 |
| --- | --- | --- | --- |
| `browser.open` | `url`, `pageId?` | 无 pageId：新标签打开；有 pageId：导航该标签 | 返回 `{pageId,url,title}` |
| `browser.snapshot` | `pageId?` | `snapshot` | `elements[].ref` 为 `rN` |
| `browser.screenshot` | `pageId?` | `screenshot` JPEG | 返回 `{mimeType,data}` |
| `browser.click` | `ref`, `pageId?` | `click` | 返回新鲜快照 |
| `browser.fill` | `ref`, `text`, `pageId?` | `fill` | 返回新鲜快照；密码值不回显 |
| `browser.press` | `key`, `pageId?` | `press` | 返回新鲜快照 |
| `browser.scroll` | `direction`, `amount?`, `pageId?` | `scroll` | 返回 `{scrolled}` |
| `browser.wait` | `text?`, `timeoutMs?`, `pageId?` | `wait` | 无 text 时等待 load 完成，返回 `{found}` |
| `browser.tabs` | `action: list/activate/close`, `pageId?` | tabs API | list 返回数组；activate/close 返回状态 |

## 尚未包含（后续 U135767）

- 输入区地球图标、全屏浏览器页面、专属实时流/接管/文件/剪贴板传输，以及把宿主 `BrowserHost` 直接依赖迁出。
- 清单当前只有工具（`entries: []`）；接入包页面和宿主桥完成后追加 `composer` 入口并重新构建包。
