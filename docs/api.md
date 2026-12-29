# Browser Gateway API 参考

所有 API 路径均以 `/api/v1` 开头（`/healthz` 与静态管理后台除外）。

## 鉴权

除 `/healthz` 与静态资源外，所有 HTTP 请求都必须携带：

```
Authorization: Bearer <GATEWAY_TOKEN>
```

WebSocket 使用查询参数（或 `Authorization` 头）：

```
ws://127.0.0.1:4786/api/v1/sessions/<sessionId>/stream?token=<GATEWAY_TOKEN>
```

Token 来源：环境变量 `GATEWAY_TOKEN` 优先；未设置时首次启动自动生成到 `<DATA_DIR>/token`（`0600`）。Token 不会出现在日志、配置接口或错误信息中。

## 约定

- 请求与响应均为 JSON（文件上传与下载内容除外）。
- 错误统一格式：

```json
{ "error": { "code": "human_takeover", "message": "会话处于人工接管中，AI 暂时不能读取或操作页面" } }
```

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `invalid_request` | 参数缺失或格式无效 |
| 401 | `unauthorized` | 缺少或无效 Token |
| 403 | `forbidden_url` | 网址协议/凭据/受保护端口被拒绝 |
| 403 | `not_controller` | 不是当前人工控制者 |
| 404 | `not_found` | 会话/标签页/文件不存在或不属于该会话 |
| 404 | `no_tabs` | 会话尚无标签页 |
| 409 | `human_takeover` | 人工接管中，AI 读取/操作被拒绝 |
| 409 | `already_taken` | 已有其他人工控制者 |
| 409 | `not_taken` | 当前没有人工接管 |
| 409 | `tab_locked` | 目标标签页被锁定 |
| 410 | `tab_gone` | 标签页已失效（已自动恢复仍失败时） |
| 413 | `payload_too_large` | 请求体超过限制 |
| 502 | `browser_error` | 上游浏览器命令失败 |
| 504 | `timeout` | 上游命令或等待超时 |
| 500 | `internal_error` | 服务器内部错误 |

**脱敏约定**：所有返回的 URL 会移除用户信息、移除片段，并把 `token/secret/password/key/code/auth/session/jwt/...` 等查询参数值替换为 `***`；快照与正文提取会脱敏 Cookie/Bearer/JWT 等凭据；密码输入框值由 agent-browser 以 `•` 掩码。操作日志只记录动作、脱敏 URL、耗时与错误码，不记录输入文本、密码、Cookie 或 Token。

## 健康检查

`GET /healthz`（无需鉴权）

```json
{ "ok": true, "browser": { "running": true, "version": "Chrome/151.0.7922.34" }, "uptimeSeconds": 42 }
```

浏览器不可用时返回 `503` 与 `ok: false`（Chromium 会在后台自动重试启动）。

## 概览 / 配置 / 资源 / 日志 / 浏览器

### `GET /api/v1/overview`

返回 `browser`（运行状态、版本、PID、运行时长、重启次数）、`counts`（会话数、标签数、人工接管数）、`resources`、`settings`、`streams`（各会话观看者数）、`config`（监听地址、数据目录、Chromium 路径、令牌来源；不含 Token）。

### `GET /api/v1/config`

```json
{
  "settings": {
    "viewport": { "width": 390, "height": 780, "dpr": 2, "mobile": true },
    "userAgent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) ...",
    "streamQuality": 70,
    "streamMaxFps": 15,
    "defaultMaxFps": 10,
    "logRetentionDays": 14,
    "maxUploadBytes": 20971520,
    "maxDownloadBytes": 52428800,
    "takeoverGraceSeconds": 15,
    "commandTimeoutMs": 30000,
    "snapshotMaxChars": 20000,
    "extractMaxChars": 20000
  },
  "runtime": { "host": "127.0.0.1", "port": 4786, "dataDir": "...", "chromeBin": "...", "headless": true, "tokenSource": "env" }
}
```

### `PATCH /api/v1/config`

请求体为上述 `settings` 的任意子集（范围会被校验并夹紧）。修改 `viewport` 或 `userAgent` 会立即应用到所有已打开标签页；`takeoverGraceSeconds` 立即生效。

