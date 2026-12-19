# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-bookworm-slim
ARG DOCKER_CLI_IMAGE=docker:cli
ARG CLOUDFLARED_IMAGE=cloudflare/cloudflared:latest
ARG TAILSCALE_IMAGE=tailscale/tailscale:latest
ARG BASE_IMAGE=debian:13-slim

FROM ${NODE_IMAGE} AS node
FROM ${DOCKER_CLI_IMAGE} AS docker_cli
FROM ${CLOUDFLARED_IMAGE} AS cloudflared
FROM ${TAILSCALE_IMAGE} AS tailscale

FROM ${BASE_IMAGE}

# cloudflared / tailscaled の TLS 検証に ca-certificates、
# Tailscale のカーネルネットワーク（NET_ADMIN + /dev/net/tun）に iptables が必要
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates iptables \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /var/run/tailscale

# Node.js（manager は依存なしのため node バイナリのみ）/ Docker CLI (+ Buildx) / cloudflared / Tailscale
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=docker_cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker_cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/cloudflared
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscale
COPY --from=tailscale /usr/local/bin/tailscaled /usr/local/bin/tailscaled

# manager は docker.sock を操作するため root で起動する（DooD）
WORKDIR /gemini-mcp
CMD ["node", "manager/src/index.mjs"]
