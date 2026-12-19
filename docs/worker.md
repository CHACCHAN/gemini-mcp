# Worker (`worker/`) ドキュメント

`worker/` には、プロジェクトごとに起動される子コンテナ（worker）のイメージ定義・起動スクリプト・MCP アプリの初期テンプレートが収められています。

```
worker/
├── Dockerfile              # 子コンテナイメージ定義（非 root + Dev/Docker CLI + 既定依存事前インストール）
├── .dockerignore           # ビルドコンテキストのホワイトリスト（start.sh と template/package.json のみ）
├── start.sh                # コンテナエントリポイント（非 root 安全・依存チェック・exec node）
└── template/               # 初回のみ data/mcps/<PJ>/ にコピーされる MCP アプリテンプレート
    ├── package.json        # 既定依存（supergateway, @wonderwhy-er/desktop-commander）
    ├── README.md           # data/mcps/<PJ>/ 向けの簡易ガイド
    └── src/
        ├── index.mjs       # SuperGateway + OAuth ゲートのスーパーバイザ
        └── auth-server.mjs # ゼロ依存 OAuth 2.1 / PKCE / RFC 9728 / RFC 8414 / RFC 7009 ゲート
```

関連ドキュメント: [全体目次](./README.md) / [Manager](./manager.md) / [Data](./data.md) / [Security](./security.md)

---

## 1. コンテナ構成（`worker/Dockerfile` & `worker/.dockerignore`）

### ビルドコンテキストと自動再ビルド

- manager はビルドコンテキスト `worker/`・Dockerfile `worker/Dockerfile` で `WORKER_IMAGE`（既定 `gemini-mcp-worker:latest`）を自動ビルドします。
- `worker/.dockerignore` はホワイトリスト方式（`*` のあとに `!start.sh` と `!template/package.json` のみ許可）を採用し、実行時に bind mount される `template/src/` 等をビルドコンテキストから除外しています。
- manager は `worker/Dockerfile`・`worker/start.sh`・`worker/template/package.json` のハッシュ（ラベル `gemini-mcp.worker-build-hash`）を比較し、差分があれば自動的にイメージを再ビルドします。

### ベースイメージとマルチステージ構成

| ビルド引数 (`ARG`) | 既定値 | 用途 |
| --- | --- | --- |
| `NODE_IMAGE` | `node:22-bookworm-slim` | `/usr/local`（Node.js 22 / npm）をコピー |
| `DOCKER_CLI_IMAGE` | `docker:cli` | `/usr/local/bin/docker` および `/usr/local/libexec/docker/cli-plugins/docker-compose` をコピー |
| `YQ_IMAGE` | `mikefarah/yq:4` | `/usr/bin/yq` を `/usr/local/bin/yq` にコピー |
| `BASE_IMAGE` | `debian:13-slim` | 最終実行ステージ |

### 同梱 CLI パッケージ

最終ステージでは `--no-install-recommends` で以下をインストールし、`/var/lib/apt/lists/*` を削除しています。

- `ca-certificates`（HTTPS / TLS 検証）
- `python3`
- `curl`, `jq`, `ripgrep` (`rg`), `less`, `unzip`, `procps`
- `git`, `openssh-client`
- `yq`（Go 製 `mikefarah/yq:4` — `yq` ステージから `/usr/local/bin/yq` にコピー）
- Docker CLI (`docker`, `docker compose` プラグイン — `docker:cli` ステージからコピー)
- DevContainer CLI (`devcontainer` — `@devcontainers/cli` を `/usr/local/bin/devcontainer` にグローバルインストール)

また、ビルド時に `git config --system --add safe.directory '*'` を実行して `/etc/gitconfig` に書き込んでいるため、既定の `worker`（UID `1000`）だけでなく任意の `--user <hostUid>`（`HOME=/tmp/worker-home`）で実行された場合でも、`/workspace` やサブモジュール・worktree で `dubious ownership` エラーになりません。

### 非 root ユーザーと権限設計

- UID `1000` / GID `1000`・ホーム `/home/worker`・シェル `/bin/bash` の非 root ユーザー `worker` を作成し、`USER worker` で実行します。
- 実際のコンテナ起動時は manager が `--user <uid>:<gid>`（ホスト側 UID/GID または既定 `1000:1000`、UID `0` は拒否）および `dockerSocket: true` 時の `--group-add <docker.sock の GID>` を付与します。
- `/opt/worker` 配下は `chmod -R a+rX /opt/worker`、`/usr/local` 配下のグローバルツールも含めて全非 root ユーザーから読み取り・実行可能にしています。

