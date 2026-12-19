# gemini-mcp

Gemini アプリのカスタムMCPから、ローカルのプロジェクトを操作する Desktop Commander を使うための基盤。
manager コンテナが `data/mounts/` にマウントされたプロジェクトごとに非 root の子コンテナ（DooD）を起こし、
プロジェクト単位でコンテナ隔離したまま MCP サーバーを外部公開する。

```mermaid
flowchart LR
  Gemini["Gemini / MCP クライアント"]

  subgraph Manager["manager コンテナ"]
    Tunnel["Cloudflare Tunnel / Tailscale"]
    Proxy["リバースプロキシ :8080\nHost サブドメイン / パス振り分け"]
    Reconcile["reconcile (DooD)"]
  end

  subgraph Worker["子コンテナ {PJ} (非 root)"]
    Auth["OAuth 2.1 ゲート :8790"]
    SG["SuperGateway :8791"]
    DC["Desktop Commander\n(/workspace)"]
  end

  Gemini -- "HTTPS" --> Tunnel
  Tunnel -- "HTTP :8080" --> Proxy
  Proxy -- "{PJ}.{host}/* (既定)\nまたは /{PJ}/* (path)" --> Auth
  Auth -- "127.0.0.1:8791" --> SG
  SG -- "stdio" --> DC
  Reconcile -. "docker.sock で起動・管理" .-> Worker
```

## ディレクトリ

| パス | 役割 |
| --- | --- |
| `compose.yaml` | Docker Compose 定義（`compose.yaml.example` をコピー。gitignore 済み） |
| `manager/` | manager 本体（`Dockerfile` + `src/`、Node.js・依存なし・`cloudflared`/`tailscale` 同梱） |
| `worker/` | 子コンテナ用イメージ定義（`Dockerfile`・`start.sh`）と MCP アプリひな形（`template/`） |
| `data/mounts/<PJ>/` | compose でマウントする対象プロジェクト（ここにある数だけ MCP が稼働する） |
| `data/mcps/<PJ>/` | プロジェクトごとの MCP アプリ。子コンテナの `/app` にマウント。初回は `worker/template/` から自動生成後に自由編集 |
| `data/runs/<PJ>/` | 永続データ（manager は消さない）: `setting.json`・`connect.yaml`・`state/`（`credentials.json`・`tokens.json`、子コンテナの `/data`）・`logs/`（サイズローテーション付きログ） |
| `manager.env` | manager 設定（`manager.env.example` をコピー。gitignore 済み） |

## 使い方

### 1. manager.env を作る

```sh
cp manager.env.example manager.env
# 必要に応じて PUBLISH_MODE / ROUTING_MODE / PUBLIC_HOSTNAME / 各トークンを編集
```

既定の `ROUTING_MODE=subdomain`・`PUBLISH_MODE=none`・`PUBLIC_HOSTNAME` 空のままなら外部公開せず、
`http://<PJ>.localhost:8080/mcp` のローカル確認構成で manager と子コンテナだけが動く（ホストから接続する場合は `compose.yaml` の `ports: ["127.0.0.1:8080:8080"]` を有効化）。

- **cloudflare（推奨・`ROUTING_MODE=subdomain`）**: `CLOUDFLARE_TUNNEL_TOKEN` とベースドメイン `PUBLIC_HOSTNAME`（例: `example.com`、先頭に `*.` は付けない）を設定。
  **単一の Cloudflare Tunnel** のダッシュボードで、プロジェクトごとに Public Hostname `<PJ>.<PUBLIC_HOSTNAME>`（Service: `HTTP http://localhost:8080`）を登録する（任意でワイルドカード `*.<PUBLIC_HOSTNAME>` も可）。manager と Tunnel は常に 1 インスタンスのままで、子コンテナだけがプロジェクト単位に増える。
  URL は `https://<PJ>.<PUBLIC_HOSTNAME>/mcp` となり、標準のルート `/.well-known/oauth-*` がそのまま使える。
