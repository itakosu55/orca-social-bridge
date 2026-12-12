# 外部クラウドエージェント向け Read-Only Remote MCP 公開ガイド（Cloudflare Access + Tunnel）

`orca-social-bridge` の全 4 ソース（Discord / Google Chat / Gmail / CLE）を、Web 版の外部クラウドエージェント（Claude / ChatGPT / Gemini / Muse）から安全に参照するための公開手順です。

- **公開エンドポイント**: `https://mcp.itakosu55.com/mcp`
- **認証境界**: Cloudflare Zero Trust Access（Managed OAuth = ON）＋ ローカル `Cf-Access-Jwt-Assertion`（RS256）厳格検証
- **ローカル待受**: `http://127.0.0.1:48733/mcp`（既存 `:48731` Web Console・`/v2/*`・`/v1/*`・`BRIDGE_TOKEN` とは完全ポート分離）
- **公開ツール**: Read-Only 10 ツールのみ（`sync_cle_now` は二重防御で除外・拒否、`localPath` 除去、応答上限 `256 KiB`）

---

## アーキテクチャ概要

```text
[Claude / ChatGPT / Gemini / Muse (Web)]
   │  HTTPS + OAuth 2.1 (PKCE / DCR / .well-known)
   ▼
[Cloudflare Zero Trust Access (mcp.itakosu55.com)]
   │  Policy: Allow email = ita.kosu55@gmail.com
   │  Managed OAuth = ON → 検証済み Cf-Access-Jwt-Assertion (RS256) を付与
   ▼
[Cloudflare Tunnel (cloudflared via systemd --user)]
   │  ingress: host=mcp.itakosu55.com & path=^/mcp$ -> http://127.0.0.1:48733
   │  その他全パス -> http_status:404
   ▼
[bridge-daemon Remote MCP リスナー (127.0.0.1:48733)]
   ├─ Host 検証 (127.0.0.1:48733 / localhost:48733 / mcp.itakosu55.com)
   ├─ POST /mcp のみ許可（GET / DELETE -> 405 Allow: POST で SSE 無限再接続防止）
   ├─ Cf-Access-Jwt-Assertion (RS256, iss, aud, exp, nbf, email) 検証
   ├─ Read-Only 10 ツール限定 + localPath 除去 + 256 KiB 応答上限 + UNTRUSTED_DATA_NOTE
   └─ 共有 SqliteHistoryStore 読取 + McpClientRegistry テレメトリ (remote:claude 等)
```

> [!IMPORTANT]
> - 自宅ルーターのポート開放は一切不要です。
> - `:48731` の管理コンソール・`/v2/*`・`/v1/*`・`data/secrets.json`・`data/auth-state.json` は `:48733` リスナーから完全に隔離されています。
> - `REMOTE_MCP_ENABLED=true` 時に必須認証設定が欠けている場合、`bridge-daemon` は Fail-Closed で起動を拒否します。

---

## 1. Cloudflare Tunnel (`cloudflared`) の導入と `systemd --user` 常駐

### 1.1 `cloudflared` のインストール（Ubuntu / Debian）

```bash
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt-get update && sudo apt-get install -y cloudflared
cloudflared --version
```

### 1.2 Tunnel 作成と DNS ルーティング

Cloudflare Zero Trust ダッシュボードまたは CLI で Tunnel を作成します。

```bash
# 1. Cloudflare へログイン（ブラウザで認可）
cloudflared tunnel login

# 2. Tunnel 作成（例: orca-social-bridge-mcp）
cloudflared tunnel create orca-social-bridge-mcp
# 出力された Tunnel UUID（例: 11111111-2222-3333-4444-555555555555）と
# credentials JSON（~/.cloudflared/<TUNNEL_UUID>.json）を確認

# 3. DNS CNAME 登録（mcp.itakosu55.com -> <TUNNEL_UUID>.cfargotunnel.com）
cloudflared tunnel route dns orca-social-bridge-mcp mcp.itakosu55.com
```

### 1.3 Ingress 設定ファイル（リポジトリ外・パーミッション `0600`）

`/home/itako/.config/cloudflared/orca-mcp.yml` を作成します（`/mcp` 以外の全パスを `http_status:404` で遮断）。

```bash
mkdir -p ~/.config/cloudflared
chmod 700 ~/.config/cloudflared
cat <<'YAML' > ~/.config/cloudflared/orca-mcp.yml
tunnel: <TUNNEL_UUID>
credentials-file: /home/itako/.cloudflared/<TUNNEL_UUID>.json

ingress:
  - hostname: mcp.itakosu55.com
    path: ^/mcp$
    service: http://127.0.0.1:48733
    originRequest:
      noHappyEyeballs: true
      connectTimeout: 10s
  - service: http_status:404
YAML
chmod 600 ~/.config/cloudflared/orca-mcp.yml ~/.cloudflared/<TUNNEL_UUID>.json
```

