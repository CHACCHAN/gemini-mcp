# `manager/` ガイド

`manager/` は、`data/mounts/` 配下のプロジェクトを監視し、プロジェクトごとの MCP 子コンテナ（worker）を DooD（Docker-out-of-Docker）で起動・更新・停止するとともに、リバースプロキシと外部公開トンネル（Cloudflare Tunnel / Tailscale）を一元管理するゼロ依存の Node.js 22+ サービスです。

関連ドキュメント: [ドキュメント目次](./README.md) / [worker ガイド](./worker.md) / [data ガイド](./data.md) / [デプロイ・Compose](./deployment.md) / [セキュリティ](./security.md)

---

## ファイル構成と責務

| ファイル | 責務と主要ロジック |
| --- | --- |
| `manager/Dockerfile` | 本番 manager 用イメージ。`debian:13-slim` に `ca-certificates`・`iptables` を導入し、マルチステージで `node` バイナリ（依存なしのため `/usr/local/bin/node` のみ）、`docker` CLI（+ `buildx` プラグイン）、`cloudflared`、`tailscale` / `tailscaled` をコピー。`docker.sock` 操作のため root で `node manager/src/index.mjs` を起動（`ARG` でベース・ツールイメージタグを差し替え可能）。 |
| `manager/package.json` | ESM（`"type": "module"`）、`engines.node >= 22`、ランタイム依存ゼロ（`MIT` ライセンス）。`start`（`node src/index.mjs`）と全ファイル構文検証用 `check` スクリプトを定義。 |
| `manager/src/index.mjs` | エントリポイント。ディレクトリ初期化、プロキシ起動、`reconcile` ループ（定期スキャン + `fs.watch` デバウンス）、ログストリーム管理、トンネル起動、`SIGINT`/`SIGTERM`/`uncaughtException` 時のグレースフルシャットダウンを担当。 |
| `manager/src/config.mjs` | 環境変数の読み込み・型/範囲バリデーション、ディレクトリパス解決（`data/{mounts,mcps,runs}`・`worker/`・`worker/template/`）、プロジェクト名検証（`isValidProjectName`）、公開 URL 生成（`publicBaseFor`）。 |
| `manager/src/settings.mjs` | `data/mounts/` からのプロジェクト一覧取得（`listProjects`）、非 root 実行所有者解決（`resolveWorkerOwner`）、`setting.json` / `credentials.json` / `connect.yaml` の原子的 `0o600` 書き込み、`data/mcps/<PJ>/` のテンプレート初期化、`configHash` 計算。 |
| `manager/src/docker.mjs` | `docker` CLI ラッパー（タイムアウト付き `execFile`）、`selfInspect` によるコンテナ内パス → ホストパス逆引き（DooD）、`workerBuildHash` による worker イメージ自動ビルド判定、`listManaged`・`startWorker`（`buildWorkerRunArgs`）・`stopWorker`・`streamWorkerLogs`。 |
| `manager/src/proxy.mjs` | `subdomain`（既定）および `path` フォールバック対応の HTTP リバースプロキシ。ヘッダ正規化、パス検証、SSE 長時間ストリーム対応、専用 keep-alive `http.Agent`、502 エラー秘匿。 |
| `manager/src/tunnel.mjs` | `cloudflared` / `tailscaled` / `tailscale` プロセス管理。最小サニタイズ環境変数、一時ファイル経由の Tailscale 認証キー渡し、指数バックオフ再起動、`AbortController` ベースのクリーン停止（`stop()`）。 |

---

## 環境変数リファレンス

設定値は主にルート直下の `manager.env`（`manager.env.example` をコピー）または `compose.yaml`（`compose.yaml.example` をコピー）から渡します。不正な値が指定された場合は警告ログを出力し、安全な既定値へフォールバックします。