- **tailscale（`ROUTING_MODE=path` 推奨）**: `TAILSCALE_AUTH_KEY` と `PUBLIC_HOSTNAME`（`*.ts.net`）を設定し、
  任意のサブドメインを追加できないため `ROUTING_MODE=path`（URL: `https://<PUBLIC_HOSTNAME>/<PJ>/mcp`）を指定する。
  `TAILSCALE_FUNNEL=true` でインターネット公開、false なら tailnet 内のみ。
- **任意設定**: 子コンテナの Docker ソケット既定値（`WORKER_DOCKER_SOCK=true`）、実行 UID/GID（`WORKER_UID`/`WORKER_GID`）、
  リソース制限（`WORKER_MEMORY`・`WORKER_CPUS`・`WORKER_PIDS_LIMIT`）等は `manager.env.example` を参照。

### 2. compose.yaml を作り、対象プロジェクトをマウントする

```sh
cp compose.yaml.example compose.yaml
```

`compose.yaml` の `volumes` に追加:

```yaml
- /host/path/to/my-project:/gemini-mcp/data/mounts/my-project
```

※ 既定の `ROUTING_MODE=subdomain` ではプロジェクト名は小文字の単一 DNS ラベル（`a-z`, `0-9`, `-` のみ、先頭・末尾は英数字）が必要。
また `healthz`・`tailscale`・`www` は予約語のため使用不可、`${WORKER_PREFIX}-<PJ>` は 63 文字以内。

### 3. 起動する

```sh
docker compose up -d --build
```

初回起動時に自動で行われること:

1. `data/runs/<PJ>/setting.json` を自動生成（OAuth パスワード・`dockerSocket` 既定値を含む）
2. `data/mcps/<PJ>/` を `worker/template/` から生成
3. 既定の依存関係と開発 CLI（`docker`, `docker compose`, `devcontainer`, `git`〔`safe.directory='*'` 設定済み〕, `python3`, `curl`, `jq`, `yq`, `rg`, `openssh-client` 等）を含む worker イメージをビルド（定義変更時は自動再ビルド）し、非 root（`--user`）で子コンテナ `gemini-mcp-worker-<PJ>` を起動
4. `data/runs/<PJ>/connect.yaml`（Gemini 登録情報）とログファイルを出力

### 4. Gemini に登録する

`data/runs/<PJ>/connect.yaml` の `serverUrl`・`clientId`・`clientSecret` を Gemini のカスタムMCPに入力する。
認可画面が開いたら `connect.yaml` の `password`（`setting.json` の `password` と同期）を入力する。

## 運用

| したいこと | 方法 |
| --- | --- |
| プロジェクトを追加 | `compose.yaml` の `volumes` に 1 行追記 → `docker compose up -d`（recreate）。`PUBLISH_MODE=cloudflare` の場合は同じ Tunnel の Public Hostname に `<PJ>.<PUBLIC_HOSTNAME>`（`HTTP http://localhost:8080`）を追加 |
| プロジェクトを外す | `data/runs/<PJ>/setting.json` を `enabled: false` にするか、mount を外す |
| パスワード・設定を変える | `data/runs/<PJ>/setting.json`（`password` や `dockerSocket`）を編集（子コンテナが自動で作り直される） |
| MCP アプリをカスタマイズ | `data/mcps/<PJ>/` を編集 → `docker restart gemini-mcp-worker-<PJ>` |
| ログを見る | `data/runs/<PJ>/logs/YYYY-MM-DD-HH-MM.log`（既定 `10MB`×5 でローテーション・自動削除、`LOG_MAX_SIZE_MB`/`LOG_MAX_FILES` で調整可。Docker 側も `10m`×5） |
| ヘルス状態を見る | `docker ps`（manager・子コンテナとも `/healthz` のヘルスチェックを設定済み） |
| 構文チェック | ホスト: `npm --prefix manager run check`（コンテナ内は [docs/deployment.md](./docs/deployment.md) 参照） |
| 全部停止 | `docker compose down`（manager が管理下の子コンテナもグレースフル停止する） |