> [!NOTE]
> `cloudflared` のリモート管理トンネル（ダッシュボードでトークン発行する方式）を使う場合は、`--token` をコマンドライン引数へ直接書かず（`ps` コマンドでのトークン露出を防ぐため）、`EnvironmentFile`（`0600`）の `TUNNEL_TOKEN=...` を参照してください。ローカル設定ファイル方式（`credentials-file` + `orca-mcp.yml`）でも同様にファイル権限を `0600` に保ちます。

### 1.4 `systemd --user` ユニット雛形

`~/.config/systemd/user/cloudflared-orca-mcp.service`:

```ini
[Unit]
Description=Cloudflare Tunnel for orca-social-bridge Read-Only Remote MCP
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate --config %h/.config/cloudflared/orca-mcp.yml run
Restart=on-failure
RestartSec=5s
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
```

リモート管理トークン方式を使う場合の `Service` 例：

```ini
[Service]
Type=simple
EnvironmentFile=%h/.config/orca-social-bridge/cloudflared.env
ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate run
Restart=on-failure
RestartSec=5s
```

有効化と常駐（ログアウト後も維持）：

```bash
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now cloudflared-orca-mcp.service
systemctl --user status cloudflared-orca-mcp.service
```

---

## 2. Cloudflare Zero Trust Access 設定（Managed OAuth）

Cloudflare Zero Trust ダッシュボード（`https://one.dash.cloudflare.com/`）で以下を設定します。

1. **チームドメイン（Team Domain）の確認**
   - `Settings` → `Custom Pages` / `General` 等で `<your-team>.cloudflareaccess.com` を確認（`REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN` に使用）。
2. **IdP（Google ログイン）の有効化**
   - `Settings` → `Authentication` → `Login methods` で **Google**（または **One-time PIN** / Google OAuth）が有効であることを確認。
3. **Self-Hosted Application の作成**
   - `Access` → `Applications` → `Add an application` → **Self-hosted**
   - **Application name**: `orca-social-bridge Remote MCP`
   - **Session Duration**: 例 `24 hours`（または `1 week` / 用途に応じて調整）
   - **Application domain**:
     - Subdomain: `mcp`
     - Domain: `itakosu55.com`
     - Path: **空欄（ドメイン単位 `mcp.itakosu55.com` 全体）**
     - ※ Path を `/mcp` に限定すると、`/.well-known/oauth-protected-resource` 等の OAuth 検出エンドポイントが Access アプリ対象外となり、`cloudflared` のフォールバック `404` ルールに到達して初回コネクタ接続が失敗します。`cloudflared` 側の `path: ^/mcp$` ルールによりローカル `bridge-daemon` への転送は `/mcp` のみに厳格限定されるため、Access 側は必ずドメイン単位（Path 空欄）で設定してください。
4. **Access Policy の設定**
   - **Policy name**: `Allow Owner Only`
   - **Action**: `Allow`
   - **Include**: `Emails` → **`ita.kosu55@gmail.com`**
   - ※ 他者・他ドメインは一切追加しない。
5. **Managed OAuth と `Allowed redirect URIs` の設定（重要：OAuth 開始前に登録）**
   - 作成した Application の **Settings / Advanced settings**（または **Authentication / OAuth** セクション）で **Managed OAuth**（MCP / OAuth 2.1 Authorization Server 機能）を **ON** にする。
   - **同じ画面の `Allowed redirect URIs` へ、DCR（Dynamic Client Registration）を利用する各クライアントの公式コールバック URI を OAuth 開始前に必ず登録**し、設定を保存する：
     - **Claude（claude.ai / Claude Desktop）**: `https://claude.ai/api/mcp/auth_callback`（および必要に応じて `https://claude.com/api/mcp/auth_callback`）
     - **ChatGPT（Web）**: `https://chatgpt.com/connector_platform_oauth_redirect`（コネクタ設定画面で別 URI が提示される場合はその URI も追加）
     - **Gemini（Web / Vertex AI / Enterprise）**: `https://vertexaisearch.cloud.google.com/oauth-redirect`（利用クライアント画面に表示される URI を確認して登録）
     - **Muse**: クライアントのコネクタ設定画面／ドキュメントに提示されるコールバック URI を追加
   - これにより Cloudflare Access が `/.well-known/oauth-protected-resource`、PKCE `S256`、DCR（`/register`）、認可／トークンエンドポイントを自動提供し、プロキシ時に署名済み **`Cf-Access-Jwt-Assertion`** ヘッダをローカル `cloudflared` へ転送します。
6. **Application Audience (AUD) Tag の取得**
   - 作成した Application の **Overview**（または **Basic information**）に表示される **Application Audience (AUD) Tag**（64 文字の hex 文字列等）をコピーし、`.env` の `REMOTE_MCP_CF_ACCESS_AUD` に設定します。

---

## 3. `bridge-daemon` の `.env` 設定・再起動・動作確認

### 3.1 `.env` 設定例

本番 `orca-social-bridge` ディレクトリの `.env` に以下を追記します（既存設定はそのまま維持）：

