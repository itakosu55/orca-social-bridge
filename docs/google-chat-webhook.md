# Google Chat 連携ガイド（ローカル定期ポーリング方式 / 外部 Webhook 方式）

オーナーの個人 Google Chat 宛てメンションおよび DM 通知をローカル PC の `orca-social-bridge` で検知し、30 分の未返信待機後に **Orca Webhook（`Inbox Router`）** へ配送する手順です。

> [!IMPORTANT]
> Google Chat の履歴検索・前後文脈取得・オーナー返信済み確認は Antigravity / Orca に接続した公式 Google Chat MCP（`chatmcp.googleapis.com/mcp/v1self`）で行うため、**Google Chat のメッセージ本文・履歴・スペース一覧は SQLite（`bridge.sqlite`）および `pending.json` に一切保存しません**。

---

## 0. ローカル定期ポーリング方式（推奨：3 分間隔・外部公開＆GWS Studio 不要）

個人 Google アカウントでは Google Workspace Studio の Webhook ステップが承認制約により利用できない場合があるため、**Tailscale Funnel による外部ポート公開（`48732`）や Google Workspace Studio を一切使わず、`bridge-daemon` 内から Google Chat REST API を 3 分おきに定期ポーリングする方式**を推奨します。

### アーキテクチャ

```text
[bridge-daemon: GoogleChatPoller (既定 3 分間隔 / GOOGLE_CHAT_POLL_INTERVAL_MS=180000)]
   │  ※ GOOGLE_CHAT_WEBHOOK_ENABLED=false（外部ポート 48732 未起動）で単独稼働
   │  1. bridge-daemon 専用 OAuth (data/google-chat-oauth.json) で REST API 照会
   │     - GET /v1/spaces (lastActiveTime >= now - 2時間、降順最大 20 スペース)
   │     - GET /v1/{space}/messages (createTime > windowStart, 昇順)
   │  2. スレッド単位 (thread.name) で createTime 基準判定
   │     - DM (DIRECT_MESSAGE) 全投稿 / SPACE・GROUP_CHAT のオーナー宛 USER_MENTION・@all
   │     - オーナー最新返信 (createTime <= latestOwnerReplyMs) は即除外（Bot 未起動）
   │     - 30 分 Sliding Window 判定 (debounceMs=1800000 / maxWaitMs=7200000)
   │  3. 発火対象のみ直近最大 5 件の reactions.list を照会
   │     - オーナーリアクションあり -> スキップ（Bot 未起動）
   │     - API 障害時はフェイルオープンで配送継続
   │  4. 重複防止カーソル: message.name と有効期限のみ軽量 JSON (0o600) に保存（本文非保存）
   ▼
[OrcaWebhookClient (Standard Webhooks 署名 + 指数バックオフリトライ)]
   │  HTTPS POST (GOOGLE_CHAT_ORCA_WEBHOOK_URL または ORCA_WEBHOOK_URL)
   ▼
[Orca Automation: Inbox Router (webhook.call, where="body.platform = google_chat")]
   └─ 未対応案件のみ起動し、公式 Google Chat MCP (chatmcp.googleapis.com/mcp/v1self) で前後文脈取得
```

### `.env` 設定手順（ポーリング方式）

1. 先にセクション 6 の手順（`pnpm run build && pnpm run gchat:auth -- --client-file /path/to/client_secret.json`）で `data/google-chat-oauth.json` を作成します。
2. リポジトリ直下の `.env` に以下を設定します（`GOOGLE_CHAT_WEBHOOK_ENABLED=false` のままで動作します）：

