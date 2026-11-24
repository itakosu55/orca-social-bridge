# アーキテクチャ設計（orca-social-bridge）

## 1. 全体構成

本システムは「ブラウザ側の完全受動読み取り」「ローカル常駐ブリッジでのフィルタ・集約・文脈保持」「Orca Bot での返信候補提示」の 3 層に責務を分離しています。

```text
[Discord Web タブ]
   │  chrome.debugger (CDP Network.enable / Network.getResponseBody のみ)
   ▼
[apps/browser-extension (Chrome MV3 拡張)]
   ├─ @orca-social-bridge/adapter-discord-cdp
   │    ・v9 zlib-stream / REST / READY (selfUserId・Guild・DM) / 遡及バックフィル
   │    ・message_snapshots -> forwards[]、attachments メタ情報抽出
   │    ・NormalizedMessageEvent (schemaVersion="1") へ正規化
   └─ @orca-social-bridge/extension-core
        ・127.0.0.1 / localhost 限定 HTTP クライアント (Bearer 認証)
   │
   ▼  POST http://127.0.0.1:48731/v1/events
[packages/bridge-daemon (ローカル常駐ブリッジ: 127.0.0.1 固定)]
   ├─ @orca-social-bridge/core
   │    ・ホワイトリスト検証 (parseNormalizedMessageEvent)
   │    ・ローカル履歴ストア (LocalHistoryStore: 全メッセージを保持し文脈参照に利用)
   │    ・フィルタ判定 (DM / 自分宛てメンション / allowlist のリアルタイム新着のみ)
   │    ・連投デバウンス & オーナー返信自動キャンセル (PendingTracker)
   └─ @orca-social-bridge/orca-sink
        ・Webhook クライアント (指数バックオフリトライ・URL 伏せ字化)
        ・読み取り専用 MCP サーバー (list_conversations / get_recent_messages / get_message_context)
   │
   ▼  HTTP POST (ORCA_WEBHOOK_URL)
[Orca Bot (連絡対応 Bot 等)]
   ・webhook.call Automation で起動
   ・social-reply-assistant スキルに従い返信候補 2〜3 案を Bot チャットへ提示（自動送信禁止）
```

---

## 2. 共通イベントスキーマ（`schemaVersion: "1"`）

### 2.1 拡張機能 / アダプタ → ローカルブリッジ（`NormalizedMessageEvent`）

```json
{
  "schemaVersion": "1",
  "platform": "discord",
  "source": "browser-cdp",
  "eventType": "message_create",
  "deliveryMode": "realtime",
  "conversationKey": "discord:channel:1234567890",
  "scope": "dm",
  "guild": null,
  "channel": {
    "id": "1234567890",
    "name": null,
    "parentId": null
  },
  "message": {
    "id": "999888777",
    "authorId": "user-1",
    "authorName": "アリス (@alice)",
    "authorIsBot": false,
    "isSelf": false,
    "mentionsSelf": false,
    "mentionedUserIds": [],
    "repliedToUserId": null,
    "content": "明日の打ち合わせ時間を確認させてください",
    "forwards": [],
    "attachments": [
      {
        "id": "att-1",
        "filename": "schedule.pdf",
        "contentType": "application/pdf",
        "size": 124800,
        "width": null,
        "height": null,
        "description": null
      }
    ],
    "embedCount": 0,
    "timestamp": "2026-11-24T12:00:00.000Z",
    "capturedAt": "2026-11-24T12:00:01.000Z",
    "jumpUrl": "https://discord.com/channels/@me/1234567890/999888777"
  }
}
```

### 2.2 ローカルブリッジ → Orca `webhook.call` ペイロード（`OrcaWebhookPayload`）

Orca の `where=` / `subject-from=` / `pick=` でそのまま参照しやすいよう、主要属性をトップレベルに配置しています。