| 環境変数 | デフォルト値 | 制約・バリデーション | 用途 |
| --- | --- | --- | --- |
| `GEMINI_MCP_ROOT` | `/gemini-mcp` | 文字列パス | リポジトリルート。配下の `data/{mounts,mcps,runs}`・`manager`・`worker` を解決。 |
| `PUBLISH_MODE` | `none` | カンマ区切り（`none` / `cloudflare` / `tailscale`、大文字小文字無視）。未知の値は警告して無視。 | 外部公開トンネルの有効化。複数同時指定可。 |
| `ROUTING_MODE` | `subdomain` | `subdomain` または `path` | ルーティング方式。`tailscale` と `subdomain` の併用時は `ROUTING_MODE=path` 推奨の警告を出力。 |
| `PUBLIC_HOSTNAME` | `""`（空） | スキーム・末尾スラッシュ除去、小文字化 | 公開ホスト名。空のときはローカル確認用 URL（`http://<PJ>.localhost:<PROXY_PORT>` または `http://localhost:<PROXY_PORT>/<PJ>`）。 |
| `PROXY_PORT` | `8080` | `1..65535` の整数 | manager リバースプロキシの待ち受けポート（`0.0.0.0`）。 |
| `CLOUDFLARE_TUNNEL_TOKEN` | `""` | 文字列 | `PUBLISH_MODE` に `cloudflare` を含むときの `cloudflared` トークン（子プロセスへは `TUNNEL_TOKEN` 環境変数として渡す）。 |
| `TAILSCALE_AUTH_KEY` | `""` | 文字列 | `PUBLISH_MODE` に `tailscale` を含むときの Tailscale 認証キー。 |
| `TAILSCALE_FUNNEL` | `false` | `'true'` のみ有効 | `true` なら `tailscale funnel --bg`（インターネット公開）、それ以外は `tailscale serve --bg`（tailnet 内限定）。 |
| `TAILSCALE_HOSTNAME` | `gemini-mcp` | `^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$` | `tailscale up --hostname=` に渡すノード名。 |
| `WORKER_IMAGE` | `gemini-mcp-worker:latest` | 空不可 | worker コンテナに使う Docker イメージ名。 |
| `WORKER_PREFIX` | `gemini-mcp-worker` | `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,40}$` | worker コンテナ名（`${WORKER_PREFIX}-<PJ>`）と管理ラベル `gemini-mcp.manager` のスコープ（同一ホスト複数インスタンス分離時に変更）。 |
| `WORKER_PORT` | `8790` | `1..65535` の整数 | worker 内 OAuth ゲートの待ち受けポート（`GDM_AUTH_PORT`）。 |
| `WORKER_DOCKER_SOCK` | `true` | `'false'`（大文字小文字無視）で無効、それ以外は有効 | プロジェクトの `setting.json` 生成時に書き込む `dockerSocket` の既定値。 |
| `WORKER_UID` | 未設定（自動） | `1..2147483647` の非 root 整数（`0` は拒否） | worker コンテナの実行 UID。未設定時はホストディレクトリの非 root 所有者 UID、それも root なら `1000`。 |
| `WORKER_GID` | 未設定（自動） | `1..2147483647` の非 root 整数（`0` は拒否） | worker コンテナの実行 GID。未設定時はホストディレクトリの非 root 所有者 GID、それも root なら `1000`。 |
| `WORKER_MEMORY` | `""`（無制限） | `^[0-9][0-9a-zA-Z.]*$` | 設定時のみ `docker run --memory` を付与（例: `1g`）。 |
| `WORKER_CPUS` | `""`（無制限） | `^[0-9][0-9a-zA-Z.]*$` | 設定時のみ `docker run --cpus` を付与（例: `2`）。 |
| `WORKER_PIDS_LIMIT` | `""`（無制限） | `^[1-9][0-9]*$` | 設定時のみ `docker run --pids-limit` を付与（例: `256`）。 |
| `GEMINI_MCP_NETWORK` | `""`（自動） | 文字列 | worker を接続する Docker ネットワーク名の上書き。未設定時は manager 自身の接続ネットワークを使用。 |
| `SCAN_INTERVAL_MS` | `15000` | `1000..86400000` の整数 | 定期 `reconcile` 間隔（ミリ秒）。 |
| `DOCKER_TIMEOUT_MS` | `30000` | `1000..600000` の整数 | `docker` CLI コマンド実行タイムアウト（ミリ秒、イメージビルドは除く）。 |
| `STOP_TIMEOUT_SEC` | `5` | `1..60` の整数 | `docker stop -t` のグレースフル停止待機秒数。 |
| `LOG_MAX_SIZE_MB` | `10` | `1..1024` の整数 | `data/runs/<PJ>/logs/` における 1 ログファイルあたりのローテーション上限サイズ（MiB）。 |
| `LOG_MAX_FILES` | `5` | `1..100` の整数 | `data/runs/<PJ>/logs/` に保持するログファイル世代数の上限（超過分は古い順に自動削除）。 |
| `TZ` | コンテナ既定 | タイムゾーン文字列（例: `Asia/Tokyo`） | `logs/YYYY-MM-DD-HH-MM.log` の時刻と、worker コンテナへの `-e TZ=` 引き継ぎに使用。 |

