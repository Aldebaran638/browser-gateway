# 部署与运维指南

## 1. 运行环境

- Node.js ≥ 22.13（使用内置 `node:sqlite`）。
- Linux 上可用的 Chromium / Google Chrome（推荐 Chromium 120+，本项目开发测试使用 Chrome for Testing 151）。
- 可选：中文字体（`fonts-wqy-zenhei` / `fonts-noto-cjk`），容器镜像已内置，用于页面截图与文本渲染。
- 运行依赖仅 `agent-browser@0.45.1`、`ws`；`agent-browser` 自带 Rust 原生二进制（Linux x64 等）。

浏览器查找顺序：`CHROME_BIN` 环境变量 → `~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome` → `/usr/bin/chromium`、`/usr/bin/chromium-browser`、`/usr/bin/google-chrome` 等 → Edge（`~/.local/opt/microsoft-edge/msedge/msedge` 与系统包路径）。使用 Edge 且存在 `/usr/bin/xvfb-run` 时网关会以私有 Xvfb 真实窗口启动，以便 Edge 账号设置/登录页面工作；可用 `overview.browser.engine` 和 `headless` 核对实际状态。

## 2. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 网关监听地址。**默认仅本机回环**；容器内需设为 `0.0.0.0` 并由 compose 限制宿主绑定 `127.0.0.1` |
| `PORT` | `4786` | 网关端口 |
| `DATA_DIR` | `<仓库>/data` | 数据目录（SQLite、Token、Chromium profile、上传/下载、agent-browser 会话） |
| `GATEWAY_TOKEN` | 自动生成 | Bearer Token；为空时首次启动生成 `<DATA_DIR>/token`（0600） |
| `CHROME_BIN` | 自动探测 | Chromium/Chrome 可执行文件路径 |
| `HEADLESS` | `true` | 设为 `false` 时有界面模式（需显示环境，一般仅本地调试） |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | - | 网关防护代理转发外部请求时可选使用的上游代理 |
| `GW_TRACE` | - | 设为 `1` 时在 stderr 输出 agent-browser 命令耗时与退出码（不记录输入文本），仅排障用 |

其余业务设置（视口、UA、画质、帧率、超时、上传下载上限、日志保留、接管宽限等）存于 SQLite `settings`，可在管理后台「配置」页在线修改，见 [api.md](api.md)。

## 3. 宿主机运行

### 开发调试

```bash
npm install
npm run dev
# 等价于：npm run build:web && node --watch --experimental-transform-types src/index.ts
```

修改 `src/` 会自动重启；修改 `web/` 后手动执行 `npm run build:web` 再刷新页面。

### 生产运行

```bash
npm ci
npm run build        # 编译服务端 dist/ 与管理后台 web/build/
GATEWAY_TOKEN=<强随机值> npm start
```

建议用 systemd 托管（示例）：

```ini
[Unit]
Description=Browser Gateway
After=network.target

[Service]
WorkingDirectory=/opt/browser-gateway
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=4786
Environment=DATA_DIR=/var/lib/browser-gateway
Environment=GATEWAY_TOKEN_FILE=... # 或在 EnvironmentFile 中放 GATEWAY_TOKEN
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning dist/index.js
Restart=always
RestartSec=3
LimitNOFILE=65535
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
```

优雅停止（`SIGTERM`/`SIGINT`）会依次关闭实时画面桥接、各会话 agent-browser daemon、Chromium（`Browser.close` 落盘 profile）并关闭 SQLite。

## 4. Docker Compose 独立部署

```bash
# 可选：写入令牌，避免每次查看 data/token
cat > .env <<'EOF'
GATEWAY_TOKEN=replace-with-long-random-token
EOF

docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:4786/healthz
docker compose logs -f --tail=100
```

要点：

- 镜像为单容器：Node 22 + Debian Chromium + 中文字体 + `tini`（PID 1，负责回收 Chromium 子进程）。
- compose 端口映射固定为 `127.0.0.1:4786:4786`，只发布到宿主回环地址；Chromium 调试端口（随机本地端口）与流端口不会发布。
- 数据卷 `./data:/data` 持久化全部状态。首次启动若未设置 `GATEWAY_TOKEN`，令牌生成在 `data/token`（宿主机权限 0600）。
- `shm_size: "1gb"` 降低 Chromium 共享内存不足导致页面崩溃的概率。
- 健康检查：`curl -fsS http://127.0.0.1:4786/healthz`；浏览器启动中或不可用时返回 503 并自动重试。
- 容器内进程以 root 运行（已传入 Chromium `--no-sandbox`）；宿主机挂载的 `data/` 中文件属主为 root（0600/0700）。如需以非 root 运行，请自行调整用户与卷权限。
- 镜像构建会从 Debian 仓库安装 Chromium；Dockerfile 对大体积 deb 采用断点续传下载后再由 apt 校验安装，弱网环境也能完成构建。

升级：

```bash
git pull
docker compose up -d --build
```

备份（建议短暂停机保证 SQLite 一致）：

```bash
docker compose stop browser-gateway
tar -czf browser-gateway-data-$(date +%F).tgz data/
docker compose start browser-gateway
```

