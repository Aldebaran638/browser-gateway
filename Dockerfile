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
RUN set -eux; \
	apt-get update; \
	apt-get install -y --no-install-recommends ca-certificates curl tini fonts-wqy-zenhei; \
	# Chromium 的 deb 体积较大，逐包带断点续传下载后再交给 apt 校验安装，弱网环境也能完成构建
	apt-get install -y --no-install-recommends --print-uris chromium \
		| sed -n "s/^'\([^']*\)' \([^ ]*\) \([0-9]*\).*/\2 \1 \3/p" \
		| while read -r file uri size; do \
			dest="/var/cache/apt/archives/$file"; \
			if [ -f "$dest" ] && [ "$(stat -c%s "$dest")" = "$size" ]; then continue; fi; \
			ok=0; \
			for attempt in 1 2 3 4 5 6 7 8; do \
				resume=""; [ -f "$dest" ] && resume="-C -"; \
				if curl -fsSL $resume --connect-timeout 15 --max-time 180 -o "$dest" "$uri" || true; then :; fi; \
				if [ -f "$dest" ] && [ "$(stat -c%s "$dest")" = "$size" ]; then ok=1; break; fi; \
				sleep 1; \
			done; \
			[ "$ok" = "1" ] || { echo "download failed: $file"; exit 1; }; \
		done; \
	apt-get install -y --no-install-recommends chromium; \
	rm -rf /var/lib/apt/lists/*; \
	mkdir -p /data && chmod 700 /data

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