### プロジェクト名制約（`isValidProjectName`）

- **`ROUTING_MODE=subdomain`（既定）**: 単一 DNS ラベルの小文字英数字とハイフンのみ許可（`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`）。大文字・`_`・`.`・先頭/末尾 `-` は不可。
- **`ROUTING_MODE=path`**: `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`。
- **共通制約**:
  - 予約名 `healthz`・`tailscale`・`www`（大文字小文字無視）は拒否（`/healthz`、`data/runs/tailscale` との衝突を防止）。
  - コンテナ名 `${WORKER_PREFIX}-<PJ>` が 63 文字以内であること（Docker 内部 DNS のラベル長制限）。

---

## Reconcile ループ・設定ハッシュ・自動ビルド

### 1. トリガーと排他制御（`src/index.mjs`）

- 起動時に `data/` 配下を作成しホスト所有者へ `chown` したうえで、初回 `ensureWorkerImage()` と `reconcile()` を実行します。
- 以降は以下 2 系統で `reconcile()` を起動します。
  - **定期スキャン**: `SCAN_INTERVAL_MS`（既定 15 秒）ごとの `setInterval`（`.unref()`）。
  - **ファイル監視（500ms デバウンス）**:
    - `data/mounts/` の変更。
    - `data/runs/`（`recursive: true`）のうち `setting.json` と `state/credentials.json` の変更のみを対象とし、`logs/` / `tokens.json` / `connect.yaml` / `tailscale/*` 更新による無駄な再スキャンを抑制します。
- 実行中の `reconcilePromise` がある間に新しいトリガーが来た場合は `reconcilePending = true` を立て、完了直後に 1 回だけ再実行します（イベントの取りこぼしと多重実行の両方を防止）。

### 2. Reconcile 処理フローと耐障害性

1. `listProjects()` で `data/mounts/` の有効なプロジェクトを列挙し、`listManaged()` で自 manager 配下の既存コンテナを取得します。
   - `listManaged()` は Docker Go テンプレート（`--format '{{.Names}}\t...'`）を使い、ラベル値内のカンマによるパース破損を防ぎます。
   - `gemini-mcp.manager=${WORKER_PREFIX}` ラベル（未付与のレガシーコンテナは名前プレフィックス `${WORKER_PREFIX}-`）で絞り込むため、同一ホスト上で本番・開発 manager を併存させても互いの worker を停止しません。
   - Docker デーモン一時障害時は空配列を返さず例外送出して reconcile を中断し、稼働中の `proxyState.workers` ルーティングを維持します。
2. 各プロジェクトに対して `ensureProject(name)` を実行します。
   - `setting.json` は `ENOENT` のときのみ自動生成します。編集途中の JSON 構文エラーなどは `readJsonStrict()` が例外を投げ、設定ファイルを上書き破壊せず `erroredProjects` に記録して**既存の稼働中コンテナとプロキシ経路を維持**します。
   - `setting.json`・`state/credentials.json`・`connect.yaml` はすべて一時ファイル作成 → `chmod 0o600` → `chown` → `renameSync` で原子的に書き込みます。`connect.yaml` の値は `JSON.stringify` で YAML 1.2 安全にクォートされます。旧フラット配置（`runs/<PJ>/{credentials.json,tokens.json,*.log}`）がある場合は起動時に `state/`・`logs/` へ自動移行します。
   - `data/mcps/<PJ>/` が未作成のときのみ `worker/template/` を一時ディレクトリへコピー・所有者変更してから `renameSync` で原子的に配置します（シンボリックリンク先への `chown` はスキップ）。
   - `enabled: false` または `data/mounts/<PJ>` が削除されたプロジェクトのコンテナ、および重複コンテナは `Promise.allSettled` で並列停止します。
3. 新規作成・再作成が必要なプロジェクトが 1 つ以上ある場合のみ、バッチあたり 1 回だけ `ensureWorkerImage()` を実行します。
4. 既存コンテナが稼働中かつ `configHash` 一致で、かつログストリームが生存（`isAlive()`）していれば `docker inspect` を省略し、不要なプロセス起動を削減します。

### 3. 設定ハッシュ（`configHash`）による再作成判定

`settings.mjs` の `configHash()` は以下の正規化 JSON の SHA-256（先頭 12 桁）を算出し、コンテナの `gemini-mcp.config-hash` ラベルと比較します。不一致の場合は旧コンテナをグレースフル停止・削除して再作成します。

