# `data/` ディレクトリガイド

`data/` はランタイムで生成・マウントされるプロジェクト単位のデータを格納するディレクトリです。
`.gitkeep` のみが Git 管理対象で、配下の実データはすべて `.gitignore` およびルート `.dockerignore` で除外されています。

## 配下ディレクトリの役割

| パス | 子コンテナ内マウント先 | 役割 |
| --- | --- | --- |
| `data/mounts/<PJ>/` | `/workspace` | 対象プロジェクト本体。`compose.yaml` の `volumes` に追加したホストディレクトリをマウントする |
| `data/mcps/<PJ>/` | `/app` | プロジェクト別の MCP アプリ。初回のみ `worker/template/` から原子的にコピーされ、以降はユーザーが自由に編集可能 |
| `data/runs/<PJ>/` | （`state/` のみ `/data` にマウント） | プロジェクト別の永続設定（`setting.json`）、登録情報（`connect.yaml`）、内部状態（`state/`）、ローテーションログ（`logs/`）。`manager` は削除しない |
| `data/runs/<PJ>/state/` | `/data` | 子コンテナの OAuth ゲートが読み書きする内部状態（`credentials.json`, `tokens.json`） |
| `data/runs/<PJ>/logs/` | （manager 専用） | 子コンテナの標準出力・標準エラーログ（`LOG_MAX_SIZE_MB` × `LOG_MAX_FILES` で自動ローテーション・古いログ削除） |
| `data/runs/tailscale/` | （manager 専用） | `PUBLISH_MODE` に `tailscale` を含む場合の `tailscaled` 状態ディレクトリ（`0o700`） |

### プロジェクト名 `<PJ>` の制約

- 既定の `ROUTING_MODE=subdomain` では、小文字の単一 DNS ラベル（`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`）のみ有効です。
- `ROUTING_MODE=path` では `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$` が許可されます。
- 予約語（`healthz`, `tailscale`, `www`）およびドット始まりのディレクトリ名は除外されます。
- `${WORKER_PREFIX}-${PJ}` は 63 文字以内である必要があります。

## `data/runs/<PJ>/` のディレクトリ構造とファイルスキーマ

```text
data/runs/<PJ>/
├── setting.json         # 人間が編集する設定
├── connect.yaml         # Gemini 登録用の自動生成情報（手編集不可）
├── state/               # このディレクトリのみ子コンテナの /data にマウント
│   ├── credentials.json
│   └── tokens.json
└── logs/                # サイズローテーション・世代上限付きログ
    └── YYYY-MM-DD-HH-MM[...].log
```

`data/runs/<PJ>/`・`state/`・`logs/` はいずれも `0o700`、配下の秘密ファイル・ログファイルはすべて一時ファイル作成 → `chmod 0o600` → `chown` → `renameSync`（ログは `0o600` 作成 + `chown`）により保護されます。

> **旧フラット構成からの自動マイグレーション**: `data/runs/<PJ>/` 直下に旧バージョンの `credentials.json`・`tokens.json`・`*.log` がある場合、manager が起動/reconcile 時に `state/`・`logs/` へ自動移動し（既存の `clientId`/`clientSecret`/`tokens.json` を保持）、`configHash` の変更により子コンテナを `state:/data` マウントへ自動再作成します。

### 1. `setting.json`（ユーザー編集可）

初回（ファイルが存在しない `ENOENT` 時のみ）`manager` が自動生成します。JSON 構文エラーがある場合は上書きせず既存の稼働コンテナを維持してログにエラーを出します。

```json
{
  "displayName": "my-project",
  "password": "<random-base64url>",
  "enabled": true,
  "dockerSocket": true
}
```

| フィールド | 型 | 既定値 | 説明 |
| --- | --- | --- | --- |
| `displayName` | string | `<PJ>` | Gemini 上に表示されるコネクタ名・認可画面のタイトル（制御文字除去・最大 80 文字） |
| `password` | string | ランダム生成（18 bytes base64url） | `/authorize` 画面で入力するパスワード（`connect.yaml` にも同じ値を出力）。変更すると `state/credentials.json` に同期され子コンテナが再作成される |
| `enabled` | boolean | `true` | `false` にすると子コンテナを停止し、公開対象から外す |
| `dockerSocket` | boolean | `WORKER_DOCKER_SOCK`（既定 `true`） | 子コンテナへ `/var/run/docker.sock` をマウントするか。変更すると子コンテナが再作成される |

### 2. `connect.yaml`（manager 自動生成・手編集不可）

