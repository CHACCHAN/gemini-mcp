# セキュリティガイド

`gemini-mcp` のセキュリティモデル、信頼境界、リスクと緩和策、および外部公開前のチェックリストをまとめます。

## 信頼境界と権限モデル

```mermaid
flowchart TD
  Client["インターネット / Gemini"]
  Tunnel["Cloudflare Tunnel / Tailscale"]
  Manager["manager コンテナ\n(root / docker.sock = ホスト root 相当)"]
  Worker["worker コンテナ\n(非 root UID / no-new-privileges)\n/workspace = 対象プロジェクトのみ\n※ dockerSocket: true の場合は docker.sock アクセス可"]

  Client -- "HTTPS + OAuth 2.1 Bearer (/mcp)\nパスワード + CSRF + レート制限 (/authorize)" --> Tunnel
  Tunnel -- "ローカル HTTP (127.0.0.1:8080)" --> Manager
  Manager -- "Host・パス検証 / ヘッダ正規化 / トラバーサル遮断" --> Worker
```

- **manager**: DooD（Docker outside of Docker）で子コンテナを作成・管理するため、`/var/run/docker.sock` をマウントし `root` で動作します（本番では `no-new-privileges:true` を付与）。
- **worker**: イメージ既定の非 root ユーザー `worker`（`1000:1000`）または `WORKER_UID`/`WORKER_GID`・ホスト所有者に合わせた非 root UID（UID 0 は `config.mjs` / `settings.mjs` / `docker.mjs` の各層で拒否）で起動し、`--init` と `--security-opt no-new-privileges:true` を付与します。

## DooD / `docker.sock` 共有のリスクと制御

### リスク

Docker デーモンのソケット（`/var/run/docker.sock`）へアクセスできるプロセスは、任意のホストディレクトリをマウントした特権コンテナを起動できるため、**実質的にホストの root 相当の権限**を持ちます。

本プロジェクトでは、Desktop Commander から対象プロジェクトのコンテナビルドや `docker compose` を行えるようにするため、既定で `WORKER_DOCKER_SOCK=true`（子コンテナへ `docker.sock` マウント + ソケット GID の `--group-add`）としています。

### 制御方法（最小権限の原則）

- **プロジェクト単位で無効化（推奨）**: Docker 操作が不要なプロジェクトでは `data/runs/<PJ>/setting.json` に `"dockerSocket": false` を設定してください（`manager` が検知してソケット無しで子コンテナを再作成します）。
- **全体で既定を無効化**: `manager.env` で `WORKER_DOCKER_SOCK=false` とし、必要なプロジェクトだけ `setting.json` で `"dockerSocket": true` にできます。
- **リソース制限**: 暴走・フォークボム対策として `manager.env` で `WORKER_MEMORY`・`WORKER_CPUS`・`WORKER_PIDS_LIMIT` を設定できます。

### ネストした `docker compose` における bind mount パスの注意点

子コンテナ内からホストの `docker.sock` を使って `docker compose up` 等を実行する場合、コンテナ作成を行うのは**ホスト側の Docker デーモン**です。

- 子コンテナ内の相対パス（例: `./src:/app` → `/workspace/src`）はホスト側パスとして解決されるため、ホスト上に `/workspace/src` が存在しないと空ディレクトリがマウントされたり失敗したりします。
- コンテナ内での `docker build` や名前付きボリュームは問題なく動きますが、bind mount を使う compose ファイルを実行する場合はホスト側パスとの差異に注意してください。

## 認証・ネットワーク防御（OAuth / Proxy）

### リバースプロキシ（`manager/src/proxy.mjs`）