### `GET /api/v1/resources`

返回浏览器与网关进程 RSS、系统可用内存、负载、CPU 核数及流观看者统计。

### `POST /api/v1/browser/restart`

优雅重启共享 Chromium（`Browser.close` 落盘后重启并自动恢复所有会话标签）。返回 `{ "browser": {...} }`。

### `GET /api/v1/logs?limit=100&beforeId=<id>&sessionId=<id>&ok=true|false`

按时间倒序返回操作日志。`limit` 1–500，默认 100。日志保留由 `logRetentionDays` 控制。

## 会话

### `POST /api/v1/sessions`

请求体 `{ "label": "可选标签" }`，返回：

```json
{ "session": { "id": "s_ab12cd34ef", "label": "agent-a", "createdAt": 1760000000000, "updatedAt": 1760000000000,
  "controller": { "mode": "ai", "connected": false }, "tabCount": 0, "activeTab": null, "quality": 70, "maxFps": 10 } }
```

### `GET /api/v1/sessions`

返回全部会话视图列表。

### `GET /api/v1/sessions/:id`

返回会话详情，并附带 `tabs` 与 `downloads` 列表。

### `PATCH /api/v1/sessions/:id`

```json
{ "label": "新标签", "quality": 70, "maxFps": 10 }
```

- `quality`：20–95（`null` 表示跟随默认）。修改后会重启该会话的 agent-browser daemon 以应用新画质，实时画面会自动重连。
- `maxFps`：1–30（会话默认帧率，`null` 跟随默认）。

### `DELETE /api/v1/sessions/:id`

关闭该会话的全部标签页与会话 daemon，删除数据库记录、上传与下载文件。

## 标签页

### `GET /api/v1/sessions/:id/tabs`

返回该会话拥有的标签页（只返回本会话的；其他会话的标签永不暴露，URL 已脱敏）。由本会话标签打开的弹窗/`target=_blank` 页面会在数秒内自动登记到本会话并成为活动标签：

```json
{ "tabs": [ { "id": "t_1a2b3c4d5e", "url": "https://example.com/", "title": "Example", "active": true, "createdAt": 1760000000000, "updatedAt": 1760000000000 } ] }
```

### `POST /api/v1/sessions/:id/tabs`

```json
{ "url": "https://example.com/" }
```

新建标签页并使其成为活动标签，返回 `{ "tab": { ..., "tabs": [...] } }`。

### `POST /api/v1/sessions/:id/tabs/:tabId/activate`

切换活动标签，返回 `{ "activeTab": {...}, "tabs": [...] }`。

### `DELETE /api/v1/sessions/:id/tabs/:tabId`

关闭标签页（自动选择相邻标签作为活动标签），返回 `{ "tabs": [...], "activeTab": {...} }`。

> 所有标签操作都只接受属于该会话的 `tabId`，其他会话的 `tabId` 返回 404。

## AI 自动化操作

所有 AI 操作都会：
1. 校验会话存在且不处于人工接管状态（否则 `409 human_takeover`）；
2. 将 agent-browser daemon 绑定到本会话拥有的目标标签页（发现漂移时自动纠正；失效标签页自动按原 URL 重建）；
3. `tabId` 可选：未指定时作用于会话当前活动标签；指定时必须属于本会话（否则 404），并会自动切换活动标签。

### `POST /api/v1/sessions/:id/open`（别名 `/navigate`）

```json
{ "url": "https://example.com/", "tabId": "可选标签" }
```

- 只允许 `http://`、`https://`、`about:blank`；缺省协议自动补 `https://`。
- 拒绝：`file:`、`javascript:`、`data:`、`chrome:`、`devtools:` 等协议；URL 内嵌用户名密码；网关端口与 Chromium 调试端口；云元数据地址。
- 会话尚无标签页时自动新建；否则导航到指定标签或活动标签。
- 返回：`{ "page": { "tabId", "url", "title", "tabs": [...] } }`。

### `POST /api/v1/sessions/:id/snapshot`

请求 `{ "tabId": "可选" }`，返回当前页面的可交互元素快照（只保留交互元素与链接）：

