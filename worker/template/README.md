# data/mcps/&lt;PJ&gt;/ — プロジェクトごとの MCP アプリ

子コンテナの `/app` にマウントされるディレクトリです。manager が初回起動時に
`worker/template/` から自動生成し、以後はこのディレクトリを自由に編集できます。

## 構成

- `src/index.mjs` — SuperGateway + OAuth ゲートの起動管理（指数バックオフ再起動・グレースフルシャットダウン対応）
- `src/auth-server.mjs` — OAuth 2.1 ゲート（PKCE S256、CSRF 保護付き認可画面、トークンリフレッシュ回転、RFC 7009 `/revoke`、SSE キープアライブ、SuperGateway 連動 `/healthz`）
- `package.json` — 依存関係

## 公開方式と非 root 実行

- **サブドメイン方式（デフォルト）**: `https://<PJ>.<PUBLIC_HOSTNAME>/mcp`（ローカル確認時は `http://<PJ>.localhost:8080/mcp`）で公開されます。manager で `ROUTING_MODE=path` を指定した場合はパスベース（`/<PJ>/mcp`）で動作します。
- **非 root 実行**: 子コンテナは非 root ユーザー（デフォルト UID/GID `1000`、またはホスト側 UID/GID）で実行されます。子コンテナの `/data` には `data/runs/<PJ>/state` のみがマウントされ、`data/runs/<PJ>/state` と `data/mcps/<PJ>/` の所有者は manager が合わせています。OAuth 認可画面では `data/runs/<PJ>/connect.yaml` の `password` を入力し、`tokens.json` の保存やカスタムパッケージのインストールも非 root のまま安全に動作します。

## 依存関係の解決

デフォルトの依存関係（`supergateway`, `@wonderwhy-er/desktop-commander`）は worker イメージ内の `/opt/worker/node_modules` にプリインストールされています。

- `package.json` を変更しない場合、コンテナ起動時の `npm install` はスキップされ、プリインストール済みの依存関係がそのまま使われます。
- `package.json` にパッケージを追加・変更すると、`worker/start.sh` が `/app/node_modules` に自動インストールし、`src/index.mjs` は `/app/node_modules` を優先して解決します。

## エンドポイント

- `/mcp` — Bearer 認証付き Streamable HTTP / SSE プロキシ（SuperGateway へ転送）
- `/authorize`, `/token`, `/revoke` — OAuth 2.1 認可・トークン発行・失効（RFC 7009）
- `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` — RFC 9728 / RFC 8414 メタデータ
- `/healthz` — SuperGateway への到達性を含むヘルスチェック（正常 `200` / 異常 `503`）

## 主な環境変数（任意）

- `GDM_SESSION_TIMEOUT` — SuperGateway のセッションタイムアウト（ms、デフォルト `14400000`）
- `GDM_SSE_KEEPALIVE_MS` — SSE アイドル時キープアライブ間隔（ms、デフォルト `10000`）
- `GDM_ALLOWED_REDIRECT_URIS` — 許可する `redirect_uri` のカンマ区切りリスト（未指定時は HTTPS またはループバックを許可）
- `GDM_REQUIRE_PKCE` — `true` または `1` で PKCE (`S256`) を必須化

## カスタマイズ例

- Desktop Commander 以外の MCP サーバーに差し替える
- `src/index.mjs` の起動引数を変える（セッションタイムアウト等）
- 依存パッケージを追加する

コードを変更したあと反映するには子コンテナを再起動してください:

```sh
docker restart gemini-mcp-worker-<PJ>
```