### 依存関係の事前インストールと環境変数

- `worker/template/package.json` を `/opt/worker/package.json` にコピーし、`npm install --omit=dev --no-audit --no-fund && npm cache clean --force` で `/opt/worker/node_modules` に事前インストールします。
- `COPY start.sh /opt/worker/start.sh` + `RUN chmod 755 /opt/worker/start.sh`（レガシー Docker ビルダー互換）を `npm install` レイヤーの後に配置することで、`start.sh` 修正時に npm キャッシュが無効化されないようにしています。
- イメージ既定の環境変数:
  - `NODE_PATH=/opt/worker/node_modules`
  - `GDM_PREINSTALLED_NODE_MODULES=/opt/worker/node_modules`
  - `HOME=/home/worker`
  - `npm_config_cache=/tmp/.npm`

### マウントポイント・`WORKDIR`・`HEALTHCHECK`

- 実行時マウント: `/workspace`（対象プロジェクト `data/mounts/<PJ>`）、`/app`（MCP アプリ `data/mcps/<PJ>`）、`/data`（認証情報・トークン `data/runs/<PJ>/state` のみ）。
- `WORKDIR /workspace`、`ENTRYPOINT ["/opt/worker/start.sh"]`。
- `HEALTHCHECK`（`--interval=30s --timeout=5s --start-period=30s --retries=3`）: Node.js 組み込み `fetch` + `AbortSignal.timeout(4000)` で `http://127.0.0.1:${GDM_AUTH_PORT:-8790}/healthz` を検証します（`curl` 非依存）。

---

## 2. 起動シーケンス（`worker/start.sh`）

`worker/start.sh` は `#!/usr/bin/env bash` + `set -euo pipefail` で動作し、任意の非 root UID で安全に起動できるように設計されています（`chown` は行いません）。

1. **書き込み可能な `HOME` の保証**:
   - `$HOME` が未設定・非存在・書き込み不可の場合（例: イメージ内の `/home/worker` と異なるホスト UID で `--user` 起動された場合）、`HOME=/tmp/worker-home` を作成・エクスポートします。
   - `npm_config_cache` も未設定なら `/tmp/.npm` にフォールバックします。
2. **依存関係の判定とインストール（`/workspace` の cwd を維持）**:
   - `/app/package.json` が存在し、`/app/node_modules` が未作成で、かつ `cmp -s /app/package.json /opt/worker/package.json` が一致する場合は `npm install` をスキップし、`/opt/worker/node_modules` をそのまま使用します（初回起動を高速化）。
   - それ以外（ユーザーが `data/mcps/<PJ>/package.json` を編集した、または既に `/app/node_modules` が存在する）場合は `/app/package.json` の `sha256sum` を計算し、`/app/node_modules/.pkg-sha256` と不一致のときのみサブシェル `(cd /app && npm install --omit=dev --no-audit --no-fund)` を実行し、完了後にマーカーを書き込みます。サブシェルで実行するため、親シェルの作業ディレクトリは `/workspace` のまま保たれます。
3. **エントリポイント検証と `exec`**:
   - `/app/src/index.mjs` の存在を確認し（無ければエラー終了）、`exec node /app/src/index.mjs` でプロセスを置き換えてシグナルを直接受け取れるようにします（manager が `--init` で PID 1 に tini を配置します）。

---

## 3. テンプレートアプリ（`worker/template/`）

### 内部データフロー

```mermaid
flowchart LR
  Proxy["manager proxy"]
  Auth["auth-server.mjs\n(:8790, 0.0.0.0)"]
  SG["SuperGateway\n(:8791, 127.0.0.1)"]
  DC["Desktop Commander\n(cwd: /workspace)"]

  Proxy --> Auth
  Auth -- "Bearer 認証・SSE 境界 keep-alive" --> SG
  SG -- "stdio (Streamable HTTP --stateful)" --> DC
```

### 3.1 `worker/template/package.json`

既定の依存関係は検証済みセマンティックバージョン範囲で固定されています（`"license": "MIT"`, `"type": "module"`）:

- `@wonderwhy-er/desktop-commander`: `^0.3.7`（エントリ: `dist/index.js`）
- `supergateway`: `^4.5.0`（エントリ: `dist/index.js`）