```env
# 既存のメイン管理ポート（127.0.0.1 のみ）
HOST=127.0.0.1
PORT=48731

# 外部 Webhook リスナーは無効のまま（ポート 48732 非起動・Tailscale Funnel 不要）
GOOGLE_CHAT_WEBHOOK_ENABLED=false

# Google Chat 定期ポーリング方式（推奨）
GOOGLE_CHAT_POLL_ENABLED=true
# ポーリング間隔（ms、既定 180000 = 3 分、最小安全下限 10000）
GOOGLE_CHAT_POLL_INTERVAL_MS=180000
# 走査対象ウィンドウ（ms、既定 7200000 = 2 時間）
GOOGLE_CHAT_POLL_WINDOW_MS=7200000
# 1 回のポーリングで走査するアクティブスペース数上限（既定 20）
GOOGLE_CHAT_POLL_MAX_SPACES=20
# 重複防止用軽量メッセージ ID カーソル（本文非保存・権限 0600・Git 管理対象外）
GOOGLE_CHAT_POLLER_STATE_FILE=./data/google-chat-poller-state.json

# 未返信判定待機時間（既定: 30 分 = 1800000ms、連続メンション上限: 2 時間 = 7200000ms）
GOOGLE_CHAT_DEBOUNCE_MS=1800000
GOOGLE_CHAT_MAX_WAIT_MS=7200000
GOOGLE_CHAT_INCLUDE_MENTION_ALL=true

# 専用読み取り専用 OAuth トークンファイル
GOOGLE_CHAT_OAUTH_TOKEN_FILE=./data/google-chat-oauth.json

# 配送先 Orca Webhook（ORCA_WEBHOOK_URL / ORCA_WEBHOOK_SECRET にフォールバック）
ORCA_WEBHOOK_URL=https://...
ORCA_WEBHOOK_SECRET=whsec_...
# Google Chat 専用の配送先を使う場合のみ上書き
# GOOGLE_CHAT_ORCA_WEBHOOK_URL=
# GOOGLE_CHAT_ORCA_WEBHOOK_SECRET=
```

3. `pnpm run build && pnpm run daemon` で起動し、`GET http://127.0.0.1:48731/v1/health` の `stats.googleChatPoller` でポーリング状況（`pollCycles`, `activeSpacesScanned`, `dispatchedBatches`, `skippedByOwnerReply`, `skippedByOwnerReaction`, `errors`, `lastPollAt`）を確認できます。

---

## 1. 外部 Webhook 方式のアーキテクチャ（Google Workspace Studio 利用時）

```text
[Google Workspace Studio (Send a webhook)]
   │  HTTPS POST /webhooks/google-chat/<GOOGLE_CHAT_WEBHOOK_PATH_SECRET>
   │  Body: { "token": "<GOOGLE_CHAT_WEBHOOK_BODY_TOKEN>", "mode": "ping" }（または互換本文付き JSON）
   ▼
[Tailscale Funnel (パス限定公開)]
   │  --set-path /webhooks/google-chat -> http://127.0.0.1:48732/webhooks/google-chat
   ▼
[Google Chat 外部 Webhook リスナー (127.0.0.1:48732)]  ※既存 127.0.0.1:48731 とは完全ポート分離
   │  ・POST /webhooks/google-chat/<PATH_SECRET> のみ許可（/health 等は 404/405）
   │  ・二重認証（パスシークレット + ボディ token/secret 定数時間照合）
   │  ・64KB 上限 / application/json・application/*+json・text/plain・Content-Type 未指定を受理（他は 415） / レート制限 (60 req/min)
   │  ・token / secret を即時剥離（SQLite 非保存）
   │  ・ping 受信時は即 202 返却 -> GoogleChatMentionFetcher が REST API からメンション/DM を正確取得
   ▼
[GoogleChatPendingQueue (メモリ上のみ・30 分 Sliding Window)]
   │  ・同一 conversationKey（space + thread）を集約（最大 20 件 / 最大待機 2 時間）
   ▼
[GoogleChatReplyChecker (30 分後の事前返信・リアクション確認)]
   │  ・bridge-daemon 専用 OAuth トークン (data/google-chat-oauth.json) で Google Chat REST API 照会
   │  ・オーナー返信あり / バッチ内メッセージへのオーナーリアクションあり -> キャンセル（Bot 未起動！）
   │  ・API 障害 / トークン未配置 / スペース未解決 -> 警告ログのみ出してフェイルオープン配送
   ▼
[OrcaWebhookClient (Standard Webhooks 署名 + 指数バックオフリトライ)]
   │  HTTPS POST (GOOGLE_CHAT_ORCA_WEBHOOK_URL または ORCA_WEBHOOK_URL)
   ▼
[Orca Automation: Inbox Router (webhook.call, where="body.platform = google_chat")]
   └─ 未対応案件のみ起動し、公式 Google Chat MCP (chatmcp.googleapis.com/mcp/v1self) で前後文脈取得
```

