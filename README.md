# Browser Gateway

面向 AI Agent 的独立浏览器网关：基于 [agent-browser](https://github.com/vercel-labs/agent-browser)（不改上游源码）与共享 Chromium（CDP），
提供隔离的会话/标签页、统一 AI 自动化 API、实时画面与人工接管、中文管理后台与 Docker Compose 独立部署。

> 详细文档见 [docs/](docs/)。本项目不依赖 Pi Mobile，也不调用任何大模型。

## 快速开始

```bash
npm install
npm run build
GATEWAY_TOKEN=change-me npm start
# 打开 http://127.0.0.1:4786 输入 Token 进入管理后台
```

未设置 `GATEWAY_TOKEN` 时，首次启动会在数据目录生成 Token（`data/token`，权限 0600）。

## 文档

- [API 参考](docs/api.md)
- [部署与运维](docs/deploy.md)
- [安全说明](docs/security.md)
- [接入示例](docs/examples.md)