### 3.2 `worker/template/src/index.mjs`（プロセススーパーバイザ）

SuperGateway と `auth-server.mjs` の 2 プロセスを管理します。

- **依存モジュールのフォールバック解決**:
  1. `/app/node_modules`（プロジェクト固有のカスタム依存を最優先）
  2. `GDM_PREINSTALLED_NODE_MODULES`（既定 `/opt/worker/node_modules`）
  3. `NODE_PATH` に含まれるディレクトリ
  のいずれから `supergateway/dist/index.js` と `@wonderwhy-er/desktop-commander/dist/index.js` を探索します。
- **起動引数と設定値検証**:
  - `GDM_GATEWAY_PORT`（1〜65535 の整数、既定 `8791`）と `GDM_SESSION_TIMEOUT`（正の整数、既定 `14400000` ms = 4 時間）を検証します。
  - SuperGateway への `--stdio` 引数はシングルクォートを安全にエスケープし、`--outputTransport streamableHttp --host 127.0.0.1 --streamableHttpPath /mcp --stateful --healthEndpoint /healthz` で起動します。
  - 作業ディレクトリは `GDM_WORKSPACE_DIR` 未指定時、`/workspace` が存在すれば `/workspace`、無ければ `process.cwd()` を使います。
- **指数バックオフ再起動**:
  - 子プロセス終了時に終了コードまたはシグナルをログ出力し、初期待機 `1s` から上限 `30s` まで指数バックオフで再起動します。
  - 子プロセスが `30s` 以上安定稼働していた場合、待機時間は `1s` にリセットされます。
- **グレースフルシャットダウン**:
  - `SIGINT` / `SIGTERM` を受信すると `shuttingDown` フラグを立てて再起動ループと待機タイマーを即時キャンセルし、全子プロセスへ `SIGTERM` を送信します。
  - 最大 `4s`（manager 側の `docker stop -t 5` より短い猶予）待機し、未終了プロセスが残っていれば `SIGKILL` へエスカレーションして確実に終了します。

### 3.3 `worker/template/src/auth-server.mjs`（OAuth 2.1 ゲート）

Node.js 標準モジュールのみ（外部依存ゼロ）で実装された OAuth 2.1 認可サーバー兼リバースプロキシです。サブドメイン方式（`https://<PJ>.mcp.example.com` / `http://<PJ>.localhost:8080`）とパス方式（`https://mcp.example.com/<PJ>`）の両方を単一コードでサポートします。

#### エンドポイント一覧

| パス | メソッド | 役割 |
| --- | --- | --- |
| `/mcp`, `/mcp/*` | 任意 | Bearer トークン検証後、`127.0.0.1:${GDM_GATEWAY_PORT}` へプロキシ。未認証・失効時は RFC 9728 の `WWW-Authenticate`（`resource_metadata` 含む）付き `401` |
| `/authorize` | `GET`, `POST` | パスワード認可画面（`connect.yaml` の `password` を入力）の表示と認可コード発行（CSRF 保護・レート制限付き） |
| `/token` | `POST` | `authorization_code`（PKCE `S256` 検証・`redirect_uri` 完全一致必須）および `refresh_token`（回転式）のトークン発行 |
| `/revoke` | `POST` | RFC 7009 トークン失効（クライアント認証必須、access / refresh 両対応） |
| `/.well-known/oauth-protected-resource` (`+ /mcp`) | `GET`, `HEAD`, `OPTIONS` | RFC 9728 Protected Resource Metadata（CORS 許可） |
| `/.well-known/oauth-authorization-server` (`+ /mcp`), `/.well-known/openid-configuration` | `GET`, `HEAD`, `OPTIONS` | RFC 8414 Authorization Server Metadata（`revocation_endpoint` 含む、CORS 許可） |
| `/healthz` | `GET`, `HEAD` | `127.0.0.1:${GDM_GATEWAY_PORT}/healthz` への 1.5s タイムアウト疎通確認（正常 `200` / 不通 `503`） |
| `/` | `GET` | 接続先案内テキスト（`${DISPLAY_NAME}: MCP endpoint is /mcp`） |

#### セキュリティ仕様