```json
{
  "tabId": "t_1a2b3c4d5e",
  "url": "https://example.com/login",
  "title": "登录",
  "snapshot": "- heading \"登录\" [level=1, ref=e1]\n- textbox \"用户名\" [ref=e2]\n- textbox \"密码\" [ref=e3]: ••••\n- button \"登录\" [ref=e4]",
  "refs": { "e1": { "role": "heading", "name": "登录" }, "e2": { "role": "textbox", "name": "用户名" } }
}
```

- 快照是 agent-browser 的可访问性树文本，元素引用写作 `@e2`。
- 导航或文档替换后旧引用失效，需要重新 snapshot。
- 超过 `snapshotMaxChars` 会截断；密码值由上游掩码，输出前再做凭据脱敏。

### `POST /api/v1/sessions/:id/click`

```json
{ "ref": "@e4", "tabId": "可选" }
```

`ref` 可为快照引用（`@eN`）或 CSS 选择器。点击后返回新鲜快照：`{ "clicked": "@e4", ...snapshot }`。

### `POST /api/v1/sessions/:id/fill`

```json
{ "ref": "@e2", "text": "alice", "tabId": "可选" }
```

清空并填入文本（`text` 最长 4096），返回 `{ "filled": "@e2", ...snapshot }`。输入文本不会进入日志。

### `POST /api/v1/sessions/:id/type`

```json
{ "text": "追加文本", "ref": "@e2", "tabId": "可选" }
```

- 提供 `ref` 时在元素上输入；否则在页面当前焦点处插入文本（`keyboard inserttext`）。
- 返回 `{ "typed": <字符数>, ...snapshot }`。

### `POST /api/v1/sessions/:id/press`

```json
{ "key": "Enter", "tabId": "可选" }
```

支持常见按键（`Enter`/`Tab`/`Escape`/`Backspace`/`Delete`/`Home`/`End`/`PageUp`/`PageDown`/方向键/`Space`/`F1`–`F12`）及 `Control+`/`Shift+`/`Alt+`/`Meta+` 组合键。返回 `{ "pressed": "Enter", ...snapshot }`。

### `POST /api/v1/sessions/:id/scroll`

```json
{ "direction": "down", "amount": 600, "tabId": "可选" }
```

`direction` 为 `up`/`down`；`amount` 1–10000（默认 600）。返回 `{ "scrolled", "amount", "url", "title" }`。

### `POST /api/v1/sessions/:id/screenshot`

```json
{ "format": "png", "fullPage": false, "tabId": "可选" }
```

返回 `{ "tabId", "url", "title", "mimeType", "data": "<base64>", "bytes" }`。`format` 支持 `png`（默认）与 `jpeg`；DPR 为 2 时 PNG 尺寸为视口 CSS 像素×2（如 390×780 → 780×1560）。

### `POST /api/v1/sessions/:id/wait`

```json
{ "text": "登录成功", "timeoutMs": 10000, "tabId": "可选" }
```

`text`、`selector`、`load`（`load`/`domcontentloaded`/`networkidle`）、`urlPattern` 四选一；`timeoutMs` 100–30000（默认 10000）。成功返回 `{ "waited": true, "condition", "elapsedMs" }`，超时返回 `504 timeout`。

### `POST /api/v1/sessions/:id/back` / `forward` / `reload`

请求体可带 `{ "tabId": "可选" }`。返回 `{ "page": { "tabId", "url", "title", "tabs": [...] } }`。

### `POST /api/v1/sessions/:id/extract`

请求 `{ "tabId": "可选" }`，返回渲染后正文：

```json
{ "tabId": "...", "url": "https://...", "title": "...", "contentType": "text/html", "content": "# 标题\n\n正文…", "truncated": false }
```

正文会按 `extractMaxChars` 截断并做凭据脱敏（Cookie/Token/密码等不出现在正文中）。

## 文件上传与下载

上传只允许使用网关管理的上传区，AI 不能指定服务器任意路径：

1. `POST /api/v1/sessions/:id/files?filename=note.txt`，请求体为原始二进制字节，`Content-Type` 任意（大小上限 `maxUploadBytes`）。返回 `{ "fileId": "u_xxx", "filename": "note.txt", "size": 12 }`。
2. `POST /api/v1/sessions/:id/upload`：