---

## 2. シークレット生成と `.env` 設定例

まず URL パスシークレット用とボディトークン用に、別々のランダム文字列を生成します：

```bash
openssl rand -hex 24
openssl rand -hex 24
```

リポジトリ直下の `.env` に以下を追加します（`.env` は Git 管理対象外です）：

```env
# 既存のメイン管理ポート（絶対に外部公開しない）
HOST=127.0.0.1
PORT=48731

# Google Chat 外部 Webhook 受信＆30分未返信待機
GOOGLE_CHAT_WEBHOOK_ENABLED=true
GOOGLE_CHAT_WEBHOOK_HOST=127.0.0.1
GOOGLE_CHAT_WEBHOOK_PORT=48732

# 第 1 認証（16文字以上必須・先ほど生成した1つ目の値）
GOOGLE_CHAT_WEBHOOK_PATH_SECRET=<1つ目の openssl rand -hex 24 の結果>

# 第 2 認証（推奨・先ほど生成した2つ目の値）
GOOGLE_CHAT_WEBHOOK_BODY_TOKEN=<2つ目の openssl rand -hex 24 の結果>

# 待機時間（既定: 30 分 = 1800000ms、連続メンション上限: 2 時間 = 7200000ms）
GOOGLE_CHAT_DEBOUNCE_MS=1800000
GOOGLE_CHAT_MAX_WAIT_MS=7200000

# Google Chat 専用の Orca Webhook を使う場合のみ設定（未設定時は ORCA_WEBHOOK_URL / ORCA_WEBHOOK_SECRET を使用）
# GOOGLE_CHAT_ORCA_WEBHOOK_URL=
# GOOGLE_CHAT_ORCA_WEBHOOK_SECRET=
```

> [!CAUTION]
> `GOOGLE_CHAT_WEBHOOK_PATH_SECRET` および `GOOGLE_CHAT_WEBHOOK_BODY_TOKEN` は外部公開 URL とペイロードの認証鍵です。ログやチャット、Git コミットへ絶対に貼り付けないでください。

---

## 3. Tailscale Funnel 設定コマンド例

既存の `127.0.0.1:48731` は一切公開せず、`/webhooks/google-chat` パスのみを `127.0.0.1:48732` へ転送します：

```bash
# パス限定でバックグラウンド公開
tailscale funnel --bg --set-path /webhooks/google-chat http://127.0.0.1:48732/webhooks/google-chat

# 現在の公開設定を確認
tailscale funnel status
```

停止・解除したい場合は以下を実行します：

```bash
tailscale funnel reset
```

---

## 4. Google Workspace Studio「Send a webhook」設定例

Google Workspace Studio はカスタム HTTP ヘッダーを設定できないため、**URL パス**に `GOOGLE_CHAT_WEBHOOK_PATH_SECRET`、**JSON ボディ内**に `GOOGLE_CHAT_WEBHOOK_BODY_TOKEN` を設定します。

- **Webhook URL**:
  `https://<your-node>.<your-tailnet>.ts.net/webhooks/google-chat/<GOOGLE_CHAT_WEBHOOK_PATH_SECRET>`
- **Method**: `POST`
- **Content-Type**: `application/json`（Google Workspace Studio の「書式なしテキスト（`text/plain` / `text/plain; charset=utf-8`）」、および `application/*+json`・`Content-Type` 未指定にも対応）
- **JSON Body（推奨: 最小 Body / ping モード）**:

> [!NOTE]
> Google Workspace Studio の公式仕様上、Send a webhook のペイロードは「書式なしテキスト（`text/plain; charset=utf-8`）」として送信されます。本 Webhook リスナーは `application/json`（および `application/*+json`）・`text/plain`・`Content-Type` 未指定／空文字を受理したうえで、従来通り 64KB 上限チェック・厳密な JSON パース・ボディ `token` / `secret` 定数時間照合を行います（`application/octet-stream` や `text/html` 等の非対応メディアタイプは引き続き `415 Unsupported Media Type` で拒否します）。

本文変数をテンプレートへ埋め込むとメッセージ内の改行・引用符等で JSON が破損するリスクがあるため、**変数ゼロの固定 JSON** を推奨します（事前セットアップとしてセクション 6 の `pnpm run gchat:auth` を完了させておいてください）。

```json
{
  "token": "<GOOGLE_CHAT_WEBHOOK_BODY_TOKEN>",
  "mode": "ping"
}
```

- `mode` を省略した `{ "token": "<GOOGLE_CHAT_WEBHOOK_BODY_TOKEN>" }` のみでも、OAuth トークン設定済み時は自動的に ping モードとして動作します（OAuth 未設定時は `mode: "ping"` で `503`、本文なし＋`mode` なしで `400` を返します）。
- ping 受信時は即座に `202 Accepted` を返し、バックグラウンドで `GoogleChatMentionFetcher` がアクティブスペース（`lastActiveTime` 順・最大 `GOOGLE_CHAT_PING_MAX_SPACES` 件）から自分宛てメンション（`USER_MENTION` / `@all`）と DM を取得し、正確な `message.name` / `thread.name` 付きで 30 分待機キューへ投入します。

- **JSON Body（後方互換: 本文付きテンプレート）**:

`message` / `text` / `content` のいずれかが含まれる従来の JSON ペイロードも引き続きそのまま受理します（手動 `curl` テスト等に利用できます）。

```json
{
  "token": "<GOOGLE_CHAT_WEBHOOK_BODY_TOKEN>",
  "eventId": "{{messageId}}",
  "spaceId": "{{spaceId}}",
  "spaceName": "{{spaceName}}",
  "threadId": "{{threadId}}",
  "sender": "{{senderName}}",
  "senderEmail": "{{senderEmail}}",
  "message": "{{messageText}}",
  "messageUrl": "{{messageUrl}}",
  "sentAt": "{{sentAt}}",
  "reason": "mention"
}
```

> [!NOTE]
> 本文付き互換モードでテンプレート変数が空文字になる場合、`sender` → `"Unknown"`、`spaceName` → `"Google Chat"`、`sentAt` → 受信時刻 ISO 文字列へ自動補完されます（OAuth 未設定かつ `message` / `text` / `content` がすべて空の場合は `400` になります）。`messageUrl` は `https://chat.google.com/...` または `https://mail.google.com/...` のみ保持され、それ以外のスキーム・ドメインは破棄されます。

---

## 5. ローカル疎通テスト（`curl` 例）

デーモン起動後（`pnpm run build && pnpm run daemon`）、ローカルから疎通確認できます。
動作確認時は一時的に `.env` で `GOOGLE_CHAT_DEBOUNCE_MS=5000` に短縮すると 5 秒後に Orca Webhook へ配送されます。

```bash
# 1. 正常リクエスト（202 Accepted が返ること）
curl -i -X POST "http://127.0.0.1:48732/webhooks/google-chat/${GOOGLE_CHAT_WEBHOOK_PATH_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{
    "token": "'"${GOOGLE_CHAT_WEBHOOK_BODY_TOKEN}"'",
    "eventId": "test-msg-001",
    "spaceId": "spaces/AAA123",
    "spaceName": "開発連絡",
    "threadId": "threads/TTT456",
    "sender": "田中 太郎",
    "senderEmail": "tanaka@example.com",
    "message": "@オーナー 本日の件、確認をお願いします",
    "messageUrl": "https://chat.google.com/room/AAA123/TTT456",
    "reason": "mention"
  }'

# 2. /health が公開ポートで 404 になることを確認
curl -i http://127.0.0.1:48732/health

# 3. 不正トークンが 401 になることを確認
curl -i -X POST "http://127.0.0.1:48732/webhooks/google-chat/${GOOGLE_CHAT_WEBHOOK_PATH_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"token":"wrong","message":"test"}'
```