- **OAuth 2.1 / RFC 6749 / PKCE**:
  - `authorizeRequestProblem()` は RFC 6749 §4.1.2.1 に従い、リダイレクト系エラーを返す前に必ず `client_id` と `redirect_uri` を検証し、オープンリダイレクトを防止します。
  - `redirect_uri` はフラグメント（`#`）および userinfo（`user:pass@`）を禁止し、`GDM_ALLOWED_REDIRECT_URIS` 未指定時は `https:` またはループバック（`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`）の `http:` のみ許可します。
  - `/token` の `authorization_code` 交換時は `redirect_uri` の完全一致を必須とし（RFC 6749 §4.1.3）、認可コードは失敗時も含め単一使用で即時削除します。
  - PKCE は `S256` のみサポート（`code_challenge` 形式検証あり、`code_challenge_method` 単独指定は拒否）。`GDM_REQUIRE_PKCE=true` で必須化できます。
  - すべてのシークレット・パスワード・トークン比較は SHA-256 ダイジェスト経由の `crypto.timingSafeEqual` で定数時間比較します。
- **CSRF 保護・レスポンスヘッダ**:
  - `GET /authorize` でサーバー側インメモリ `csrfTokens`（最大 500 件、TTL 900 秒、`client_id` / `redirect_uri` / `state` に紐付け）にトークンを発行し、隠しフィールド `csrf_token` と `gdm_csrf` クッキー（`HttpOnly; SameSite=Lax; Max-Age=900`、HTTPS 時は `Secure`、`Path` はサブドメイン時 `/authorize`・パス方式時 `/<PJ>/authorize`）を返します。
  - `POST /authorize` ではパスワード検証や失敗カウント加算の**前**に `Sec-Fetch-Site: cross-site`・`Origin`・サーバー側 `csrfTokens`（およびクッキー送信時の一致）を検証し、不正時は理由コード付きログを出して `403` を返します（WebView 等のクッキー非送信環境でもサーバー側トークンとオリジン検証が通れば認可可能です）。
  - 認可画面に `X-Frame-Options: DENY`・`Content-Security-Policy`（`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'` — OAuth 2.0 の多段コールバックリダイレクトを Chromium が遮断しないよう `form-action` は未指定）・`Referrer-Policy: same-origin`、全レスポンスに `X-Content-Type-Options: nosniff` を付与します。
- **レート制限・入力防御**:
  - 信頼するクライアント IP は manager の `proxy.mjs` が上書き設定する `X-Real-IP` → `X-Forwarded-For` → `socket.remoteAddress`（`::ffff:` 正規化）の順で取得します。
  - `/authorize` は 15 分間に IP あたり 5 回・全体 20 回で `429`、`/token`・`/revoke` のクライアント認証失敗は IP あたり 20 回・全体 100 回で `429`（`Retry-After: 60`）を返します。期限切れエントリは定期的に掃除され、キー数・認可コード数・トークン数はいずれも上限 `1000` でバウンドされます。
  - プロトコル相対 URL（`//...`）や NUL バイトを含むリクエストは `400`、64KB 超のフォーム/JSON ボディは `413`、不正な Basic 認証ヘッダは `401` で安全に処理します。
- **トークン永続化と認証情報リロード**:
  - アクセストークンは有効期限の残り半分を切って使用されると自動延長（スライディング更新）され、期限切れ直後でも最大 `min(300, ACCESS_TTL)` 秒のグレース期間を許容して長時間会話の中断を防ぎます。
  - `tokens.json` には SHA-256 ハッシュのみを保存し、一時ファイル作成（`0o600`、`root` 実行時のみ `chownSync`）→ `renameSync` で原子的に書き込みます。非 root 実行時は `chownSync` をスキップするため `EPERM` を起こしません。
  - `GDM_DATA_DIR` ディレクトリをデバウンス監視（100ms）しているため、manager による `credentials.json` の原子的置換（`renameSync`）でも確実に再読み込みされます。
- **プロキシと SSE 境界キープアライブ**:
  - SuperGateway 向けに `http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64, maxFreeSockets: 16 })` を再利用します。
  - 静的ホップバイホップヘッダに加え、RFC 7230 に従い `Connection` ヘッダで列挙されたヘッダもリクエスト・レスポンス双方から除去します。
  - `text/event-stream` レスポンスには `Cache-Control: no-cache, no-transform` と `X-Accel-Buffering: no` を付与し、アイドル時に `: keepalive\n\n` を送信します。直近 4 バイトの末尾を監視し、**イベント境界（`\n\n` または `\r\n\r\n`）かつバックプレッシャなし（`!res.writableNeedDrain`）のときのみ**送信するため、チャンク分割された JSON-RPC フレームの途中にコメントが混入しません。

