# syntax=docker/dockerfile:1
# ---------- 构建阶段 ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY web/tsconfig.json web/tsconfig.json
COPY src ./src
COPY web ./web
RUN npm run build && npm prune --omit=dev

# ---------- 运行阶段 ----------
FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get -o Acquire::Retries=5 update \
	&& apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
		chromium \
		ca-certificates \
		curl \
		tini \
		fonts-wqy-zenhei \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /data && chmod 700 /data

ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=4786 \
	DATA_DIR=/data \
	CHROME_BIN=/usr/bin/chromium

WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web ./web

EXPOSE 4786
VOLUME ["/data"]
HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=5 \
	CMD curl -fsS http://127.0.0.1:4786/healthz || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/index.js"]