> 不要将 `data/`（真实浏览器 profile、Cookie、Token、SQLite）提交到 Git；`.gitignore` 已忽略。

## 5. 数据目录布局

```
data/
  gateway.sqlite         会话、标签归属、操作日志、上传/下载记录、配置
  token                  自动生成的访问令牌（未设置 GATEWAY_TOKEN 时，0600）
  chromium-profile/      共享 Chromium 用户数据（Cookie、LocalStorage、缓存、登录状态）
  ab-sockets/            agent-browser 每会话 daemon 的 socket/状态
  uploads/<session>/…    通过 API 上传、供页面使用的文件
  downloads/<session>/…  通过 API 捕获的下载文件
  tmp/                   截图临时文件与下载捕获临时目录
```

- 重置浏览器登录状态：停止网关后删除 `data/chromium-profile/`（下次启动会新建干净 profile）。
- 重置网关全部会话与日志：停止网关后删除 `data/gateway.sqlite*`。
- 轮换 Token：修改 `GATEWAY_TOKEN`（或删除 `data/token` 后重启）。

## 6. 恢复与健康机制

| 场景 | 行为 |
| --- | --- |
| Chromium 进程崩溃/被杀 | 800ms 后自动重启（失败退避重试），`restarted` 事件触发全部会话恢复：清理孤儿标签，按 SQLite 记录重建每个会话的标签页与原 URL、恢复活动标签、重新应用视口/UA/触摸模拟，并把活动标签设为 live |
| 网关服务重启 | 启动时优先接管（adopt）仍存活的同 profile Chromium（读取 `DevToolsActivePort`），否则新启；随后核对归属、关闭孤儿页面、补齐/重建缺失标签；接管状态重置为 AI |
| 会话 daemon 异常 | 检测到 `tab_gone`/连接错误时自动关闭并重建该会话 daemon，重新绑定所属标签页；失败的操作有界重试一次 |
| 页面/标签被外部关闭 | 下次操作时按数据库记录以原 URL 重建该标签页并保持原活动标签 |
| 浏览器重启/服务重启后登录态 | 共享持久化 profile 保留 Cookie 与已落盘的 LocalStorage；受控关闭（服务重启、`POST /browser/restart`）会完整刷盘 |

说明：Chrome 对 LocalStorage 等存储存在批量落盘延迟，若浏览器进程被 `SIGKILL` 强杀，最后几秒的存储写入可能丢失（Cookie 与更早数据保留）；这是 Chromium 行为，不是网关状态丢失。标签页结构记录在 SQLite 中，不受影响。

## 7. 管理后台使用

1. 浏览器打开 `http://127.0.0.1:4786`，输入 Token 登录（令牌保存在浏览器 localStorage）。
2. **概览**：浏览器状态、会话/标签数、资源占用、配置摘要，每 4 秒自动刷新。
3. **会话**：
   - 右上角 `+` 新建会话；
   - 点击会话卡片进入详情：实时画面、接管/交还、文字与常用按键输入、帧率（5/10/20）与会话画质（低 40/中 70/高 90）、标签页切换/关闭、删除会话；
   - 人工接管后可在画面上点击/触摸、拖动模拟滑动、滚轮滚动；未接管或他人接管时画面仅观察。
4. **浏览器**：实例状态、资源、profile 路径；「重启浏览器」为优雅重启并自动恢复标签。
5. **日志**：操作审计（已脱敏），支持仅看失败与加载更多，5 秒自动刷新。
6. **配置**：在线修改默认视口/UA/画质/帧率/限制/宽限/保留策略；视口与 UA 立即应用到已打开标签页。

## 8. 排障

- **`/healthz` 返回 503**：查看日志中 `启动浏览器失败`/`Chromium 提前退出`。常见原因：`CHROME_BIN` 不存在、缺少系统库（Debian 容器已内置；宿主机可用 `ldd` 检查）、磁盘或 `/dev/shm` 不足（Docker 调大 `shm_size`）。
- **找不到 Chromium**：安装 Chromium 或设置 `CHROME_BIN`；Playwright 缓存目录也可被自动发现。
- **启动报 `未找到 agent-browser CLI`**：确认执行过 `npm ci`（不要手工删除 `node_modules`）。
- **鉴权失败**：确认请求头为 `Authorization: Bearer <token>`；令牌位置见启动日志提示。WebSocket 需 `?token=<token>`。
- **截图或实时画面不刷新**：网关会把每个会话的活动标签设为 live；若浏览器窗口被外部程序操作或页面处于不可见状态，检查是否接入了同一个 profile（不会自动连接生产中浏览器，profile 独立）。
- **端口被占用**：通过 `PORT` 修改；compose 中同步修改端口映射。
- **Docker 构建慢**：镜像内需要安装 Chromium 及依赖；在有代理的环境可给 Docker daemon 配置代理后重试。
- **验证不改生产浏览器**：所有测试与 Experiments 使用 `DATA_DIR` 指向临时目录/独立 profile；严禁对现有生产会话或生产 Chromium 做故障实验。
