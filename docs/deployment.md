# デプロイ・Docker Compose ガイド

ルート直下の `compose.yaml`（`compose.yaml.example` をコピーして作成・`.gitignore` 済み）を使った本番運用・ローカル動作確認・複数インスタンス併存・更新およびトラブルシューティングをまとめます。

## `compose.yaml` の構成

`compose.yaml.example` を `compose.yaml` にコピーして使用します（`*.yaml` / `*.yml` は `.gitignore` 済み、ひな形 `compose.yaml.example` のみ Git 管理対象）。`manager` サービスを単一構成で定義しています。

| 項目 | 設定値 | 意図・補足 |
| --- | --- | --- |
| `build` | `context: .`, `dockerfile: manager/Dockerfile` | `debian:13-slim` に `ca-certificates`・`iptables` と `node` バイナリ（`/usr/local/bin/node` のみ）・`docker` CLI（+ `buildx`）・`cloudflared`・`tailscale`/`tailscaled` を同梱 |
| `container_name` | `gemini-mcp-manager` | manager コンテナ名 |
| `init` | `true` | PID 1 でゾンビプロセス回収（`docker`・`cloudflared`・`tailscaled` 子プロセス対応） |
| `restart` | `unless-stopped` | 異常終了・ホスト再起動時に自動復帰 |
| `stop_grace_period` | `30s` | `SIGTERM` 受信後に全子コンテナをグレースフル停止するための猶予 |
| `security_opt` | `no-new-privileges:true` | manager コンテナ内の権限昇格を禁止 |
| `env_file` | `./manager.env`（`required: false`） | トンネル・ルーティング・リソース制限等の設定 |
| `volumes` | `.:/gemini-mcp`, `/var/run/docker.sock:/var/run/docker.sock` | DooD パス逆引きと Docker デーモン制御。対象プロジェクトを `/gemini-mcp/data/mounts/<PJ>` に追記 |
| `cap_add` / `devices` | `NET_ADMIN`, `/dev/net/tun` | Tailscale 用（`cloudflare` / `none` のみ、または `/dev/net/tun` が無い環境では削除・コメントアウト可） |
| `healthcheck` | `node -e` で `http://127.0.0.1:${PROXY_PORT:-8080}/healthz` を 30s 間隔確認 | `curl` 不要で manager プロキシの死活監視を実施 |
| `logging` | `json-file`（`max-size: 10m`, `max-file: 5`） | Docker 側コンテナログの無制限肥大化を防止（プロジェクト別の永続ログ `data/runs/<PJ>/logs/` も `LOG_MAX_SIZE_MB` × `LOG_MAX_FILES` で自動ローテーション・世代削除） |
| `networks.default` | `gemini-mcp-net` | manager と子コンテナが通信する内部ネットワーク |

## 起動と運用のワークフロー

### 1. 本番運用（Cloudflare Tunnel / Tailscale）

```sh
# 1. 設定ファイルと Compose ファイルを作成して編集
cp manager.env.example manager.env
cp compose.yaml.example compose.yaml

# 2. compose.yaml の volumes に対象プロジェクトを追記
#    - /host/path/to/my-project:/gemini-mcp/data/mounts/my-project
#    ※ PUBLISH_MODE=cloudflare + ROUTING_MODE=subdomain の場合は、単一 Tunnel の
#       Public Hostname に my-project.<PUBLIC_HOSTNAME> -> HTTP http://localhost:8080 を追加
#       （ワイルドカード *.<PUBLIC_HOSTNAME> の利用は任意）

# 3. ビルド & 起動
docker compose up -d --build

# 4. ヘルス状態とログを確認
docker compose ps
docker compose logs -f manager
```

### 2. ローカル動作確認（`PUBLISH_MODE=none`）

外部公開せずにローカル環境で検証する手順です。

1. `manager.env` は既定値（`PUBLISH_MODE=none`, `ROUTING_MODE=subdomain`, `PUBLIC_HOSTNAME=` 空）のままにします。
2. ホストから接続できるよう、`compose.yaml` のコメントアウトされている `ports` を有効化します:
   ```yaml
   ports:
     - "127.0.0.1:8080:8080"
   ```
3. 起動して疎通を確認します:
   ```sh
   docker compose up -d --build
   curl -i http://127.0.0.1:8080/healthz
   curl -i -H 'Host: my-project.localhost:8080' http://127.0.0.1:8080/.well-known/oauth-protected-resource
   ```

