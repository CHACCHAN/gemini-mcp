# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-bookworm-slim
ARG DOCKER_CLI_IMAGE=docker:cli
ARG YQ_IMAGE=mikefarah/yq:4
ARG BASE_IMAGE=debian:13-slim

FROM ${NODE_IMAGE} AS node
FROM ${DOCKER_CLI_IMAGE} AS docker_cli
FROM ${YQ_IMAGE} AS yq

FROM ${BASE_IMAGE}
COPY --from=node /usr/local /usr/local
COPY --from=docker_cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker_cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=yq /usr/bin/yq /usr/local/bin/yq

# 開発・MCP 操作向けの必須 CLI と CA 証明書を導入
# 非 root の任意 UID で /workspace の git 操作時に dubious ownership が出ないようシステム設定へ safe.directory を追加
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    jq \
    less \
    openssh-client \
    procps \
    python3 \
    ripgrep \
    unzip \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system --add safe.directory '*' \
  && chmod 644 /etc/gitconfig \
  && npm install -g --no-audit --no-fund @devcontainers/cli \
  && npm cache clean --force \
  && chmod -R a+rX /usr/local \
  && groupadd -g 1000 worker \
  && useradd -u 1000 -g 1000 -m -s /bin/bash worker

# ビルドコンテキストは worker/（manager が初回起動・更新時に自動ビルドする）
# 既定テンプレートの依存関係をイメージに事前インストールして初回起動を高速化する
WORKDIR /opt/worker
COPY template/package.json /opt/worker/package.json
RUN npm install --omit=dev --no-audit --no-fund \
  && npm cache clean --force \
  && chmod -R a+rX /opt/worker

ENV NODE_PATH=/opt/worker/node_modules \
    GDM_PREINSTALLED_NODE_MODULES=/opt/worker/node_modules \
    HOME=/home/worker \
    npm_config_cache=/tmp/.npm

# start.sh の変更が npm install キャッシュを無効化しないよう後に配置する
# （レガシービルダーでもビルドできるよう --chmod ではなく RUN chmod を使用）
COPY start.sh /opt/worker/start.sh
RUN chmod 755 /opt/worker/start.sh

# 非 root ユーザーで実行（manager はホスト所有者に合わせた --user を渡す）
USER worker

# /workspace = 対象プロジェクト、/app = data/mcps/<PJ>、/data = data/runs/<PJ>（いずれも実行時に bind mount）
WORKDIR /workspace

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.GDM_AUTH_PORT || 8790) + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["/opt/worker/start.sh"]
