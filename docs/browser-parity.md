# 浏览器能力对照（主程序 BrowserHost vs Browser Gateway）

日期：2026-12-30。对照源码与真实运行测试，不把网关文档当实测结果。主程序实现位于 `server/browser/` 与 `frontend/src/components/browser/`；网关为独立仓库 `apps/browser-gateway`。第 06 步补齐后仍留的接管页差异列入第 07 步前必须完成的清单。

| 项目 | 主程序 BrowserHost | Browser Gateway 实测 | 结果 / 后续 |
| --- | --- | --- | --- |
| Edge | `findChrome` 优先 Edge；非无头 + 私有 Xvfb；允许人工打开 `edge://settings/profiles`；M365 登录域名注入 WebAuthn 降级脚本；Edge 账号无 opener 弹窗在配置页接管时绑定 | 网关补齐 Edge 回退发现、`engine` 标识、Edge+Xvfb 启动、Microsoft 登录降级脚本；`npm test` 的 Edge 用例实测 `Edg/159` 打开测试站并快照成功；人工内部页导航与 Edge 无 opener 弹窗绑定仍待接管页任务补齐 | 部分完成；接管页内部页入口待补 |
| 持久资料 | 主仓 `~/.pi-mobile/browser/profile`，共享 Cookie/登录，`pi-mobile-state.json` 保存标签 | 网关独立 `DATA_DIR/chromium-profile` + SQLite，优雅关闭落盘，重启/崩溃恢复标签与登录（集成测试覆盖），不读取主程序 profile | 独立资料与恢复达标；第 07 步只需按副本迁移并保留回退 |
| 标签归属 | 每会话页面 map，跨会话 `page()` 拒绝；`browser.tabs` 只列本会话 | SQLite 标签归属 + 每次操作强制核对/绑定，跨会话 404；单/多会话集成通过 | 一致 |
| 弹窗 | 监听 CDP `targetCreated` 的 opener 归属；Edge 配置页触发的无 opener 登录页额外绑定 | 补齐 opener 弹窗自动登记（`tab.popup`）、活动标签切换、避免清理最后空白页导致 Edge 退出；集成测试验证两会话不串标签 | 普通弹窗达标；Edge 登录无 opener 页待接管页任务 |
| 实时画面 | CDP 截图帧、手机竖屏适配、截断帧文本；前端带字段几何供 IME 聚焦 | agent-browser 原生流代理，鉴权、脱敏过滤 `tabs/console`、帧率/ack 节流、后加入者首帧、画质配置 | 网关更强；前端插件页迁移后需核对 390 视口与帧率 |
| 键鼠触摸 | 触摸滑动/长按菜单/双击放大、隐藏键盘代理、字段几何 IME、网页菜单 | 网关流支持鼠标/触摸/键盘/文字/wheel，管理页指针与中文输入发送；无 IME 字段几何/放大手势/隐藏键盘代理 | 后端能力等价，接管页手势/IME 待补 |
| 剪贴板 | 人工复制选中文字（密码排除）、粘贴剪贴板到页面；不写聊天/日志 | 管理页输入框可键入/粘贴文字再发送；没有读取页面选区到剪贴板的接口 | 缺口：待补人工 copy API/按钮 |
| 右键 | 页面右键阻止默认菜单并打开宿主菜单（全选/复制/粘贴/放大） | 管理页未阻止右键默认菜单，也没有宿主菜单 | 缺口：待补右键菜单 |
| 文件上传下载 | 接管态文件选择事件给控制连接、单次票据上传、下载只回控制连接；不写聊天/日志 | AI 上传/下载 API 完整（限定目录、大小、鉴权、跨会话 404，测试通过）；人工接管没有文件选择/下载捕获 | 缺口：待补人工文件选择与下载 |
| 人工接管 | 单控制者，AI 全拒绝；断线立即释放 | 控制者令牌互斥、等待在途 AI、AI 409、断线宽限期重连；但接管时无法通过 API 导航/新建/切换/关闭标签/历史/复制（AI 路由被 409 拦截） | 网关互斥/恢复更强；接管操作缺口待补 |
| 安全边界 | URL 校验（http/https/about；人工可 Edge 配置页）、独立 profile、文件票据、AI 拒绝逻辑 | Bearer、独立 profile、URL 校验、Guard Proxy 阻断 CDP/网关/元数据端口、日志/快照脱敏、CSP、跨会话归属 404，测试覆盖完整 | 网关更严；保持不读主 profile、不暴露调试端口 |
| 9 个 AI 工具 | `browser.open/snapshot/screenshot/click/fill/press/scroll/wait/tabs`（`rN` 引用，snapshot 元素数组） | 对应 HTTP：`open`/`snapshot`/`screenshot`/`click`/`fill`/`press`/`scroll`/`wait` + tabs CRUD；集成基础自动化全覆盖；引用为 `@eN`，snapshot 为可访达树 + refs | 动作等价；第 07 步接入包适配器需保留工具名/参数并把 ref 规范映射，专门测试转换 |

## 本轮已落地的后端差异

- Edge 发现回退 + `engine` 字段 + Xvfb 真实窗口 + Microsoft 登录退路脚本；修复 Edge 下清理最后空白页导致重启循环。
- 弹窗归属：ChromiumManager 开启 Target 发现并转发事件；SessionManager 登记 opener 弹窗、更新标签元数据/关闭清理与活动标签，不泄露给其他会话。
- 测试：网关新增 Edge 实测、弹窗隔离集成测试；全套网关测试通过（见主仓 `uploads/browser-audit/06-evidence.txt`）。

## 未完成（第 07 步前必须处理，已拆为后续子任务）

1. 网关人工接管操作 API/管理页：导航/地址栏/新建切换关闭标签/前进后退刷新/复制选区/右键宿主菜单/文件选择上传与人工下载捕获/IME 字段几何。
2. 接入包适配 9 个浏览器工具名称与参数、`rN`/`@eN` 引用映射与权限；之后才能真正迁出主程序实现。