```json
{ "ref": "@e2", "fileIds": ["u_xxx"], "tabId": "可选" }
```

`ref` 指向 `<input type="file">`，`fileIds` 1–10 个且必须属于当前会话；返回 `{ "uploaded": 1, "selector": "@e2", "files": ["note.txt"] }`。

下载通过点击触发下载的元素：

- `POST /api/v1/sessions/:id/download` `{ "ref": "@e5", "tabId": "可选" }` → 返回：

```json
{ "download": { "downloadId": "d_xxx", "filename": "report.txt", "size": 26, "url": "https://...", "contentType": "text/plain; charset=utf-8", "createdAt": 1760000000000, "contentPath": "/api/v1/sessions/<id>/downloads/d_xxx/content" } }
```

若点击导致页面跳转而非下载，会在数秒内返回 `504 timeout`；超过 `maxDownloadBytes` 返回 `400 invalid_request`。

- `GET /api/v1/sessions/:id/downloads` 列出下载记录。
- `GET /api/v1/sessions/:id/downloads/:downloadId/content`（Bearer 鉴权）下载文件内容。
- `DELETE /api/v1/sessions/:id/downloads/:downloadId` 删除记录与文件。

## 人工接管

状态：`mode: "ai" | "human"`；`human` 时仅有 1 个控制者令牌有效。

### `POST /api/v1/sessions/:id/takeover`

请求体 `{}` 或 `{ "token": "<之前的 controllerToken>" }`（用于重连/恢复）。

```json
{ "controllerToken": "<随机令牌>", "acquiredAt": 1760000000000, "resumed": false,
  "controller": { "mode": "human", "connected": false, "acquiredAt": 1760000000000 } }
```

- 已有其他控制者时返回 `409 already_taken`。
- 请求会排在本会话进行中的 AI 操作之后，保证接管生效时不会再有 AI 操作运行。
- 接管生效后，除会话/标签列表（只读元数据）外，所有 AI 操作（`open/navigate/snapshot/click/fill/type/press/scroll/screenshot/wait/back/forward/reload/extract/upload/download/tabs 新建/切换/关闭`）都返回 `409 human_takeover`。

### `POST /api/v1/sessions/:id/release`

```json
{ "controllerToken": "<controllerToken>" }
```

交还 AI；令牌不匹配返回 `403 not_controller`。返回 `{ "controller": { "mode": "ai", "connected": false } }`。

### `POST /api/v1/sessions/:id/takeover/force`

管理操作：强制交还 AI（无需令牌）。

## 实时画面 WebSocket

端点：

```
ws://<host>:<port>/api/v1/sessions/<sessionId>/stream?token=<GATEWAY_TOKEN>
```

网关代理 agent-browser 原生流，但**只转发** `ready`、`status`、`url`、`frame`、`controller`、`config`、`error` 消息；上游 `tabs`（包含其他会话信息）与 `console`（可能含敏感信息）会被丢弃。

### 服务器 → 客户端

| type | 说明 |
| --- | --- |
| `ready` | 连接就绪：`{ sessionId, controller, config: { maxFps, quality } }` |
| `status` | 画面状态：`{ connected, viewportWidth, viewportHeight, deviceScaleFactor, mobile, screencasting, engine, error? }`（`error: "no_tabs"` 表示会话尚无标签页） |
| `frame` | JPEG 帧：`{ seq, data: "<base64>", metadata: { deviceWidth, deviceHeight, pageScaleFactor, offsetTop, scrollOffsetX, scrollOffsetY, timestamp } }` |
| `url` | 活动标签 URL 变化（已脱敏） |
| `controller` | `{ state: { mode, connected, acquiredAt } }` 或对绑定请求的响应 `{ ok: true, state }` / `{ ok: false, error }` |
| `config` | 对配置的确认：`{ maxFps, pacing }` |
| `error` | `{ code, message }`，如 `not_controller`、`invalid_input`、`stream_unavailable` |

后加入的观察者会立刻收到最近一次的 `status`/`url` 与最新一帧画面。

### 客户端 → 服务器

**画面配置**

```json
{ "type": "config", "maxFps": 10 }
{ "type": "config", "pacing": "ack" }
```

