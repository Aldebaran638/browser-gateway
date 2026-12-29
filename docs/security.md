# 安全说明

## 1. 信任模型与网络暴露面

网关假定运行在受信任主机上，面向本机或受控内网的 AI Agent / 管理员提供服务：

| 组件 | 监听 | 暴露策略 |
| --- | --- | --- |
| 网关 HTTP / 管理后台 / WS | 默认 `127.0.0.1:4786` | 唯一对外入口；所有 `/api/v1/*` 与 WS 都需要 Bearer Token |
| 共享 Chromium CDP | 随机本地端口，仅 `127.0.0.1` | **不对外暴露**；端口在 `data/chromium-profile/DevToolsActivePort` 中，不出现在 API/管理后台响应里 |
| Chromium 代理防护层 | 随机本地端口，仅 `127.0.0.1` | 仅由网关内部使用；Chromium 所有 HTTP/HTTPS（含回环）都经由它 |
| agent-browser 流服务 | 每会话随机本地端口，仅 `127.0.0.1` | 仅由网关内部 WS 桥接访问；客户端只连接 `/api/v1/sessions/:id/stream` |
| agent-browser daemon socket | `data/ab-sockets/`（0700 目录） | 仅本机文件系统访问 |

部署到远程访问时，请在前面加带 TLS 与认证的反向代理，或通过 SSH 隧道 / VPN 访问；不要把 `4786` 直接暴露到公网。若需更换监听地址，请确保有防火墙与 TLS 保护。

## 2. 鉴权与令牌

- `GATEWAY_TOKEN` 环境变量优先；否则首次启动生成 32 字节随机令牌写入 `<DATA_DIR>/token`（模式 0600）。比较使用 SHA-256 摘要 + 常量时间比较。
- Token 不会写入日志、错误消息、管理后台配置接口、AI 快照或页面响应。
- 管理后台登录后把 Token 保存在浏览器 `localStorage`；请仅在受信任设备使用，公共设备用后清除站点数据。
- WebSocket 通过 `?token=` 或 `Authorization` 头鉴权；升级握手失败返回 401/404。

## 3. 会话与标签页隔离

前期对 agent-browser `--pin-tab` 的实测结论：

- 同一会话可以在自己的多个标签页之间切换（`tab <targetId>`）。
- 另一个会话无法切换到某会话**当前绑定的活动标签**（`tab_locked`），但**可以切换到该会话的非活动标签**——因此 `--pin-tab` 不是完整的隔离边界。
- `tab list` 会返回共享 Chromium 中所有会话的标签标题与 URL。

网关据此实施多层强制隔离：

1. **归属记录**：SQLite `tabs` 表记录每个标签页的 CDP `targetId` 与所属会话；这是唯一事实来源。
2. **API 不暴露外部信息**：所有标签列表、快照、URL 只来自本会话拥有的标签；其他会话的目标 ID、标题、URL 永不出现在响应中；agent-browser 的 `tab list` 结果在网关内被过滤后才落库与返回。
3. **操作前校验与强制绑定**：每次 AI 操作在会话串行队列内执行：核对 agent-browser 当前活动标签是否属于本会话且等于目标标签；不一致时先调用 `tab <ownedTargetId>` 绑定；若当前活动标签不属于本会话（漂移/外部干扰），fail-closed 不执行操作并切回自有标签。
4. **跨会话引用一律 404**：`tabId` 不属于当前会话时，切换/关闭/定向导航/快照/上传均返回 404；上传的 `fileId` 也限定所属会话。
5. **孤儿与恢复**：`--pin-tab` 在未绑定 daemon 上首次附着会自动新建标签，网关会识别该活动但未登记的标签，复用为缺失标签或立即关闭；浏览器启动/重启时通过网关 CDP 关闭所有未登记的孤儿页面。
6. **上游消息过滤**：实时画面桥接丢弃上游 `tabs`（跨会话泄露）与 `console`（可能含敏感输出）消息，只转发帧、状态、脱敏 URL 与控制状态。

## 4. 导航与网络防护

- 只允许 `http://`、`https://`、`about:blank`；拒绝 `file:`、`chrome:`、`devtools:`、`javascript:`、`data:`、`blob:` 等协议。
- 拒绝 URL 内嵌用户名/密码；拒绝直接导航到网关端口、Chromium 调试端口、云元数据地址（`169.254.169.254`、`metadata.google.internal` 等）。
- **防护代理（Guard Proxy）**：Chromium 以 `--proxy-server=http://127.0.0.1:<guardPort>` + `--proxy-bypass-list="<-loopback>"` 启动，连回环地址的请求也必须经过网关防护代理。代理会拦截：
  - Chromium CDP 端口与网关自身端口（任意主机名/回环别名）；
  - 云元数据主机与地址；
  - 其余请求正常转发；如果环境设置了 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，按规则链到上游代理。
  因此即使用页面脚本 `fetch('http://127.0.0.1:<cdpPort>/json/version')` 猜测端口，也会被 403 拦截（集成测试覆盖）。