```dotenv
REMOTE_MCP_ENABLED=true
REMOTE_MCP_HOST=127.0.0.1
REMOTE_MCP_PORT=48733
REMOTE_MCP_AUTH_MODE=cloudflare_access
REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN=<your-team>.cloudflareaccess.com
REMOTE_MCP_CF_ACCESS_AUD=<application-audience-tag>
REMOTE_MCP_ALLOWED_EMAILS=ita.kosu55@gmail.com
REMOTE_MCP_ALLOWED_HOSTS=mcp.itakosu55.com
REMOTE_MCP_MAX_RESPONSE_BYTES=262144
REMOTE_MCP_RATE_LIMIT_PER_MIN=120
REMOTE_MCP_JWKS_CACHE_TTL_MS=600000
```

### 3.2 ビルド＆再起動

```bash
pnpm run build
# systemd --user 等で稼働している bridge-daemon を再起動
systemctl --user restart orca-social-bridge.service
```

起動ログに次が出力され、シークレットが出力されないことを確認します：
`Remote Read-Only MCP リスナーを起動しました (http://127.0.0.1:48733/mcp, authMode=cloudflare_access, ...)`

### 3.3 動作確認

1. **ローカル保護確認（JWT なしは 401、GET は 405、他パスは 404）**

```bash
# JWT なし POST -> 401 unauthorized
curl -i -X POST http://127.0.0.1:48733/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# GET -> 405 method_not_allowed (Allow: POST)
curl -i http://127.0.0.1:48733/mcp

# 別パス -> 404 not_found
curl -i http://127.0.0.1:48733/v2/secrets
```

2. **外部公開確認（未認証アクセスが Cloudflare Access で遮断されること）**

```bash
curl -i -X POST https://mcp.itakosu55.com/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
# 期待値: HTTP 302 (Cloudflare Access ログインへリダイレクト) または 401 (WWW-Authenticate 付き)
```

3. **管理コンソールでの計測確認**
   - 既存の Web 管理コンソール（`http://localhost:48731` または Tailscale Serve）の「トポロジ & 接続状況」および「統計・監査ログ」で、`remote:claude` / `remote:chatgpt` / `remote:gemini` / `remote:muse` の呼び出し履歴とレイテンシが表示されることを確認します。

---

## 4. 外部クラウドエージェント登録手順とトラブルシュート

### 4.1 登録 URL

各クライアントのカスタム MCP コネクタ設定に以下を入力します：

- **Server URL**: `https://mcp.itakosu55.com/mcp`
- **Authentication**: OAuth（自動検出：PKCE + DCR / Cloudflare Access Managed OAuth）

### 4.2 クライアント別手順

- **Claude（Web: claude.ai / Desktop）**:
  - `Settings` → `Connectors` → `Add custom connector` → URL に `https://mcp.itakosu55.com/mcp` を入力。
  - ブラウザポップアップが開いたら Cloudflare Access で `ita.kosu55@gmail.com` として認証し承認する。
- **ChatGPT（Web）**:
  - `Settings` → `Connectors`（または Apps / Developer mode）→ `Create` → MCP Server URL に `https://mcp.itakosu55.com/mcp` を入力し OAuth 認可を完了する。
- **Gemini（Web / Enterprise / CLI）**:
  - カスタム MCP / コネクタ登録画面に `https://mcp.itakosu55.com/mcp` を設定し OAuth 認可を実行する。
- **Muse**:
  - リモート MCP 設定で Streamable HTTP エンドポイント `https://mcp.itakosu55.com/mcp` と OAuth を指定する。

### 4.3 トラブルシュート & 拡張方針

- **症状 1: 接続時に 403 `forbidden_host` になる**
  - `REMOTE_MCP_ALLOWED_HOSTS` に `mcp.itakosu55.com` が含まれているか確認してください。
- **症状 2: Cloudflare Access ログインは通るが 401 `unauthorized` になる**
  - `bridge-daemon` のログを確認し（`reason=invalid_jwt_audience` / `invalid_jwt_issuer` / `forbidden_email` 等）、`REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN`・`REMOTE_MCP_CF_ACCESS_AUD`・`REMOTE_MCP_ALLOWED_EMAILS` の一致を確認してください。
- **症状 3: `GET /mcp` タイムアウトや再接続ループが起きる**
  - 本リスナーは `GET /mcp` に `405 Method Not Allowed` + `Allow: POST` を返すため通常は発生しません。Cloudflare Access 側でキャッシュや WAF が `405` を書き換えていないか確認してください。
- **症状 4: DCR 非対応または特殊 OAuth 要件を持つクライアントが出た場合**
  - 本実装は `REMOTE_MCP_AUTH_MODE=gateway_token`（`X-Remote-Mcp-Gateway-Token` 検証）を既にサポートしています。Cloudflare Access Managed OAuth で互換性が出ないクライアントが現れた場合は、前段に Cloudflare Workers（`@cloudflare/workers-oauth-provider`）を挟み、`REMOTE_MCP_AUTH_MODE=gateway_token` へ設定切替するだけでローカル側コード変更なしに移行できます。
