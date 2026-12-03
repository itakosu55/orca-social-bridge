# アーキテクチャ設計（orca-social-bridge）

## 1. 全体構成

本システムは「ブラウザ側の完全受動読み取り」「ローカル常駐ブリッジでのフィルタ・集約・文脈保持」「Orca Bot での返信候補提示」の 3 層に責務を分離しています。

```text
[Discord Web タブ]
   │  chrome.debugger (CDP Network.enable / Network.getResponseBody のみ)
   ▼
[apps/browser-extension (Chrome MV3 拡張)]
   ├─ @orca-social-bridge/adapter-discord-cdp
   │    ・v9 zlib-stream / REST / READY・READY_SUPPLEMENTAL・RESUMED (selfUserId・Guild・DM・Group DM・自己所属ロール・ロールカタログ)
   │    ・MESSAGE_UPDATE (部分更新保護) / MESSAGE_DELETE / MESSAGE_DELETE_BULK / GUILD_MEMBER_UPDATE / GUILD_ROLE_*
   │    ・反応シグナル受動抽出: MESSAGE_REACTION_ADD (member.rolesのみ自己限定補完・PII非参照) / THREAD_CREATE (newly_created=true)
   │    ・REST GET クエリ(before/after/around/limit) カバレッジ観測 + /messages/search 受動取込
   │    ・replyTo / message_snapshots -> forwards[] (sourceJumpUrl) / attachments メタ・一過性ダウンロード URL & mentionedUsers 抽出
   └─ @orca-social-bridge/extension-core
        ・127.0.0.1 / localhost 限定 HTTP クライアント (Bearer 認証・原子バッチ送信)
   │
   ▼  POST http://127.0.0.1:48731/v1/events
[packages/bridge-daemon (ローカル常駐ブリッジ: 127.0.0.1 固定)]
   ├─ @orca-social-bridge/core
   │    ・ホワイトリスト検証 (parseNormalizedMessageEvent / parseSelfRoleUpdateEvent / parseMemberRoleUpdateEvent 等)
   │    ・SQLite + FTS5 ストア (SqliteHistoryStore: node:sqlite / WAL / user_directory / message_attachments / owner_activities / self_guild_roles / space_roles)
   │    ・添付ローカル自動保存・TTL/総容量クリーンアップ (AttachmentManager: DM/オプトイン限定・HTTPS CDN ホワイトリスト・SSRF 防止・0o700/0o600)
   │    ・RAM 限定 LRU+TTL 揮発キャッシュ (VolatileMemberRoleCache: 第三者ロール一時照合専用・非永続)
   │    ・Phase 1 history.json -> bridge.sqlite 初回自動移行 (migrateLegacyHistoryJsonToSqlite)
   │    ・フィルタ判定 (DM・Group DM / オプトイン許可サーバーの個人宛て＆ロール宛てメンション / allowedChannels / Bot既定除外)
   │    ・30 分未反応 Sliding Window & オーナー反応・同ロール他メンバー対応キャンセル & スリープ/再起動猶予 & SQLite再検証 (PendingTracker)
   └─ @orca-social-bridge/orca-sink
        ・Webhook クライアント (timing メタ付与・Standard Webhooks HMAC-SHA256 署名・指数バックオフリトライ)
        ・読み取り専用 MCP サーバー (WAL PRAGMA query_only=ON 直接読取:
          list_conversations / list_spaces / get_recent_messages / get_message_context / search_messages / get_channel_coverage / list_active_conversations / get_messages_in_range)
   │
   ▼  HTTP POST (ORCA_WEBHOOK_URL / 任意で Standard Webhooks 署名ヘッダ付与)
[Orca Bot (連絡対応 Bot 等)]
   ・webhook.call Automation で起動
   ・social-reply-assistant スキルに従い返信候補 2〜3 案提示・横断検索・未取得時ジャンプ URL 案内（自動送信禁止）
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
| `reason` | `"dm" \| "mention" \| "role_mention" \| "allowed_channel"` |
| `guild` | `{ id, name }` または `null` |
| `channel` | `{ id, name }` |
| `note` | 外部テキストを信頼できないデータとして扱うための注意書き |
| `messages` | 待機期間でまとまった今回の未反応メッセージ配列（`resolvedContent`, `resolvedMentions`, `forwards`, `attachments` [localPath/downloadStatus 含む], `triggerReason`, `matchedRoleIds`, `matchedRoleNames`, `peerCancelable` 含む） |
| `recentContext` | ローカル履歴ストアから抽出した発火時点の直近メッセージ（`resolvedContent`, `resolvedMentions` 含む・件数・文字数上限付き） |
| `capabilities` | `{ canAutoReply: false, canDraftInBrowser: false }` |
| `timing` | 任意（Phase 3）。`{ firstUnrepliedAt, lastMessageAt, dispatchedAt, unrepliedMinutes, delayMs, wasRestoredAfterRestart }` |

---

## 3. セキュリティ原則

1. **完全受動読み取り**:
   - Chrome 拡張は `Network.enable` と `Network.getResponseBody` のみを使用し、`Runtime.evaluate` / `Fetch.enable` / `Page.navigate` や Discord REST API への能動的呼び出しは行いません。
   - `host_permissions` は `http://127.0.0.1/*` と `http://localhost/*` のループバックのみに限定しています。
