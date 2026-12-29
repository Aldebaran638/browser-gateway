# Browser Gateway

面向 AI Agent 的独立浏览器网关。基于官方 [agent-browser](https://github.com/vercel-labs/agent-browser)（`0.45.1`，不 Fork、不改源码）驱动一个共享 Chromium 实例（CDP 连接），为每个会话提供严格隔离的标签页集合、统一的 AI 自动化 HTTP API、原生 WebSocket 实时画面与人工接管能力，并附带独立中文管理后台。

- 不依赖 Pi Mobile，不调用任何大模型。
- 单进程 Node.js 服务（TypeScript + ESM），运行时依赖仅 `agent-browser@0.45.1` 与 `ws`，SQLite 使用 Node 22 内置 `node:sqlite`。
- 默认仅监听 `127.0.0.1:4786`，Bearer Token 鉴权；Chromium 调试端口默认随机本地端口且被防护代理屏蔽，不对外暴露。
- 支持 Docker Compose 单容器独立部署（内置 Chromium），也支持宿主机直接开发调试。

## 核心能力

| 领域 | 说明 |
| --- | --- |
| 浏览器架构 | 一个共享 Chromium（独立持久化 profile，共享 Cookie/登录状态）；每个会话独立标签页集合与活动标签；一个会话可同时打开多个标签页；会话之间不可读取、枚举或操作彼此标签页 |
| 默认设备 | Android 手机 390×780、DPR 2、移动端 UA 与触摸模拟；可在后台配置桌面/手机视口与 UA |
| AI 自动化 | 打开/关闭/切换标签页、页面结构快照与元素引用、点击/输入/按键/滚动、截图、等待（文本/选择器/加载/URL）、前进/后退/刷新、文件上传下载、正文提取 |
| 实时画面 | 复用 agent-browser 原生 WebSocket Streaming，经网关鉴权代理；上游 `tabs`/`console` 消息被过滤；支持每客户端帧率控制、会话级画质（低/中/高）、鼠标/触摸/滑动/键盘/文字输入 |
| 人工接管 | 观察 / 接管 / 交还状态机；单控制者令牌互斥；接管期间 AI 的快照、截图、提取与一切操作返回 `409 human_takeover`；断线保留宽限期后自动交还 |
| 管理后台 | 中文、移动优先、零构建原生 TS/ESM：运行概览、浏览器实例、会话/标签页、实时预览与人工接管、资源占用、操作日志、网关配置 |
| 安全与持久化 | Bearer Token；CDP/网关/元数据地址防护代理；密码、Cookie、Token 不进日志与 AI 快照；独立浏览器 profile；SQLite 持久化；浏览器异常/服务重启自动恢复 |
| 运维 | 健康检查 `/healthz`、浏览器崩溃自动重启、Docker 数据卷、日志保留策略 |

## 快速开始（宿主机）

环境要求：Node.js ≥ 22.13、Linux 上可用的 Chromium/Chrome 或 Microsoft Edge（`CHROME_BIN` 指定；自动探测 Playwright Chromium 与系统 Chromium，找不到时回退到 Edge；Edge 有 Xvfb 时用私有 Xvfb 真实窗口并注入 Microsoft 登录 WebAuthn 退路）。

```bash
npm install
npm run build                     # 编译服务端 dist/ 与管理后台 web/build/
GATEWAY_TOKEN=change-me npm start # 默认监听 127.0.0.1:4786
```

打开 <http://127.0.0.1:4786>，输入 Token 进入管理后台。

未设置 `GATEWAY_TOKEN` 时，首次启动会自动生成 Token 并写入 `data/token`（权限 `0600`），启动日志只会提示文件位置，不会打印 Token 本身。

开发调试（服务端与前端直接运行 TypeScript，无需先构建 dist）：

```bash
npm run dev
```

## Docker Compose 部署

```bash
cp .env.example .env 2>/dev/null || true
# 建议在 .env 中写入 GATEWAY_TOKEN=你的随机令牌（不写则自动生成到 data/token）
docker compose up -d --build
curl -fsS http://127.0.0.1:4786/healthz
```

- 容器内运行网关 + Chromium；只把 `127.0.0.1:4786` 发布到宿主机回环地址，CDP 端口与流端口都不暴露。
- 数据卷 `./data:/data` 持久化 SQLite、浏览器 profile、上传/下载文件与 agent-browser 会话状态。
- 健康检查会验证浏览器实例是否运行。
- 详细说明见 [docs/deploy.md](docs/deploy.md)。

## 文档

- [API 参考（HTTP + WebSocket 协议）](docs/api.md)
- [部署与运维指南](docs/deploy.md)
- [安全说明](docs/security.md)
- [接入示例（curl / Node.js / Python / 前端流播放 / AI 工具定义）](docs/examples.md)

## 目录结构

```
src/                   网关服务端（TypeScript）
  index.ts             入口：HTTP/WS 服务、启动与优雅关闭
  config.ts            环境变量与持久化配置
  db.ts                SQLite（node:sqlite）
  http.ts              REST API、静态资源、鉴权
  sanitize.ts          URL/日志/快照脱敏
  browser/chromium.ts  共享 Chromium 生命周期与网关侧 CDP 工具
  browser/cdp.ts       轻量 CDP 客户端
  browser/guard-proxy.ts 本地防护代理（阻止访问 CDP/网关/元数据）
  browser/ab.ts        agent-browser CLI 适配层
  browser/manager.ts   会话/标签页归属、恢复、AI 操作、接管协调
  browser/controller.ts 人工接管状态机
  browser/streams.ts   实时画面代理与过滤
  browser/resources.ts /proc 资源采样
web/                   管理后台（零构建原生 TS/ESM + CSS）
test/                  单元测试 + 真实 Chromium 集成测试 + 管理后台烟雾测试
docs/                  API、部署、安全与示例文档
Dockerfile / docker-compose.yml
```

## 测试

```bash
npm test
```

测试会启动真实的独立 Chromium 与本地模拟网站（不接触任何生产浏览器），覆盖：鉴权、AI 基础自动化、共享登录、多会话并发、标签页隔离、单会话多标签、上传下载、URL/防护代理安全、人工接管互斥与断线宽限、实时画面帧率/ack 节流、会话画质、浏览器崩溃恢复、服务重启恢复、管理后台五档视口布局与交互。

## 已知边界

- `--pin-tab` 只能锁定“当前活动标签”，无法阻止其他会话切换到某个会话的**非活动**标签；因此标签页隔离由网关的 SQLite 归属表 + 每次操作前的归属校验与活动标签绑定强制保证（详见 [docs/security.md](docs/security.md)）。
- agent-browser 的 `download` 命令在 `--cdp` 模式下不可用，网关通过自身 CDP 连接为每个标签设置下载目录并捕获文件，再通过鉴权后的 API 提供下载。
- Chrome 对后台标签会节流渲染，网关会把每个会话的活动标签设为 `live`，保证后台会话的截图与实时画面仍能刷新。
- Chrome 对 `localStorage` 等存储采用批量落盘，进程被强杀（SIGKILL）可能丢失最后几秒的写入；正常优雅关闭（服务重启、受控重启浏览器）会完整刷盘。

## Aldera 插件桥

网关提供 `POST /invoke`（Bearer 鉴权）与 `aldera/plugin.json` 接入包清单，按 Aldera 会话映射独立网关会话并兼容九个 `browser.*` 工具；详见 [docs/plugin-bridge.md](docs/plugin-bridge.md)。
