# gemini-mcp

Gemini アプリのカスタムMCPから、ローカルのプロジェクトを操作する Desktop Commander を使うための基盤。
manager コンテナが `mounts/` にマウントされたプロジェクトごとに子コンテナ（DooD）を起こし、
プロジェクト単位でコンテナ隔離したまま MCP サーバーを外部公開する。

```
Gemini ──https──▶ Cloudflare Tunnel / Tailscale ──▶ manager（パス振り分け）
                                                          │
                                            /<PJ>/* ──▶ 子コンテナ <PJ>
                                                          OAuth ゲート :8790
                                                            └─▶ SuperGateway :8791 ─stdio─▶ Desktop Commander
                                                                  （対象プロジェクトは /workspace）
```

## ディレクトリ

| パス | 役割 |
| --- | --- |
| `.devcontainer/` | 開発用（devcontainer 用 debian13） |
| `prod/` | 本番用（debian:13-slim）。compose の構成は開発とほぼ同じ |
| `manager/` | manager 本体（Node.js・依存なし）。`template/` は子コンテナアプリのひな形 |
| `mounts/<PJ>/` | compose でマウントする対象プロジェクト（ここにある数だけ MCP が稼働する） |
| `mcps/<PJ>/` | プロジェクトごとの MCP アプリ。子コンテナの `/app` にマウント。初回は自動生成後に自由編集 |
| `runs/<PJ>/` | 永続状態（manager は消さない）: `setting.json`・`credentials.json`・`connect.yaml`・`tokens.json`・`YYYY-MM-DD-HH-MM.log` |
| `manager.env` | トンネル設定（`manager.env.example` をコピー。gitignore 済み・開発/本番で共通） |

## 使い方

### 1. manager.env を作る

```sh
cp manager.env.example manager.env
# 必要に応じて PUBLISH_MODE / PUBLIC_HOSTNAME / 各トークンを編集
```

`PUBLISH_MODE=none`・`PUBLIC_HOSTNAME` 空（初期値）のままなら外部公開せず、`http://localhost:8080/<PJ>/mcp` のローカル確認構成で manager と子コンテナだけが動く。

- **cloudflare**: `CLOUDFLARE_TUNNEL_TOKEN` と `PUBLIC_HOSTNAME` を設定。ダッシュボードの Public Hostname の Service は
  `HTTP http://localhost:8080`（manager 内の `PROXY_PORT`）を向ける。URL は `https://<PUBLIC_HOSTNAME>/<PJ>/mcp`
- **tailscale**: `TAILSCALE_AUTH_KEY` を設定。`TAILSCALE_FUNNEL=true` でインターネット公開、
  false なら tailnet 内のみ。`PUBLIC_HOSTNAME` には `*.ts.net` の名前を指定する
- **任意設定**: 子コンテナのリソース制限（`WORKER_MEMORY`・`WORKER_CPUS`・`WORKER_PIDS_LIMIT`）やスキャン間隔等は `manager.env.example` を参照

### 2. 対象プロジェクトをマウントする

`.devcontainer/compose.yaml`（開発）または `prod/compose.yaml`（本番）の `volumes` に追加:

```yaml
- /host/path/to/my-project:/gemini-mcp/mounts/my-project
```

※ プロジェクト名に `healthz`・`tailscale` は使用不可（予約語）。また `${WORKER_PREFIX}-<PJ>` が 63 文字以内である必要がある。

### 3. 起動する

```sh
# 本番
docker compose -f prod/compose.yaml up -d --build

# 開発（devcontainer）
#   VS Code で「Reopen in Container」。devcontainer 中は command が上書きされるため
#   manager は手動起動: sudo node manager/src/index.mjs
```

初回起動時に自動で行われること:

1. `runs/<PJ>/setting.json` を自動生成（OAuth パスワードも自動生成）
2. `mcps/<PJ>/` を `manager/template/` から生成
3. 既定の依存関係を事前インストールした worker イメージをビルド（定義変更時は自動再ビルド）し、子コンテナ `gemini-mcp-worker-<PJ>`（開発時は `WORKER_PREFIX=gemini-mcp-worker-dev` で分離）を起動
4. `runs/<PJ>/connect.yaml`（Gemini 登録情報）とログファイルを出力

### 4. Gemini に登録する

`runs/<PJ>/connect.yaml` の `serverUrl`・`clientId`・`clientSecret` を Gemini のカスタムMCPに入力する。
認可画面が開いたら `password`（`setting.json` の値）を入力する。

## 運用

| したいこと | 方法 |
| --- | --- |
| プロジェクトを追加 | compose の `volumes` に 1 行追記 → `docker compose up -d`（recreate） |
| プロジェクトを外す | `runs/<PJ>/setting.json` を `enabled: false` にするか、mount を外す |
| パスワードを変える | `runs/<PJ>/setting.json` の `password` を編集（子コンテナが自動で作り直される） |
| MCP アプリをカスタマイズ | `mcps/<PJ>/` を編集 → `docker restart gemini-mcp-worker-<PJ>`（開発時は `gemini-mcp-worker-dev-<PJ>`） |
| ログを見る | `runs/<PJ>/YYYY-MM-DD-HH-MM.log`（子コンテナ起動ごとに新規ファイル。Docker 側ログも `10m`×5 でローテーション） |
| ヘルス状態を見る | `docker ps`（本番 manager・子コンテナとも `/healthz` のヘルスチェックを設定済み） |
| 構文チェック（開発時） | `npm --prefix manager run check` |
| 全部停止 | `docker compose down`（manager が管理下の子コンテナもグレースフル停止する） |

manager のコード変更は bind mount なので `docker compose restart manager` で反映される。

## セキュリティ注意

- `/var/run/docker.sock` のマウントは**ホストの root 相当**の権限を manager に与える。DooD の代償。
- Desktop Commander はコンテナ内のファイル操作・コマンド実行が何でもできる。
  `credentials.json`・`setting.json` はそのプロジェクトの全権限と同じ重みで扱うこと。
- 本番 manager および子コンテナには `no-new-privileges:true` を付与済み。子コンテナ側 OAuth ゲートでは任意で `GDM_REQUIRE_PKCE`・`GDM_ALLOWED_REDIRECT_URIS` による厳格化も可能（詳細は `manager/template/README.md`）。
- Tailscale 用の `NET_ADMIN` / `/dev/net/tun` は cloudflared / `none` のみで運用する場合や `/dev/net/tun` が無い環境では compose から削除・コメントアウトしてよい。
- manager・子コンテナは root で動く（docker.sock 操作のため）。編集作業は devcontainer の `vscode` ユーザーで行う。

## 既知の制限・確認事項

- パス形式の URL（`https://<host>/<PJ>/mcp`）では OAuth の well-known discovery が
  RFC 9728 / RFC 8414 のパス挿入形式（`/.well-known/oauth-protected-resource/<PJ>/mcp` など）になる。
  Gemini 側がこの形式に対応しているかは実機で確認すること（未対応ならホスト名方式への変更を検討）
- 既定テンプレートの依存関係（SuperGateway / Desktop Commander）は worker イメージに事前インストール済みのため初回起動は高速。
  `mcps/<PJ>/package.json` をカスタマイズした場合のみ、起動時に `mcps/<PJ>/node_modules` へ自動インストールされる
- Cloudflare API によるトンネル+DNS の自動作成など「API を設定するだけ」の自動セットアップは今後の拡張
