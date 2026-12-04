# Google Chat 外部 Webhook 受信＆30分未返信待機ガイド

オーナーの個人 Google Chat 宛てメンション通知を **Google Workspace Studio（Send a webhook）** からローカル PC の `orca-social-bridge` へ連携し、30 分の未返信待機後に **Orca Webhook（`Inbox Router`）** へ配送する手順です。

> [!IMPORTANT]
> Google Chat の履歴検索・前後文脈取得・オーナー返信済み確認は Antigravity / Orca に接続した公式 Google Chat MCP（`chatmcp.googleapis.com/mcp/v1self`）で行うため、**Google Chat のメッセージは SQLite（`bridge.sqlite`）および `pending.json` に一切保存しません**（完全インメモリ処理）。

---

## 1. アーキテクチャ

```text
[Google Workspace Studio (Send a webhook)]
   │  HTTPS POST /webhooks/google-chat/<GOOGLE_CHAT_WEBHOOK_PATH_SECRET>
   │  Body: { "token": "<GOOGLE_CHAT_WEBHOOK_BODY_TOKEN>", "spaceName": ..., "message": ... }
   ▼
[Tailscale Funnel (パス限定公開)]
   │  --set-path /webhooks/google-chat -> http://127.0.0.1:48732/webhooks/google-chat
   ▼
[Google Chat 外部 Webhook リスナー (127.0.0.1:48732)]  ※既存 127.0.0.1:48731 とは完全ポート分離
   │  ・POST /webhooks/google-chat/<PATH_SECRET> のみ許可（/health 等は 404/405）
   │  ・二重認証（パスシークレット + ボディ token/secret 定数時間照合）
   │  ・64KB 上限 / application/json 必須 / レート制限 (60 req/min)
   │  ・token / secret を即時剥離（SQLite 非保存）
   ▼
[GoogleChatPendingQueue (メモリ上のみ・30 分 Sliding Window)]
   │  ・同一 conversationKey（space + thread）を集約（最大 20 件 / 最大待機 2 時間）
   ▼
[OrcaWebhookClient (Standard Webhooks 署名 + 指数バックオフリトライ)]
   │  HTTPS POST (GOOGLE_CHAT_ORCA_WEBHOOK_URL または ORCA_WEBHOOK_URL)
   ▼
[Orca Automation: Inbox Router (webhook.call, where="body.platform = google_chat")]
   └─ 公式 Google Chat MCP (chatmcp.googleapis.com/mcp/v1self) で返信済み確認・前後文脈取得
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
- **Content-Type**: `application/json`
- **JSON Body テンプレート例**:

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
> テンプレート変数が空文字になる場合でも、`sender` → `"Unknown"`、`spaceName` → `"Google Chat"`、`sentAt` → 受信時刻 ISO 文字列へ自動補完されます（ただし本文 `message` / `text` / `content` がすべて空の場合は `400` になります）。`messageUrl` は `https://chat.google.com/...` または `https://mail.google.com/...` のみ保持され、それ以外のスキーム・ドメインは破棄されます。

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
