# gemini-mcp ドキュメント

`gemini-mcp` の設計・運用・セキュリティ・開発手順をディレクトリ単位で整理したドキュメントです。

## 目次

| ドキュメント | 対象ディレクトリ / トピック | 主な内容 |
| --- | --- | --- |
| [manager.md](./manager.md) | `manager/` | manager 本体（reconcile、リバースプロキシ、Docker 制御、トンネル管理、環境変数リファレンス） |
| [worker.md](./worker.md) | `worker/` | worker イメージ、`start.sh`、OAuth ゲート + SuperGateway テンプレート、プロジェクト別カスタマイズ |
| [data.md](./data.md) | `data/` | `mounts/`・`mcps/`・`runs/` の役割、各種設定・認証ファイルのスキーマ、所有権・バックアップ手順 |
| [devcontainer.md](./devcontainer.md) | `.devcontainer/`, `compose*.yaml` | 本番/開発 Compose 構成の差分、DevContainer 開発手順、dev/prod 併存、トラブルシューティング |
| [security.md](./security.md) | 全体セキュリティ | 信頼境界、DooD / `docker.sock` のリスクと制御、OAuth/PKCE/CSRF 防御、公開前チェックリスト |

## 全体アーキテクチャ

```mermaid
flowchart LR
  Gemini["Gemini / MCP クライアント"] -- "HTTPS" --> Tunnel["Cloudflare Tunnel / Tailscale"]
  Tunnel -- "HTTP :8080" --> Proxy["manager リバースプロキシ"]
  Proxy -- "Host: <PJ>.<host> (既定)\nまたは /<PJ>/* (path)" --> Auth["worker コンテナ (非 root)\nOAuth 2.1 ゲート :8790"]
  Auth -- "127.0.0.1:8791" --> SG["SuperGateway\n(Streamable HTTP / SSE)"]
  SG -- "stdio" --> DC["Desktop Commander\n(/workspace)"]
  Manager["manager reconcile"] -. "DooD (/var/run/docker.sock)" .-> Auth
```

```text
Gemini ──https──▶ Cloudflare Tunnel / Tailscale ──▶ manager (:8080)
                                                          │
                         [subdomain 既定] <PJ>.<host>/* ──┤
                         [path 切替時]    /<PJ>/*       ──▼
                                             子コンテナ <PJ> (非 root)
                                               OAuth ゲート :8790
                                                 └─▶ SuperGateway :8791 ─stdio─▶ Desktop Commander
                                                       /workspace = data/mounts/<PJ>
                                                       /app       = data/mcps/<PJ>
                                                       /data      = data/runs/<PJ>
```

## ディレクトリ全体マップ

| パス | 役割 |
| --- | --- |
| `compose.yaml` | 本番用 Docker Compose 定義（`manager` サービス・ネットワーク `gemini-mcp-net`） |
| `compose.dev.yaml` | 開発（devcontainer）用 Compose オーバーライド（`gemini-mcp-net-dev`・`WORKER_PREFIX=gemini-mcp-worker-dev`） |
| `manager.env.example` | `manager.env` のひな形（本番・開発共通、実体 `manager.env` は `.gitignore` 済み） |
| `.devcontainer/` | VS Code DevContainer 定義（`devcontainer.json`, `Dockerfile`） |
| `manager/` | manager サービス本体（`Dockerfile`, `package.json`, `src/*.mjs`） |
| `worker/` | 子コンテナイメージ定義（`Dockerfile`, `.dockerignore`, `start.sh`）とアプリひな形（`template/`） |
| `data/mounts/<PJ>/` | 対象プロジェクトの bind mount 先（ディレクトリ名がプロジェクト名 `<PJ>` になる） |
| `data/mcps/<PJ>/` | プロジェクト別 MCP アプリ（`/app` にマウント。初回のみ `worker/template/` から生成） |
| `data/runs/<PJ>/` | プロジェクト別の永続設定・認証情報・トークン・起動ログ（`/data` にマウント） |
| `docs/` | 本ドキュメント群 |
| `LICENSE` | MIT ライセンス |

## リクエストと起動のライフサイクル概要

1. **起動・監視（reconcile）**: `manager` は `data/mounts/` と `data/runs/` を監視（`fs.watch` + 定期スキャン `SCAN_INTERVAL_MS`）し、有効なプロジェクトごとに `data/runs/<PJ>/` と `data/mcps/<PJ>/` を準備します。
2. **イメージ自動ビルド**: `worker/Dockerfile`・`worker/start.sh`・`worker/template/package.json` の内容ハッシュ（`gemini-mcp.worker-build-hash`）が既存イメージと一致しない場合、`manager` が自動で worker イメージをビルドします。
3. **子コンテナ起動**: `manager` は `setting.json`・`credentials.json`・実行設定から `configHash` を計算し、ホスト非 root UID（`--user`）と `no-new-privileges:true` 付きで子コンテナを起動・再作成します。
4. **OAuth 認可と MCP 通信**:
   - クライアントは `/.well-known/oauth-protected-resource` / `/.well-known/oauth-authorization-server` を取得し、`/authorize` でパスワード認可（CSRF + PKCE S256 対応）、`/token` で Bearer トークンを取得します。
   - `/mcp` へのリクエストは `manager` が Host サブドメイン（既定）またはパスプレフィックスで対象コンテナに転送し、子コンテナの OAuth ゲートがトークンを検証した上で `127.0.0.1:8791` の SuperGateway（→ Desktop Commander）へプロキシします。
5. **終了処理**: `manager` が `SIGTERM` / `SIGINT` を受け取ると、トンネルと管理下の子コンテナをすべてグレースフル停止して終了します。