2. **機密情報の非収集・非漏洩**:
   - リクエスト・レスポンスの `Authorization`、`Cookie`、`Set-Cookie` ヘッダは一切参照しません。
   - Discord Gateway `READY` から抽出するのは `d.user.id`（`isSelf` / `mentionsSelf` 判定用）と Guild/Channel ID・名称のみとし、`session_id` / `resume_gateway_url` / `email` / `phone` / `token` は破棄します。
   - 添付ファイルは非機密メタ（`id`, `filename`, `contentType`, `size`, `width`, `height`, `description`）を保存し、署名パラメータを含む `url` / `proxy_url` は SQLite・`pending.json`・Webhook・MCP・ログへ一切保存/出力しません。DM / オプトインサーバー向けに拡張 → `bridge-daemon` 間でのみ `https://cdn.discordapp.com/...` / `https://media.discordapp.net/...` に厳密一致する一過性フィールド `transientDownloadUrl` を受け渡し、`bridge-daemon` がリダイレクト再検証・サイズ上限・`0o700`/`0o600` 権限・TTL/総容量自動掃除付きで非同期ダウンロードします。
   - URL 表示・保存時は `sanitizeUrl()` で userinfo および機密クエリパラメータを `[REDACTED]` 化します。
3. **ローカルブリッジの最小公開面**:
   - `bridge-daemon` は `127.0.0.1` のみにバインドし、`HOST` にそれ以外を指定した場合は起動エラーとします。
   - `POST /v1/events`、`GET /v1/conversations`、`GET /v1/conversations/active`、`GET /v1/spaces`、`GET /v1/roles`、`GET /v1/pending`、`GET /v1/messages`、`GET /v1/messages/range`、`GET /v1/search`、`GET /v1/coverage` はすべてタイミングセーフな `Authorization: Bearer <BRIDGE_TOKEN>` 認証を必須とします。
   - 反応イベント（`MESSAGE_REACTION_ADD` / `THREAD_CREATE`）はアダプタ側で `nick` / `avatar` / `email` 等の PII を一切読まず、非自己リアクションは即破棄してオーナー自身の反応のみ `owner_activities` に記録します。
   - 自分の所属ロール（`self_guild_roles`）は `READY` / `READY_SUPPLEMENTAL` / `GUILD_CREATE` / `GUILD_MEMBER_UPDATE` / 自分の `MESSAGE_CREATE`・`MESSAGE_REACTION_ADD` から受動観測のみで収集します（大規模サーバーで `READY` に自分エントリが含まれない場合は、そのサーバーで 1 回リアクションまたは発言すると即取得されます）。
   - 第三者の `authorRoleIds`（`d.member.roles`）および `memberRoles` は `bridge-daemon` の RAM 上の `VolatileMemberRoleCache`（上限 2,000 件・TTL 6 時間）でのみ一時照合し、SQLite・`pending.json`・`PassiveCdpSnapshot.messages`・ログへは一切保存・出力しません。
   - SQLite ストア（`data/bridge.sqlite`）は `bridge-daemon` が WAL モードで書き込み、`mcp-cli` は `PRAGMA query_only = ON` で読み取り専用アクセスします。オンラインセッション管理に使う `session_id` はローカル生成 UUID であり、Discord の `d.session_id` は一切保存しません。
4. **Standard Webhooks 署名による配送真正性検証（任意・設定時有効）**:
   - `.env` に `ORCA_WEBHOOK_SECRET`（Orca UI の Automation 設定で生成・コピーした `whsec_...` 等）を設定すると、Node 標準の `node:crypto` のみで Standard Webhooks 仕様に準拠した 3 ヘッダ（`webhook-id`, `webhook-timestamp`, `webhook-signature`）を自動付与します。
   - 鍵デコードは `whsec_` プレフィックス除去後の Base64 デコード（プレフィックスなし時は厳密な Base64 ならデコード、それ以外は UTF-8 バイト列）を行い、送信ボディと完全一致する UTF-8 JSON 文字列に対して `HMAC-SHA256(key, "${webhook-id}.${webhook-timestamp}.${rawBody}")` を `v1,<base64>` 形式で署名します。
   - 指数バックオフリトライ時は同一の `webhook-id` を維持し、再送時の現在 Unix 秒で `webhook-timestamp` と `webhook-signature` を再計算します。`ORCA_WEBHOOK_SECRET` 未設定時は署名ヘッダを付与しない後方互換動作とします。
   - `ORCA_WEBHOOK_SECRET` 本体・デコード鍵・`webhook-signature` 値はログおよびエラー出力へ一切含めません（チャット・ログ・Git へも貼り付け禁止）。
5. **プロンプトインジェクション対策・自動送信禁止**:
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