#### 環境変数リファレンス（`GDM_*`）

| 環境変数 | 既定値 | 説明 |
| --- | --- | --- |
| `GDM_DATA_DIR` | （必須） | `credentials.json` / `tokens.json` の格納ディレクトリ（子コンテナでは `/data`） |
| `GDM_AUTH_PORT` | `8790` | OAuth ゲートの待ち受けポート（1〜65535） |
| `GDM_GATEWAY_PORT` | `8791` | ローカル SuperGateway の待ち受けポート（1〜65535） |
| `GDM_LISTEN_HOST` | `127.0.0.1` | 待ち受けアドレス（子コンテナでは manager が `0.0.0.0` を設定） |
| `GDM_PUBLIC_URL` | （未設定時はリクエストから推定） | 公開ベース URL（例: `https://<PJ>.mcp.example.com`、`http://<PJ>.localhost:8080`、またはパス方式の `https://mcp.example.com/<PJ>`） |
| `GDM_DISPLAY_NAME` | `Desktop Commander` | 認可画面タイトルおよび RFC 9728 `resource_name`（最大 80 文字） |
| `GDM_SESSION_TIMEOUT` | `14400000` | SuperGateway の MCP セッションアイドルタイムアウト（ms、`src/index.mjs` で使用） |
| `GDM_ACCESS_TOKEN_TTL` | `3600` | アクセストークンの有効期間（秒、使用中は自動延長） |
| `GDM_REFRESH_TOKEN_TTL` | `2592000` | リフレッシュトークンの有効期間（秒、既定 30 日） |
| `GDM_SSE_KEEPALIVE_MS` | `10000` | SSE アイドルキープアライブ間隔（ms、`1000`〜`60000` にクランプ） |
| `GDM_ALLOWED_REDIRECT_URIS` | （空） | 許可する `redirect_uri` のカンマ区切り完全一致リスト |
| `GDM_REQUIRE_PKCE` | `false` | `true` または `1` を指定すると `/authorize` で PKCE (`S256`) を必須化 |
| `GDM_PREINSTALLED_NODE_MODULES` | `/opt/worker/node_modules` | 事前インストール済み依存モジュールの探索パス（`src/index.mjs`・`start.sh`） |
| `GDM_WORKSPACE_DIR` | `/workspace`（無ければ cwd） | 子プロセスの作業ディレクトリ上書き用（`src/index.mjs`） |

---

## 4. プロジェクト別の MCP カスタマイズ（`data/mcps/<PJ>/`）

manager が新しいプロジェクトディレクトリを `data/mounts/<PJ>` に検出すると、初回のみ `worker/template/` の内容が `data/mcps/<PJ>/` にコピーされます。以後、manager はこのディレクトリを上書きしないため、プロジェクト単位で自由にカスタマイズできます。

### パッケージの追加やバージョン変更

1. `data/mcps/<PJ>/package.json` を編集して依存パッケージを追加・変更します。
2. 子コンテナを再起動します:
   ```sh
   docker restart gemini-mcp-worker-<PJ>
   ```
   （`WORKER_PREFIX` を変更している場合は `${WORKER_PREFIX}-<PJ>`）
3. 起動時に `worker/start.sh` が `/opt/worker/package.json` との差分および `.pkg-sha256` の不一致を検出し、`/app/node_modules` に自動インストールします。
4. `src/index.mjs` は `/app/node_modules` を `/opt/worker/node_modules` より優先して読み込むため、カスタム依存が即座に有効になります。

### Desktop Commander 以外の MCP サーバーへの差し替え

- `data/mcps/<PJ>/package.json` に対象の MCP サーバーパッケージを追加し、`data/mcps/<PJ>/src/index.mjs` の `supervise('supergateway', ...)` に渡す `--stdio` コマンドを書き換えて再起動してください。
- OAuth 2.1 ゲート（`src/auth-server.mjs`）と manager 側のルーティング・認証情報管理はそのまま流用できます。
- 既定テンプレートに戻したい場合は、対象プロジェクトのコンテナ停止後に `data/mcps/<PJ>/` を削除して manager の reconcile を待つ（または再起動する）と `worker/template/` から再生成されます。
