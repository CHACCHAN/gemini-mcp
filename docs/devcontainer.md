# DevContainer・Docker Compose ガイド

本番（`compose.yaml`）と開発（`compose.yaml` + `compose.dev.yaml` + `.devcontainer/`）のコンテナ構成と開発ワークフローをまとめます。

## ファイル構成

| ファイル | 役割 |
| --- | --- |
| `compose.yaml` | 本番基準の Compose 定義。`manager/Dockerfile` をビルドして `manager` を常駐起動する |
| `compose.dev.yaml` | 開発（devcontainer）用の差分オーバーライド。単独ではなく `compose.yaml` と重ねて使う |
| `.devcontainer/devcontainer.json` | VS Code DevContainer 設定（`dockerComposeFile: ["../compose.yaml", "../compose.dev.yaml"]`） |
| `.devcontainer/Dockerfile` | 開発用ベースイメージ（`mcr.microsoft.com/devcontainers/base:debian-13` + Node.js / Docker CLI / cloudflared / Tailscale / iptables） |

## 本番と開発（DevContainer）の差分表

| 項目 | 本番（`compose.yaml`） | 開発（`compose.yaml` + `compose.dev.yaml`） |
| --- | --- | --- |
| Dockerfile | `manager/Dockerfile`（`debian:13-slim` + `node` バイナリのみ） | `.devcontainer/Dockerfile`（`devcontainers/base:debian-13` + `node`/`npm` 一式） |
| コンテナ名 | `gemini-mcp-manager` | `gemini-mcp-manager-dev` |
| ネットワーク名 | `gemini-mcp-net` | `gemini-mcp-net-dev` |
| `WORKER_PREFIX` | `gemini-mcp-worker`（既定） | `gemini-mcp-worker-dev`（環境変数で強制上書き） |
| `command` | `node manager/src/index.mjs`（自動起動） | `sleep infinity`（開発者が手動起動） |
| `security_opt` | `no-new-privileges:true` | `!reset []`（`vscode` ユーザーの `sudo` 実行を許可するため解除） |
| `healthcheck` | `/healthz` を 30s 間隔で監視 | `disable: true`（手動起動前の unhealthy 表示を防ぐ） |
| 実行ユーザー | `root` | `remoteUser: vscode`（manager 起動時のみ `sudo`） |
| 共通設定 | `init: true`、`stop_grace_period: 30s`、`json-file` ログ（`10m`×5）、`NET_ADMIN` + `/dev/net/tun`、`/var/run/docker.sock` | 継承 |

## DevContainer での開発手順

1. **環境ファイルを準備する（初回）**:
   ```sh
   cp manager.env.example manager.env
   ```
   ローカル検証だけなら既定値（`PUBLISH_MODE=none`, `ROUTING_MODE=subdomain`, `PUBLIC_HOSTNAME=` 空）のままで動作します。
2. **対象プロジェクトをマウントする**:
   `compose.yaml` の `volumes` に検証用プロジェクトを追加します:
   ```yaml
   - /host/path/to/my-project:/gemini-mcp/data/mounts/my-project
   ```
3. **VS Code で開く**:
   コマンドパレットから **Dev Containers: Reopen in Container** を実行します。ポート `8080` は自動でフォワード通知（`onAutoForward: "notify"`）されます。
4. **manager を手動起動する**:
   DevContainer 内のターミナル（`vscode` ユーザー）から `docker.sock` 操作のため `sudo` 付きで起動します:
   ```sh
   sudo node manager/src/index.mjs
   ```
5. **ローカルから疎通確認する**:
   ```sh
   curl -i http://127.0.0.1:8080/healthz
   curl -i -H 'Host: my-project.localhost:8080' http://127.0.0.1:8080/.well-known/oauth-protected-resource
   ```
6. **構文チェックと Compose 検証**:
   ```sh
   npm --prefix manager run check
   bash -n worker/start.sh
   docker compose config -q
   docker compose -f compose.yaml -f compose.dev.yaml config -q
   ```

## 本番と開発（dev/prod）の併存

同一 Docker ホスト上で本番 `manager` と開発 `manager` を同時に動かしても干渉しない設計になっています。

- **コンテナ名・ネットワーク分離**: 本番は `gemini-mcp-manager` / `gemini-mcp-net`、開発は `gemini-mcp-manager-dev` / `gemini-mcp-net-dev`。
- **子コンテナ分離**: `compose.dev.yaml` が `WORKER_PREFIX=gemini-mcp-worker-dev` を設定し、`manager` は `gemini-mcp.manager=${WORKER_PREFIX}` ラベルで管理対象をフィルタします。そのため開発側を停止しても本番の子コンテナは停止されません。
- **注意点**: `data/runs/` と `data/mcps/` はリポジトリ配下を共有するため、同じプロジェクトディレクトリを本番と開発で同時にマウントする場合は作業用リポジトリを分けることを推奨します。

## よくあるトラブル対処

| 症状 | 原因と対処 |
| --- | --- |
| `docker compose up` が `/dev/net/tun: no such file or directory` で失敗する | ホスト環境に TUN デバイスが無い。Tailscale を使わない場合は `compose.yaml` の `cap_add: [NET_ADMIN]` と `devices: [/dev/net/tun:/dev/net/tun]` をコメントアウトする |
| DevContainer 内で `sudo node manager/src/index.mjs` が `effective uid is not 0` 等で失敗する | `compose.dev.yaml` を通さずに起動すると `no-new-privileges:true` が有効になる。必ず `compose.yaml` + `compose.dev.yaml` の組み合わせで起動する |
| ホストから `http://<PJ>.localhost:8080/mcp` に接続できない | `compose.yaml` は既定でポートをホスト公開していない。ローカル確認時は `ports: ["127.0.0.1:8080:8080"]` のコメントを外して `docker compose up -d` する |
| `worker` の Dockerfile や `start.sh` を変えたのに古いイメージが使われる | `manager` は `worker/Dockerfile`・`worker/start.sh`・`worker/template/package.json` のハッシュを自動検出し再ビルドするが、ベースイメージ更新を強制したい場合は `docker rmi gemini-mcp-worker:latest` 後に再起動する |
| コンテナ終了時に子コンテナが残る | `stop_grace_period: 30s` 以内に `manager` が順次停止するため、`docker compose down`（`SIGKILL` ではなく `SIGTERM`）で停止する |