- 不向 AI 暴露：原始 CLI、任意 JavaScript 执行、CDP 地址、其他会话信息。网关 API 只提供白名单自动化动作。
- 注意：按设计 AI 仍可访问公网/内网任意 http(s) 站点（这是浏览能力本身）；如需限制目标站点，请在容器网络/出口防火墙上做域名白名单，或不要将网关放在高敏感内网。

## 5. 人工接管互斥

- 每会话一个控制者令牌；`takeover` 在会话串行队列中执行，等待进行中的 AI 操作结束后才生效，避免接管瞬间与 AI 竞态。
- 接管生效期间，所有 AI 读取与操作（快照/截图/正文提取/点击/输入/导航/新建标签页/上传/下载等）返回 `409 human_takeover`；标签列表等只读元数据仍可查看。
- 同一时刻只有最后一个绑定控制者令牌的 WebSocket 可以发送输入；观察者或其他连接输入被拒绝（`not_controller`）。
- 控制者断线进入宽限期（默认 15 秒，可配置为 0 立即交还），期间可用同一令牌重连恢复；超时自动交还并广播状态。`POST /takeover/force` 供管理员强制交还。

## 6. 敏感数据与脱敏

- **日志**：仅记录时间、会话 ID、动作名、脱敏 URL、成功/失败、错误码与脱敏错误消息、耗时、小段非敏感细节（如 ref/按键名/文件数）。绝不记录输入文本、密码、Cookie、请求头或 Token；错误消息经过 URL 清洗与凭据正则脱敏并截断。
- **快照与正文提取**：密码框值由 agent-browser 以 `•` 掩码；输出前统一脱敏 `Bearer/Basic` 凭据、JWT、`password=/token=/cookie:/authorization:` 等形态，并清洗 URL 中敏感查询参数；正文按配置长度截断。
- **响应 URL**：统一去除 userinfo、fragment，并把 `token/secret/password/key/code/auth/session/jwt/signature` 等查询参数值替换为 `***`。
- **实时画面 URL 消息** 同样经过 URL 脱敏。
- 注意：脱敏针对已知凭据形态；如果网页正文自身展示了一个随机密钥且不含上述模式，仍可能出现在快照/正文中——这是浏览页面的本质，请勿在不可信页面输入生产密钥。

## 7. 文件系统边界

- 上传：AI 只能通过 `POST /files?filename=` 先上传到 `data/uploads/<session>/`，文件名清洗（basename、去除控制字符与路径分隔符、限长）；之后 `upload` 仅接受属于当前会话的 `fileId`。AI 无法让浏览器上传服务器上的任意文件（如 `data/token`）。
- 下载：通过点击触发；网关仅对目标标签设置下载目录（`Page.setDownloadBehavior`），等待文件落盘并移动到 `data/downloads/<session>/`，文件名清洗、大小受 `maxDownloadBytes` 限制；读取内容需要网关 Token。
- 静态资源服务：只从 `web/` 目录读取，拒绝 `..` 与编码穿越；管理后台页面带 CSP（禁止内联脚本、限制连接为同源 WS）。
- 数据目录（SQLite/profile/Token/上传下载）位于代码仓库之外或 `.gitignore` 忽略；容器中为独立卷。

## 8. 浏览器进程与数据隔离

- 网关只启动和管理自己 profile 目录（`DATA_DIR/chromium-profile`）的 Chromium/Edge，**不会连接或修改现有生产浏览器**（既不读取 `~/.pi-mobile/browser/profile`，也不 attach 其他调试端口）。
- 选择 Edge 且存在 `xvfb-run` 时使用私有 Xvfb 真实窗口（`HEADLESS` 显示为 false）；Microsoft 登录域名会注入 WebAuthn 降级脚本，避免无平台认证器的 Linux Edge 卡在通行密钥提示。
- 页面弹窗仅当其 opener 属于某个会话的已登记标签时才登记到同一会话；无 opener 的孤儿页面仍按孤儿清理，跨会话不可见。
- Chromium 以 `--headless=new`、`--remote-debugging-address=127.0.0.1`、`--remote-debugging-port=0`（随机端口）、`--password-store=basic` 启动；容器/受控环境使用 `--no-sandbox`（如宿主机支持用户命名空间可自行评估）。
- 所有会话共享同一 profile 的 Cookie/LocalStorage（需求要求的登录共享）；会话隔离作用于标签页与操作集合，而不是 Cookie 隔离。
- 清理与退出：优雅关闭会关闭会话 daemon 并 `Browser.close` 落盘；崩溃自动重启；服务重启恢复会话标签与视口。

## 9. 已知限制与建议

- Chrome 批量落盘特性意味着浏览器被强杀（SIGKILL）可能丢失最后几秒的 LocalStorage/Cookie 写入；对登录状态有强一致要求时，使用优雅重启（`POST /browser/restart`）或等待几秒落盘。
- 弹出窗口/`target=_blank` 产生的新标签页不会被自动纳入会话（避免归属歧义），它们对 AI 不可见，并会在浏览器下次启动/重启时作为孤儿清理。需要操作新页面时请使用网关的新建标签页接口导航到目标 URL。
- 多会话并发时每个会话的活动标签保持 live，会带来一定 CPU 占用；会话数量大时可适当合并或删除空闲会话。
- 防护代理按端口与元数据地址拦截；如需更严格的网络出口控制，请在容器/主机网络层实施。