- `displayName`, `enabled`, `dockerSocket`
- `clientId`, `clientSecret`, `password`
- `routingMode`, `publicBase`
- `workerOwner`（`${uid}:${gid}`）
- `workerPort`, `workerImage`, `tz`
- `workerMemory`, `workerCpus`, `workerPidsLimit`
- `dataLayout`（`'v2-state'` — `state/` 分離マウントへの自動再作成を保証）

### 4. worker イメージ自動ビルド判定（`workerBuildHash`）

`docker.mjs` の `workerBuildHash()` は、ビルドコンテキスト `worker/` 配下の以下 3 ファイルの内容から SHA-256（先頭 16 桁）を算出します。

1. `worker/Dockerfile`
2. `worker/start.sh`
3. `worker/template/package.json`

`ensureWorkerImage()` は `docker image inspect` で `WORKER_IMAGE` の `gemini-mcp.worker-build-hash` ラベルを確認し、イメージ未存在またはハッシュ不一致のときのみ `docker build --label gemini-mcp.worker-build-hash=<hash> -t <WORKER_IMAGE> -f worker/Dockerfile worker/` を実行します（同時呼び出しは単一の `imageBuildPromise` に集約）。

### 5. worker コンテナ起動オプションとログ・終了処理

- **`startWorker()` / `buildWorkerRunArgs()`**:
  - 必ず非 root `--user ${uid}:${gid}` を指定（`uid <= 0` は拒否）。
  - `--init`、`--restart unless-stopped`、`--security-opt no-new-privileges:true`、`--log-opt max-size=10m`、`--log-opt max-file=5` を付与。
  - `setting.dockerSocket === true` の場合のみ `-v /var/run/docker.sock:/var/run/docker.sock` と、ホスト側ソケットの GID に対する `--group-add ${sockGid}` を付与。
  - ホストパスは `selfInspect()` のマウント情報から最長一致で逆引き（DooD）。子コンテナの `/data` には `data/runs/<PJ>/state` のみをマウントします。
- **ログ記録（`streamWorkerLogs`）**:
  - `docker logs -f` を `data/runs/<PJ>/logs/YYYY-MM-DD-HH-MM[...].log`（`0o600`、worker 所有者）へ書き込みます。1 ファイルが `LOG_MAX_SIZE_MB`（既定 10 MiB）を超えると `<stamp>-1.log`, `<stamp>-2.log`, ... へローテーションし、起動時およびローテーションごとに `LOG_MAX_FILES`（既定 5）を超える古い `*.log` を自動削除します（`WriteStream` の `error` と `proc` の `close` で FD を確実にクローズ）。
- **停止（`stopWorker` / `shutdown`）**:
  - `docker stop -t <STOP_TIMEOUT_SEC>` で `SIGTERM` を渡してから `docker rm -f` を実行するため、worker 側 `auth-server.mjs` の `tokens.json` 保存猶予が確保されます。
  - manager の `SIGINT`/`SIGTERM` 時には、進行中 reconcile 完了待ち（最大 10 秒）→ トンネル停止 → 管理下 worker の並列停止 → ログストリーム全停止 → プロキシクローズ（`closeAllConnections`）の順で終了します。

---

## リバースプロキシ仕様（`src/proxy.mjs`）

### ルーティングモード

| モード | 対象リクエスト | 転送先（worker コンテナ `:<WORKER_PORT>`） | `/healthz` の扱い |
| --- | --- | --- | --- |
| `subdomain`（既定） | `Host: <PJ>.<PUBLIC_HOSTNAME>`（`PUBLIC_HOSTNAME` 未設定時は `<PJ>.localhost[:port]`） | パス・クエリをそのまま転送（例: `/mcp` → `/mcp`、`/.well-known/oauth-protected-resource/mcp` → そのまま） | 一致する `<PJ>` サブドメインの `/healthz` は worker へ転送。非一致 Host（`127.0.0.1:8080` 等）の `/healthz` は manager 自身の `200 ok` を返却。 |
| `path`（フォールバック） | `/<PJ>[/<rest>]` および RFC 8414 / 9728 の `/.well-known/<name>/<PJ>[/<rest>]` | `/<rest>`（または `/`）および `/.well-known/<name>[/<rest>]` へプレフィックス除去して転送（末尾スラッシュ維持） | `/healthz` は manager 自身の `200 ok` を返却。 |

- `subdomain` モードでは単一ラベルのみ許可し、多段サブドメイン（`a.<PJ>.<baseHost>`）や未知ホストは `404` を返します。