manager のコード変更は bind mount なので `docker compose restart manager` で反映される。

## セキュリティ注意

- **Docker ソケット（DooD）**: manager への `/var/run/docker.sock` マウントは**ホストの root 相当**の権限を与える。
  子コンテナにも既定（`WORKER_DOCKER_SOCK=true`）で `docker.sock` をマウントしているため、子コンテナから Docker 操作が可能なプロジェクトは同様にホスト相当の Docker 権限を持つ。不要なプロジェクトは `data/runs/<PJ>/setting.json` の `dockerSocket: false`（または全体で `WORKER_DOCKER_SOCK=false`）で無効化すること。
- **非 root 子コンテナ**: 子コンテナはイメージ既定の `worker`（1000:1000）または `WORKER_UID`/`WORKER_GID`・ホスト所有者に基づく非 root UID（UID 0 は拒否）と `no-new-privileges:true` で起動する。
- **Desktop Commander の権限**: 子コンテナ内のファイル操作・コマンド実行が何でもできる。`credentials.json`・`setting.json` はそのプロジェクトの全権限と同じ重みで扱うこと。
  子コンテナ側 OAuth ゲートでは任意で `GDM_REQUIRE_PKCE`・`GDM_ALLOWED_REDIRECT_URIS` による厳格化も可能（詳細は `worker/template/README.md`）。
- Tailscale 用の `NET_ADMIN` / `/dev/net/tun` は cloudflared / `none` のみで運用する場合や `/dev/net/tun` が無い環境では `compose.yaml` から削除・コメントアウトしてよい。
- manager は `docker.sock` 操作のため root で動く（`no-new-privileges:true` を付与済み）。

## 既知の制限・確認事項

- **子コンテナ内からの `docker compose`（DooD bind mount）**: 子コンテナ内でホストの `docker.sock` 経由で `docker compose` 等を実行する場合、bind mount のソースパスはホスト側 Docker デーモン基準で解決されるため、`/workspace` 相対の bind mount を使うプロジェクトではホスト側パスとの差異に注意すること。
- **`ROUTING_MODE=path` の OAuth discovery**: パス方式では RFC 9728 / RFC 8414 のパス挿入形式（`/.well-known/oauth-protected-resource/<PJ>/mcp`）になる。クライアント互換性を重視する場合は既定の `ROUTING_MODE=subdomain` を推奨。
- 既定テンプレートの依存関係（SuperGateway / Desktop Commander）は worker イメージに事前インストール済みのため初回起動は高速。
  `data/mcps/<PJ>/package.json` をカスタマイズした場合のみ、起動時に `data/mcps/<PJ>/node_modules` へ自動インストールされる。
- Cloudflare API によるトンネル+DNS の自動作成など「API を設定するだけ」の自動セットアップは今後の拡張。

## ドキュメント

詳細な設計・リファレンスは [docs/README.md](./docs/README.md) を参照してください。

- [manager ガイド](./docs/manager.md) — `manager/` の構成・環境変数・ルーティング・トンネル管理
- [worker ガイド](./docs/worker.md) — `worker/` のイメージ・起動スクリプト・OAuth ゲート・カスタマイズ
- [data ガイド](./docs/data.md) — `data/` のファイルスキーマ・所有権・バックアップと削除
- [デプロイ / Compose ガイド](./docs/deployment.md) — `compose.yaml` 構成・ローカル確認・複数インスタンス併存・トラブル対処
- [セキュリティガイド](./docs/security.md) — 信頼境界・`docker.sock` リスクと制御・公開チェックリスト

## ライセンス

[MIT License](./LICENSE) © 2026 CHACCHAN
