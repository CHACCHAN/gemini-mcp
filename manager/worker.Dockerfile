# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-bookworm-slim
ARG BASE_IMAGE=debian:13-slim

FROM ${NODE_IMAGE} AS node

FROM ${BASE_IMAGE}
COPY --from=node /usr/local /usr/local

# HTTPS 通信（MCP サーバーやツールが外部アクセスする場合）のため CA 証明書を導入
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# ビルドコンテキストは manager/（manager が初回起動・更新時に自動ビルドする）
# 既定テンプレートの依存関係をイメージに事前インストールして初回起動を高速化する
WORKDIR /opt/worker
COPY template/package.json /opt/worker/package.json
RUN npm install --omit=dev --no-audit --no-fund \
  && npm cache clean --force

ENV NODE_PATH=/opt/worker/node_modules \
    GDM_PREINSTALLED_NODE_MODULES=/opt/worker/node_modules

# start.sh の変更が npm install キャッシュを無効化しないよう後に配置する
COPY --chmod=755 worker/start.sh /opt/worker/start.sh

# /workspace = 対象プロジェクト、/app = mcps/<PJ>、/data = runs/<PJ>（いずれも実行時に bind mount）
WORKDIR /workspace

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.GDM_AUTH_PORT || 8790) + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["/opt/worker/start.sh"]