---

## 6. 30 分後事前返信・リアクション確認（Bot 未起動キャンセル）

30 分の Sliding Window 待機後、Orca Webhook を呼び出す直前にオーナー個人の読み取り専用 OAuth トークンで Google Chat REST API を照会し、すでにオーナー本人が返信またはリアクション済みであれば **Orca Webhook を送信せずにキャンセル（Bot 未起動）** できます。

### 仕組みと安全性

1. **専用 OAuth トークン管理（Antigravity MCP と完全分離）**:
   - `~/.gemini/antigravity-cli/mcp_oauth_tokens.json` には一切アクセスしません。
   - `bridge-daemon` 専用の読み取り専用トークンを `data/google-chat-oauth.json`（パーミッション `0600`、`.gitignore` 対象）に保存し、期限切れ 60 秒前に自動リフレッシュします。
2. **SQLite 非保存・シークレット非漏洩**:
   - Google Chat のメッセージ・履歴・スペース一覧は SQLite や `pending.json` に一切保存しません（スペース解決キャッシュもメモリ上 10 分のみ）。
   - `client_secret` / `access_token` / `refresh_token` およびメッセージ本文はログや `/v1/health` ステータス API に出力しません。
3. **判定ルールとフェイルオープン**:
   - バッチ内最新メッセージ時刻（`anchorMs`）より **後** のオーナー返信（`spaces.messages.list`、同一スレッド限定）があれば `owner_reply` でキャンセルします。そのため「メンション 1 → オーナー返信 → 追加メンション 2」のケースはキャンセルせず配送します。
   - バッチ内メッセージ（直近最大 5 件）へのオーナーリアクション（`spaces.messages.reactions.list`）があれば `owner_reaction` でキャンセルします。
   - 他人・Bot の返信や別スレッドへの返信ではキャンセルしません。
   - API エラー・トークン失効・ネットワーク障害・スペース ID 解決不能時は警告ログのみ出し、取りこぼし防止のため従来通り Orca Webhook へ配送します（フェイルオープン）。

### セットアップ手順（デスクトップアプリ用 OAuth クライアント）

1. Google Cloud Console で **デスクトップ アプリ（Desktop app）** 用の OAuth 2.0 クライアントを作成し、JSON（`client_secret_*.json`）をダウンロードします。
2. 以下のコマンドでビルドおよび初期 OAuth 認可を実行します（PKCE + `127.0.0.1` 一時コールバック）：

```bash
pnpm run build
pnpm run gchat:auth -- --client-file /path/to/client_secret.json
```

3. 表示された認可 URL をブラウザで開き、オーナーの Google アカウントで承認すると、`./data/google-chat-oauth.json`（`0600`）へトークンと `ownerUserId` / `ownerEmail` が保存されます。
4. デフォルトでは `GOOGLE_CHAT_OAUTH_TOKEN_FILE`（`./data/google-chat-oauth.json`）が存在すれば事前確認が自動有効化されます。必要に応じて `.env` で調整できます：

```env
# auto（未設定時と同じ: トークンファイルが存在すれば有効）/ true / false
GOOGLE_CHAT_PRECHECK_ENABLED=auto
GOOGLE_CHAT_OAUTH_TOKEN_FILE=./data/google-chat-oauth.json
# gchat:auth 用のクライアント JSON パスを .env に控えておく場合（任意）
# GOOGLE_CHAT_OAUTH_CLIENT_FILE=/path/to/client_secret.json
# オーナー本人判定を上書きしたい場合のみ設定（通常は不要）
# GOOGLE_CHAT_OWNER_USER_ID=users/123456789012345678901
# GOOGLE_CHAT_OWNER_EMAIL=owner@example.com
```