- `maxFps`：0（不限）或 1–120，按客户端独立节流。
- `pacing: "ack"` 时服务器同时只保留一帧在途，客户端渲染后需回 `{ "type": "ack", "seq": <frame.seq> }`；默认 `push`。
- 画面画质为会话级配置（见 `PATCH /api/v1/sessions/:id` 的 `quality`），修改后该会话画面会自动重连。

**绑定控制者通道**

```json
{ "type": "controller", "token": "<controllerToken>" }
```

只有 `mode=human` 且令牌匹配时绑定成功（返回 `{ "type":"controller", "ok":true, "state":... }`）。同一时刻仅最后一个绑定的连接可以发送输入；其他观察者的输入会被拒绝并返回 `{ "type":"error", "code":"not_controller" }`。

**输入事件**（必须由已绑定的控制者连接发送）

```json
{ "type": "input_mouse", "eventType": "mousePressed|mouseReleased|mouseMoved|mouseWheel", "x": 100, "y": 200, "button": "left|right|middle|none", "clickCount": 1, "deltaX": 0, "deltaY": 120 }
{ "type": "input_touch", "eventType": "touchStart|touchMove|touchEnd|touchCancel", "touchPoints": [{ "x": 100, "y": 200, "id": 1 }] }
{ "type": "input_keyboard", "eventType": "keyDown|keyUp|char", "key": "a", "text": "a" }
```

坐标使用页面 CSS 像素：把帧上点击位置按 `metadata.deviceWidth/deviceHeight` 换算，例如 390×780 视口中点击画面中心为 `(195, 390)`。滚轮/滑动通过 `mouseWheel` 或 `input_touch` 序列实现。

**断线行为**：控制者 WebSocket 关闭后进入宽限期（`takeoverGraceSeconds`，默认 15 秒；0 表示立即交还），期间保持 `mode=human` 并允许用同一 `controllerToken` 重新接管与绑定；超时后自动交还 AI 并广播 `controller` 状态。观察者 WS 断开不影响接管状态，但控制者通道断开即进入宽限计时。

## 人工接管操作 API（controllerToken）

接管期间 AI 路由返回 `409 human_takeover`，以下操作只接受当前 `controllerToken`（缺失/失效/非当前控制者返回 `403 not_controller`），并走同一会话串行队列与会话归属校验：

- `POST /api/v1/sessions/:id/human/navigate` `{ controllerToken, url, tabId? }`：人工导航（允许 `about:blank`；仅人工允许本机 Edge 配置页 `edge://settings/profiles`，供账号登录/配置页使用）。无标签时会新建标签。
- `POST /api/v1/sessions/:id/human/tabs` `{ controllerToken, url? }`；`POST .../human/tabs/:tabId/activate` / `.../close`：人工新建、切换、关闭标签。
- `POST /api/v1/sessions/:id/human/history` `{ controllerToken, action: "back"|"forward"|"reload", tabId? }`。
- `POST /api/v1/sessions/:id/human/copy` `{ controllerToken, tabId? }` → `{ text }`：返回当前活动输入框选区或页面选区（密码框返回空，最多 64 KiB，不写日志）。
- `POST /api/v1/sessions/:id/human/upload` `{ controllerToken, backendNodeId, fileIds }`：先通过 `POST /files?filename=` 上传到本会话临时上传区，再完成页面文件选择器回填；文件仅留在会话上传区/页面，不进日志。
- `POST /api/v1/sessions/:id/human/download` `{ controllerToken, ref, tabId? }`：按快照引用触发下载并落库；人工直接点击页面下载也会进入本会话 `downloads` 记录（`human.download`）。
- 页面打开文件选择器时，网关通过实时流广播 `{ "type": "file_chooser", "tabId", "backendNodeId" }` 给该会话的客户端；管理后台接管态显示选择文件提示并调用人工上传接口。
- 人工下载的文件与 AI 下载使用同一 `downloads` 记录与鉴权下载端点；默认拒绝跨会话访问，不记录文件内容或剪贴板文本到日志。

## 静态资源

`GET /` 返回管理后台页面；`assets/js/css` 位于 `/styles.css`、`/theme.js`、`/build/*.js`。静态页面带 CSP，仅允许同源脚本与样式。