### ヘッダ正規化・SSE・セキュリティ

- **パス検証**: オリジン形式以外（`/` で始まらない、または `//` 開始）、`..` / `%2e%2e`（大小文字・`%2f` 混在含む）、`%00`、`\` を含むリクエストは `400 bad request` で即拒否します。
- **クライアント IP・転送ヘッダ正規化**:
  - `PUBLISH_MODE` に `cloudflare` を含み `cf-connecting-ip` がある場合はその値、それ以外は `req.socket.remoteAddress`（`::ffff:` 除去）を採用し、`x-real-ip` と `x-forwarded-for` を**決定的に上書き**します（クライアントからの偽装を遮断）。
  - `x-forwarded-proto`（`cloudflare` 時の `cf-visitor` 考慮）と `x-forwarded-host` を設定し、`accept-encoding: identity`（SSE 圧縮抑止）と `host: <container>:<WORKER_PORT>` を上書きします。
  - 標準 hop-by-hop ヘッダに加え、`Connection` ヘッダで列挙された動的 hop-by-hop ヘッダもリクエスト・レスポンス双方で除去します。
- **SSE タイムアウトと keep-alive**:
  - `server.requestTimeout = 0`（Node 22 既定の 5 分打ち切りを解除）、`keepAliveTimeout = 65_000`、`headersTimeout = 66_000`、`res.setTimeout(0)`、`upstream.setTimeout(0)` を設定。
  - 専用 `http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 32, keepAliveMsecs: 30_000 })` を使用し、サーバー終了時に `agent.destroy()` で解放します。
  - `res.on('close')` では `!res.writableEnded` のときだけ `upstream.destroy()` を呼び、正常完了時の keep-alive ソケット再利用を阻害しません。
- **エラー秘匿**: 上流接続エラーは詳細を manager ログのみへ記録し、クライアントへは固定文字列 `502 bad gateway` のみを返します（内部コンテナ名や IP の漏えいを防止）。

---

## トンネル管理（`src/tunnel.mjs`）

- **`PUBLISH_MODE=cloudflare`**:
  - `cloudflared tunnel --no-autoupdate run` を起動します。
  - `ROUTING_MODE=subdomain`（既定）では、単一の Cloudflare Tunnel に対してプロジェクトごとに Public Hostname `<PJ>.<PUBLIC_HOSTNAME>` → `HTTP http://localhost:<PROXY_PORT>` を登録する運用を推奨します（ワイルドカード `*.<PUBLIC_HOSTNAME>` は任意。manager と Tunnel は常に 1 つのみで、worker コンテナだけがプロジェクト単位に増えます）。
  - `TUNNEL_TOKEN` はコマンドライン引数ではなく環境変数で渡し、しかも `PATH`/`HOME`/`TZ`/プロキシ等のホワイトリスト環境変数のみに絞るため、`TAILSCALE_AUTH_KEY` 等の他シークレットは子プロセスへ渡りません。
- **`PUBLISH_MODE=tailscale`**:
  - `data/runs/tailscale` をモード `0o700` で作成し、`tailscaled --statedir=...` を起動します。
  - ログイン時は `TAILSCALE_AUTH_KEY` を一時ファイル（`0o600`）へ書き出して `tailscale up --auth-key=file:<tmp>` で渡し、`finally` で即時削除します（`/proc/<pid>/cmdline` や `ps` へのキー露出を防止）。
  - 続いて `TAILSCALE_FUNNEL` に応じて `tailscale funnel --bg` または `tailscale serve --bg` で `http://127.0.0.1:<PROXY_PORT>` を公開します。
- **再起動と停止**:
  - 異常終了時は 2 秒 → 最大 60 秒の指数バックオフで再起動（30 秒以上稼働後に終了した場合は 2 秒へリセット）。
  - `startTunnels()` は `{ stop }` ハンドルを返し、シャットダウン時は `AbortController` 通知と `SIGTERM`（最大 5 秒待機後に `SIGKILL`）で全トンネルプロセスを確実に停止します。

---

## 開発・検証コマンド

```bash
# manager/src/*.mjs 全ファイルの構文チェック（ホスト側・Node.js 22+）
npm --prefix manager run check

# manager コンテナ内での構文チェック（manager/Dockerfile は /usr/local/bin/node のみ同梱）
docker compose exec manager sh -c 'for f in manager/src/*.mjs; do node --check "$f" || exit 1; done'
```