### 3. 更新・再起動・停止

- **manager コードの反映**: リポジトリは bind mount されているため `docker compose restart manager` で反映されます（`manager/Dockerfile` 変更時は `docker compose up -d --build`）。
- **プロジェクト追加・マウント変更**: `compose.yaml` の `volumes` を編集し `docker compose up -d` で manager を再作成します。`PUBLISH_MODE=cloudflare`（`ROUTING_MODE=subdomain`）の場合は、既存の単一 Tunnel に Public Hostname `<PJ>.<PUBLIC_HOSTNAME>` → `HTTP http://localhost:8080` を 1 件追加します（manager と Tunnel は 1 インスタンスのまま、worker コンテナのみ追加されます）。
- **子コンテナのみ再起動**: `data/mcps/<PJ>/` 編集後は `docker restart gemini-mcp-worker-<PJ>`（`WORKER_PREFIX` 変更時は `${WORKER_PREFIX}-<PJ>`）。
- **worker イメージの自動再ビルド**: `worker/Dockerfile`・`worker/start.sh`・`worker/template/package.json` を変更すると、manager が内容ハッシュ（`gemini-mcp.worker-build-hash`）の差分を検知して自動で再ビルドします。
- **全停止**: `docker compose down`（manager が管理下の子コンテナをグレースフル停止します）。

## 同一 Docker ホストでの複数インスタンス併存

本番と検証環境など、同一 Docker ホスト上で複数の `gemini-mcp` インスタンスを同時に動かす場合は、作業ディレクトリを分けた上で以下を分離します。

1. **`WORKER_PREFIX` を変える**（例: 検証側の `manager.env` に `WORKER_PREFIX=gemini-mcp-worker-staging` を設定）。manager は `gemini-mcp.manager=${WORKER_PREFIX}` ラベルで管理対象をフィルタするため、他インスタンスの子コンテナを停止しません。
2. **Compose プロジェクト名・コンテナ名・ネットワーク名を分離する**:
   - `docker compose -p gemini-mcp-staging up -d` のように `-p` でプロジェクト名を分けます。
   - `compose.yaml` の `container_name` と `networks.default.name`（およびローカル公開時のホストポート）が衝突しないように変更するか、必要に応じてオーバーライドファイルで上書きしてください。

## 構文チェック・検証コマンド

`manager/Dockerfile` は最小構成のため `/usr/local/bin/node` のみをコピーしており、`npm` はコンテナ内に含まれません。環境に応じて以下のいずれかで検証します。

```sh
# ホスト側（Node.js 22+ と npm がある場合）
npm --prefix manager run check

# manager コンテナ内（npm 不要）
docker compose exec manager sh -c 'for f in manager/src/*.mjs; do node --check "$f" || exit 1; done'

# worker 側スクリプトと Compose 定義の検証
bash -n worker/start.sh
docker compose -f compose.yaml.example config -q
docker compose -f compose.yaml config -q
```

## よくあるトラブル対処

| 症状 | 原因と対処 |
| --- | --- |
| `docker compose up` が `/dev/net/tun: no such file or directory` で失敗する | ホスト環境に TUN デバイスが無い。Tailscale を使わない場合は `compose.yaml` の `cap_add: [NET_ADMIN]` と `devices: [/dev/net/tun:/dev/net/tun]` をコメントアウトする |
| ホストから `http://<PJ>.localhost:8080/mcp` に接続できない | `compose.yaml` は既定でポートをホスト公開していない。ローカル確認時は `ports: ["127.0.0.1:8080:8080"]` のコメントを外して `docker compose up -d` する |
| `worker/Dockerfile` のベースイメージを最新化したい | ファイル変更時は自動再ビルドされるが、ベースタグ（`debian:13-slim` 等）のみ更新したい場合は `docker rmi gemini-mcp-worker:latest` 後に manager を再起動する |
| 停止時に子コンテナが残る | `docker kill` 等の強制終了ではクリーンアップが走らない。`stop_grace_period: 30s` の範囲で停止させるため `docker compose down`（`SIGTERM`）を使用する |
| `docker compose exec manager npm ...` が `not found` になる | `manager/Dockerfile` は軽量化のため `/usr/local/bin/node` のみ同梱している。構文チェックは上記 `node --check` ループかホスト側の `npm --prefix manager run check` を使用する |