Gemini のカスタム MCP 登録画面に入力するためのまとめファイルです（認可画面のプロンプトでも `connect.yaml` の `password` を案内します）。設定や公開 URL が変わると自動で再生成されます。

```yaml
# Gemini カスタムMCP 登録情報（manager が自動生成。手編集しないでください）
displayName: "my-project"
serverUrl: "https://my-project.example.com/mcp"
clientId: "..."
clientSecret: "..."
password: "..."
```

### 3. `state/credentials.json`（manager 自動管理）

子コンテナの `/data/credentials.json` として OAuth ゲート（`auth-server.mjs`）が読み込みます。`clientId`・`clientSecret` は初回生成後に保持され、`password` は `setting.json` から自動同期されます。

```json
{
  "clientId": "<random-9bytes-base64url>",
  "clientSecret": "<random-32bytes-base64url>",
  "password": "<setting.json と同期>"
}
```

### 4. `state/tokens.json`（worker 自動管理）

子コンテナの `/data/tokens.json` として `auth-server.mjs` が発行したアクセストークン・リフレッシュトークンの **SHA-256 ハッシュ** と有効期限を保持します（平文トークンは保存しません）。コンテナ再起動後もログイン状態が維持されます。

```json
{
  "access": {
    "<sha256-hex>": { "clientId": "...", "scope": "mcp", "exp": 1700000000 }
  },
  "refresh": {
    "<sha256-hex>": { "clientId": "...", "scope": "mcp", "exp": 1702592000 }
  }
}
```

### 5. `logs/YYYY-MM-DD-HH-MM[...].log`（manager 記録・自動ローテーション）

子コンテナの起動時刻（`TZ` 環境変数に従う）ベースで `data/runs/<PJ>/logs/` に記録される標準出力・標準エラーのログファイルです（`0o600`）。

- 1 ファイルが `LOG_MAX_SIZE_MB`（既定 `10` MiB）を超えると自動で `<stamp>-1.log`, `<stamp>-2.log`, ... にローテーションします。
- 起動時およびローテーションごとに `LOG_MAX_FILES`（既定 `5` ファイル）を超える古い `*.log` ファイルを自動削除します（書き込み中の現行ログは削除しません）。
- Docker 側の `json-file` ログ（`10m`×5）とは別に永続保存されます。

## パーミッションと UID / GID 所有権

`manager` は root で動作しますが、子コンテナは常に**非 root UID**で実行されます。所有権の決定ルール（`resolveWorkerOwner`）は次の優先順位です。

1. 環境変数 `WORKER_UID` / `WORKER_GID`（`0` は拒否）
2. `data/mounts/<PJ>` → `data/runs` → `/gemini-mcp` の順に見つかった最初の非 root 所有者（`uid > 0`）
3. フォールバック: `1000:1000`（イメージ内 `worker` ユーザー）

`manager` は `data/runs/<PJ>/`・`state/`・`logs/`（`0o700`）、配下の設定・認証・ログファイル（`0o600`）、および初回コピー時の `data/mcps/<PJ>/` をこの非 root 所有者へ `chown` します。これにより、非 root 子コンテナが `/data/tokens.json` の更新やカスタム `node_modules` のインストールを権限エラーなく行えます。

## バックアップ・移行・削除手順

### バックアップと移行

- 最小限のバックアップ対象: `manager.env`・`compose.yaml`（いずれも `.gitignore` 済み）・`data/runs/<PJ>/setting.json`・`data/runs/<PJ>/state/credentials.json`・カスタマイズ済みの `data/mcps/<PJ>/`（`node_modules` は除外可）。
- `state/credentials.json` と `state/tokens.json` を一緒に移行すれば、Gemini 側の再登録・再認可なしで継続利用できます。
- 秘密情報を含むため、バックアップ媒体は暗号化・権限保護（`0600`）してください。

### プロジェクトの一時停止と完全削除

- **一時停止**: `data/runs/<PJ>/setting.json` の `"enabled": false` に変更すると、監視ループが子コンテナをグレースフル停止します（設定・トークンは保持）。
- **マウント解除**: `compose.yaml` から対象行を削除し `docker compose up -d` を実行すると子コンテナが停止されます。
- **完全削除**: 上記で子コンテナ停止後、不要な `data/mcps/<PJ>/` と `data/runs/<PJ>/` を手動で削除してください（`manager` は誤削除防止のため `data/runs/` や `data/mcps/` を自動削除しません）。
- **トークンのみリセット（強制ログアウト）**: `data/runs/<PJ>/state/tokens.json` を削除し `docker restart gemini-mcp-worker-<PJ>` を実行します。
