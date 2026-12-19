# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-bookworm-slim
ARG DOCKER_CLI_IMAGE=docker:cli
ARG CLOUDFLARED_IMAGE=cloudflare/cloudflared:latest
ARG TAILSCALE_IMAGE=tailscale/tailscale:latest
ARG BASE_IMAGE=mcr.microsoft.com/devcontainers/base:debian-13

FROM ${NODE_IMAGE} AS node
FROM ${DOCKER_CLI_IMAGE} AS docker_cli
FROM ${CLOUDFLARED_IMAGE} AS cloudflared
FROM ${TAILSCALE_IMAGE} AS tailscale

FROM ${BASE_IMAGE}

# Tailscale のカーネルネットワーク（NET_ADMIN + /dev/net/tun）に iptables を導入
# （ca-certificates は devcontainers/base に同梱済み）
RUN apt-get update \
  && apt-get install -y --no-install-recommends iptables \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /var/run/tailscale

# Node.js / Docker CLI / cloudflared / Tailscale を公式イメージからコピーする
# （アーキテクチャはビルド機に自動追従する）
COPY --from=node /usr/local /usr/local
COPY --from=docker_cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/cloudflared
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscale
COPY --from=tailscale /usr/local/bin/tailscaled /usr/local/bin/tailscaled

# manager は docker.sock を操作するため root で起動する（DooD）。
# 編集作業は devcontainer.json の remoteUser (vscode) で行う。
