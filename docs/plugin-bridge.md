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

## 浏览器页面与入口

- 清单包含 `composer` 入口 `browser`，页面 `ui/browser.html` 标记 `bridge: browser-session`；宿主用 `PluginSandbox` 的不透明来源 iframe 渲染，不向页面暴露网关或 Mobile 凭据。入口图标由宿主按 `browser` 插件映射为地球图标。
- 页面通过宿主 `MessageChannel` 接收 `state`（标签/活动页/控制者）、`frame`（实时 JPEG 帧）、`fields`（IME 字段几何）、`choose`（文件选择票据）等；发送受限的 `browser-command` 名单（接管/交还、输入、地址栏、标签、历史、文件上传、复制）。宿主负责 `browser-subscribe`/`browser-unsubscribe` 和 `pi-browser-fields`/`pi-browser-choose` 转发，剪贴板读取在宿主页面完成。
- 完整页面含标签栏、地址栏/新建、接管、前进后退刷新、帧手势/键盘、右键宿主菜单、文件选择提示与上传；下载仍由既有 `browser-transfer` 流回控制连接。当前后端仍走 Mobile 旧 BrowserHost 回退（下一子任务切换独立网关）。
- `npm run build:aldera` 生成包含清单与页面的 `aldera/browser.plugin.json`；`npm run test:aldera-bundle` 校验新旧一致。