- 非 origin-form URL（`//evil.com`）やパストラバーサル（`..`, `%2e%2e`, `%00`, `\`）を `400` で拒否。
- `Connection` ヘッダで指定されたものを含む hop-by-hop ヘッダを除去。
- `x-real-ip` / `x-forwarded-for` を決定的に上書き（`cloudflare` モード時は `cf-connecting-ip`、それ以外は接続元 IP）し、クライアントによる IP 詐称（レート制限回避）を防止。
- 上流エラー（`502`）で内部コンテナ名やソケット詳細を外部に返却しない。

### OAuth 2.1 ゲート（`worker/template/src/auth-server.mjs`）

- **リダイレクト検証**: `/authorize` で `client_id` と `redirect_uri` を最優先検証（オープンリダイレクト防止、`userinfo` 付き URI 拒否）。`/token` でも `redirect_uri` の完全一致を必須化（RFC 6749 §4.1.3）。
- **PKCE**: `code_challenge` がある場合は `S256` のみ許可。環境変数 `GDM_REQUIRE_PKCE=true` で PKCE を必須化可能。
- **許可リダイレクト URI 制限**: `GDM_ALLOWED_REDIRECT_URIS` にカンマ区切りで許可リストを設定可能（未指定時は HTTPS およびループバック `localhost` / `*.localhost` / `127.0.0.1` / `[::1]` のみ許可）。
- **CSRF・クリックジャッキング対策**: `POST /authorize` にサーバー側ワンタイム CSRF トークン（`clientId`・`redirectUri`・`state` へバインド、TTL 15 分）+ `SameSite=Lax` クッキー（存在時は一致検証）、`Sec-Fetch-Site: cross-site` 遮断、`Origin` ヘッダ検証、`X-Frame-Options: DENY`、CSP（`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`）、`Referrer-Policy: same-origin`、`X-Content-Type-Options: nosniff` を適用。
- **ブルートフォース対策**: `/authorize`・`/token`・`/revoke` の認証失敗を IP 単位・全体単位でレート制限（15 分ウィンドウ）。
- **秘密情報の保護**:
  - `data/runs/<PJ>/`・`state/`・`logs/` は `0o700`、`setting.json`・`connect.yaml`・`state/credentials.json`・`state/tokens.json`・ログファイルは `0o600` で保護。子コンテナの `/data` には `state/` のみをマウントし、ログや設定ファイルとの分離を維持。
  - `state/tokens.json` にはトークンの SHA-256 ハッシュのみ保存。リフレッシュトークンは使用ごとに回転（ローテーション）し、RFC 7009 `/revoke` による即時失効にも対応。
  - Tailscale の認証キーはコマンドライン引数ではなく `0o600` 一時ファイル経由（`--auth-key=file:`）で渡し、`/proc/<pid>/cmdline` からの漏洩を防止。

## 公開前チェックリスト

- [ ] `manager.env` と `compose.yaml` が `.gitignore` で除外されており、トークンやローカルパスがリポジトリにコミットされていないこと。
- [ ] `compose.yaml` の `ports` を不要に `0.0.0.0:8080` で公開していないこと（ローカル確認のみ `127.0.0.1:8080:8080`）。
- [ ] Docker 操作が不要なプロジェクトで `setting.json` の `"dockerSocket": false`（または `WORKER_DOCKER_SOCK=false`）を設定していること。
- [ ] 外部公開時は `PUBLISH_MODE=cloudflare` + `ROUTING_MODE=subdomain`（単一 Tunnel にプロジェクト別 `<PJ>.<PUBLIC_HOSTNAME>` を登録、または任意で `*.<PUBLIC_HOSTNAME>`）あるいは `tailscale` + `ROUTING_MODE=path` で HTTPS 終端されていること。
- [ ] Tailscale を使わない場合、`compose.yaml` から `cap_add: [NET_ADMIN]` と `devices: [/dev/net/tun:/dev/net/tun]` を削除していること。
- [ ] 必要に応じて `WORKER_MEMORY`・`WORKER_CPUS`・`WORKER_PIDS_LIMIT` を設定し、強固なパスワード（自動生成値のまま推奨）を使用していること。
- [ ] より厳格な運用が必要な場合、`GDM_REQUIRE_PKCE=true` や `GDM_ALLOWED_REDIRECT_URIS` の設定を検討すること。