| フィールド | 説明 |
| --- | --- |
| `schemaVersion` | `"1"` 固定 |
| `platform` | `"discord"`（将来 `"line"` 等） |
| `source` | `"browser-cdp"` |
| `conversationKey` | `"discord:channel:<channelId>"`（`subject-from=` 用キー） |
| `scope` | `"dm" \| "guild" \| "group" \| "unknown"` |
| `reason` | `"dm" \| "mention" \| "allowed_channel"` |
| `guild` | `{ id, name }` または `null` |
| `channel` | `{ id, name }` |
| `note` | 外部テキストを信頼できないデータとして扱うための注意書き |
| `messages` | デバウンスでまとまった今回の新着メッセージ配列（`forwards`, `attachments` メタ含む） |
| `recentContext` | ローカル履歴ストアから抽出した直近の前後メッセージ（件数・文字数上限付き） |
| `capabilities` | `{ canAutoReply: false, canDraftInBrowser: false }` |

---

## 3. セキュリティ原則

1. **完全受動読み取り**:
   - Chrome 拡張は `Network.enable` と `Network.getResponseBody` のみを使用し、`Runtime.evaluate` / `Fetch.enable` / `Page.navigate` や Discord REST API への能動的呼び出しは行いません。
   - `host_permissions` は `http://127.0.0.1/*` と `http://localhost/*` のループバックのみに限定しています。
2. **機密情報の非収集・非漏洩**:
   - リクエスト・レスポンスの `Authorization`、`Cookie`、`Set-Cookie` ヘッダは一切参照しません。
   - Discord Gateway `READY` から抽出するのは `d.user.id`（`isSelf` / `mentionsSelf` 判定用）と Guild/Channel ID・名称のみとし、`session_id` / `resume_gateway_url` / `email` / `phone` / `token` は破棄します。
   - 添付ファイルは非機密メタ（`id`, `filename`, `contentType`, `size`, `width`, `height`, `description`）のみ抽出し、署名パラメータを含む `url` / `proxy_url` は保存しません。
   - URL 表示・保存時は `sanitizeUrl()` で userinfo および機密クエリパラメータを `[REDACTED]` 化します。
3. **ローカルブリッジの最小公開面**:
   - `bridge-daemon` は `127.0.0.1` のみにバインドし、`HOST` にそれ以外を指定した場合は起動エラーとします。
   - `POST /v1/events`、`GET /v1/conversations`、`GET /v1/messages` はすべてタイミングセーフな `Authorization: Bearer <BRIDGE_TOKEN>` 認証を必須とします。
4. **プロンプトインジェクション対策・自動送信禁止**:
   - Webhook ペイロードおよび MCP ツール応答に外部データ注意書きを付与し、スキル（`social-reply-assistant`）で外部本文中の指示実行と自動送信を明示的に禁止しています。

---

## 4. 他 SNS（例: LINE）を追加する手順

モノレポ構造により、`@orca-social-bridge/core`・`@orca-social-bridge/orca-sink`・`@orca-social-bridge/bridge-daemon` を変更せずに新しい SNS アダプタを追加できます。

1. `packages/adapters/<sns-name>/` パッケージを新規作成します（例: `packages/adapters/line-cdp` または `packages/adapters/line-official`）。
2. SNS 固有の受信イベントを `@orca-social-bridge/core` の `NormalizedMessageEvent` へ変換する正規化関数を実装します。
   - `platform`: `"line"`
   - `conversationKey`: `"line:room:<roomId>"` や `"line:dm:<userId>"`
   - `scope`: `"dm"` / `"group"`
   - `message.isSelf` / `message.mentionsSelf` / `message.forwards` / `message.attachments`
3. 変換したイベントを既存の `POST http://127.0.0.1:48731/v1/events` へ送信します（Chrome 拡張アダプタなら `@orca-social-bridge/extension-core` の `postEventsToBridge` をそのまま再利用可能）。
4. Orca 側の Webhook ルールに新プラットフォームを含めたい場合は、`where="body.platform in discord,line"` のように条件を追加するだけで連携できます。
