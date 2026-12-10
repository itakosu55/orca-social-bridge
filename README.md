<p align="center">
  <img src="assets/brand/logo.svg" width="96" height="96" alt="orca-social-bridge" />
</p>

<h1 align="center">orca-social-bridge</h1>

<p align="center">
  マルチ SNS 対応の<strong>完全受動読み取りローカルブリッジ</strong>および <strong>Orca Bot 連携</strong>モノレポです（Phase 3: 30 分未反応 Sliding Window・リアクション／スレッド作成反応検知・サーバーメンションのオプトイン化 + SQLite/FTS5 横断検索・カバレッジ管理 → Orca <code>連絡対応</code> Bot 連携）。
</p>

- **SNS 非依存コア + アダプタ分離**: 今後の LINE 等の SNS 追加を見据え、共通イベントスキーマ・フィルタ・30 分未反応タイマー・SQLite+FTS5 履歴ストア（`@orca-social-bridge/core`）と SNS 固有アダプタ（`@orca-social-bridge/adapter-discord-cdp`）を分離しています。
- **完全受動読み取り・機密非漏洩**: Chrome 拡張（Manifest V3）は `chrome.debugger`（CDP `Network.enable` / `Network.getResponseBody`）による受動監視のみを行い、Discord 内部 API の直接呼び出し・UI 自動操作・自動送信は一切行いません。`Authorization`・Cookie・トークン・Discord `session_id`・`member` PII・メール・電話番号・署名付き添付 URL は保存・送信・表示しません。
- **ハイブリッド検索・カバレッジ・周辺文脈導線（Phase 2）**:
  - Node.js 組み込み `node:sqlite`（WAL + FTS5 `trigram` + 1〜2文字 `LIKE` フォールバック）により、サーバー横断・DM 横断検索をローカルで高速実行します（ネイティブビルド不要・ゼロ依存）。
  - Gateway（`MESSAGE_UPDATE` 部分更新保護 / `MESSAGE_DELETE` / `MESSAGE_DELETE_BULK` / `READY`・`RESUMED` オンラインセッション追跡）と REST（`/channels/{id}/messages` の `before`/`after`/`around`/`limit` 連続区間マージ、`/guilds/{id}/messages/search`・`/channels/{id}/messages/search` の受動取込）を統合管理します。
  - リプライ（`replyTo`）・転送（`forwards[]`）の周辺文脈がローカル未取得の場合は Discord ジャンプ URL を案内し、オーナーが開いた際の `messages?around=<id>&limit=50` をそのまま受動取り込みします。
- **30 分未反応通知・反応検知・サーバーメンション オプトイン ＆ ロール宛て通知（Phase 3 / Phase 4）**:
  - ローカル SQLite への受動保存・横断検索は**全サーバー・全チャンネル・Bot 発言を含め常に維持**します。
  - 一方 Orca Bot への Webhook 通知は、**DM（グループ DM 含む）・オプトイン許可済みサーバーの自分宛て／自分所属ロール宛てメンション・明示許可チャンネル（`allowedChannels`）** のリアルタイム新着（Bot 発言は既定除外、`@everyone` / `@here` は既定除外）に限定します。
  - 通知対象メッセージを受信すると最後の通知対象メッセージから **既定 30 分（`UNREPLIED_DELAY_MS=1800000`）の Sliding Window** で待機し、待機中にオーナー自身の **同一チャンネル返信**・**対象メッセージへのリアクション付与**・**メッセージ起点スレッド作成**・**スレッド内返信** を検知した場合は通知を自動キャンセルします（既読のみ・リアクション解除ではキャンセルしません）。
  - **ロール宛てメンション（Phase 4）**: 待機中に**同ロールの他メンバー**が同一チャンネルで発言・対象メッセージへリプライ・起点スレッド作成／スレッド内返信を行った場合は、自分の保留を自動キャンセルします（明示リプライ時は対象メッセージと同一依頼者の以前連投分のみキャンセルし、別依頼者の別件保留は残します。個人宛てメンションや `noPeerCancelRoleIds` 指定ロールはキャンセル対象外）。他メンバー対応後に改めて自分個人宛てメンション／直接リプライが来た場合は、通常通り個人宛て（`mention`）として通知対象になります。
  - **大規模サーバーでの自己ロール取得**: 自己所属ロールは受動観測のみで自動取得・SQLite 保存されます。大規模サーバー等で `READY` に自分エントリが含まれず `pnpm run spaces` 上で `selfRoles: 0` のままになっている場合は、該当サーバーで **1 回リアクションまたは発言** するだけで即座に取得されます。
  - 再起動や PC スリープ復帰時は 15 秒の猶予（`STARTUP_GRACE_MS`）後に SQLite の最新状態（削除・編集・`owner_activities`・REST backfill 自分返信・自己ロール状態）を再検証してから配送します。

---

## ディレクトリ構成

```text
orca-social-bridge/
├── pnpm-workspace.yaml
├── package.json
├── .env.example
├── docs/
│   ├── architecture.md            # 全体構成・共通スキーマ・セキュリティ原則・他 SNS 追加手順
│   └── setup-orca-bot.md          # 連絡対応 Bot 等への導入手順（Copy URL 手順含む）
├── packages/
│   ├── core/                      # スキーマ・サニタイズ・フィルタ・デバウンス・ローカル履歴ストア
│   ├── orca-sink/                 # Orca Webhook クライアント・読み取り専用 MCP サーバー
│   ├── bridge-daemon/             # ローカル常駐ブリッジ（127.0.0.1 限定バインド・Bearer 認証）
│   ├── extension-core/            # 拡張機能向けローカルブリッジ送信クライアント・設定管理
│   └── adapters/
│       └── discord-cdp/           # Discord Web v9 CDP 受動アダプタ（zlib-stream / REST / 転送 / 添付メタ）
├── apps/
│   └── browser-extension/         # Chrome MV3 拡張機能（`pnpm run build` で `dist/` へロード可能出力）
├── orca/
│   ├── skills/social-reply-assistant/SKILL.md
│   ├── templates/                 # Automation プロンプト雛形・フィルタ設定例
│   └── scripts/install-to-bot.mjs # Bot 導入補助スクリプト（--dry-run 対応）
└── test/                          # Vitest 単体・結合テスト + 実 Chromium Playwright E2E
```

---

## クイックスタート

### 前提条件

- **Node.js 22.13 以上**（推奨: Node.js 24+、`node:sqlite` + FTS5 組み込み利用）
- **pnpm 10 以上**
- Google Chrome または Chromium

### 1. 依存インストールとビルド

```bash
pnpm install
pnpm run build
```

ビルドが完了すると、Chrome にそのまま読み込める拡張機能が `apps/browser-extension/dist/` に生成されます。

### 2. `.env` の準備とローカルブリッジ起動

```bash
cp .env.example .env
# PowerShell の場合: Copy-Item .env.example .env
```

`.env` に以下を設定します（`ORCA_WEBHOOK_URL` が空または `DRY_RUN=1` の場合は送信せずログ出力のみ行います）。

- `BRIDGE_TOKEN`: Chrome 拡張とローカルブリッジ間の認証トークン（任意の長いランダム文字列）
- `ORCA_WEBHOOK_URL`: Orca の Bot Automation 作成後に「Copy URL」で取得した Webhook URL（手順は [docs/setup-orca-bot.md](docs/setup-orca-bot.md) を参照）
- `ORCA_WEBHOOK_SECRET`: 任意。Orca の Automation 側で Standard Webhooks 署名検証（`standard signature`）を有効化している場合に、Orca UI で生成・コピーしたシークレット（`whsec_...`）を設定します。設定時のみ `webhook-id` / `webhook-timestamp` / `webhook-signature` ヘッダを自動付与します（**機密情報のためチャット・ログ・Git 等へ絶対に貼り付けないでください**）。
- `MENTION_GUILD_MODE` / `ALLOWED_GUILD_IDS`: Phase 3 よりサーバーメンション通知は既定オプトイン制（`allowlist`、未指定時はサーバーメンション通知なし）です。`pnpm run spaces` または拡張 Side Panel の「観測済みサーバー一覧」で確認した Guild ID を `.env` の `ALLOWED_GUILD_IDS` または `./filters.local.json`（`orca/templates/filters.example.json` 参照）へ設定してください。オプトイン済みサーバー内の自分所属ロール宛てメンションは既定で通知対象となり、`pnpm run spaces --roles <guildId>` でロール ID と状態を確認できます（除外したいロールは `EXCLUDE_ROLE_IDS` / `mentions.roles.excludeRoleIds`、全員必須ロールは `NO_PEER_CANCEL_ROLE_IDS` / `mentions.roles.noPeerCancelRoleIds` へ設定）。
- `ALLOWED_CHANNEL_IDS`: DM・許可サーバーメンション以外に追加監視したいチャンネル ID（カンマ区切り・任意）
- `UNREPLIED_DELAY_MS`: 最後の通知対象メッセージから Webhook 通知までの待機時間（既定: `1800000` = 30 分）
- `DB_FILE`: Phase 2/3 SQLite データベースパス（既定: `./data/bridge.sqlite`。既存の `./data/history.json` があれば初回起動時に自動移行します）
- `DB_RETENTION_DAYS`: メッセージ保持日数（既定 `0` = 無制限保持。正の整数を指定した場合のみ古いメッセージを自動パージ）

ローカルブリッジを起動します（`127.0.0.1:48731` のみ待受）：

```bash
pnpm run daemon
```

### 3. Chrome 拡張機能の読み込み

1. Chrome で `chrome://extensions/` を開き、右上の **「デベロッパー モード」** を ON にします。
2. **「パッケージ化されていない拡張機能を読み込む」** をクリックし、`apps/browser-extension/dist` フォルダを選択します。
3. ツールバーの拡張アイコンをクリックして Side Panel を開きます。
4. **「ローカルブリッジ連携」** パネルに以下を入力し、**「設定を保存」→「接続テスト」** で正常接続を確認します。
   - 連携チェックボックス: ON
   - Bridge URL: `http://127.0.0.1:48731`
   - ローカル認証トークン: `.env` の `BRIDGE_TOKEN`
5. 対象タブ一覧から Discord タブを選択して **「監視開始 (Attach)」** をクリックします（既に開いていたタブの場合は一度 F5 で再読み込みすると、Gateway `READY` から自分のユーザー ID と全チャンネル対応表が初回から捕捉されます）。

### 4. Orca Bot（`連絡対応` Bot 等）への導入

詳細は [docs/setup-orca-bot.md](docs/setup-orca-bot.md) を参照してください。まずは `--dry-run` で導入内容を確認できます：

```bash
node orca/scripts/install-to-bot.mjs --bot "連絡対応" --dry-run
```

### 5. Gmail ローカルポーラー連携（任意・既定 OFF）

3 層ノイズ対策・未返信／未アーカイブ 30 分遅延（または即時ラベル発火）付きで対象メールのみを Orca Webhook (`platform="gmail"`) へ送信できます（メール本文は SQLite に保存しません）。

1. `orca/templates/gmail-filter-config.example.json` を `./data/gmail-filter-config.json` へコピーし、許可送信元・ドメイン・転送宛先・ラベルを編集します（実行中ホットリロード対応）。
2. Gmail 読み取り専用 OAuth トークンを取得します（`./data/google-chat-oauth.json` が既にあれば `client_id` / `client_secret` を自動引き継ぎします）：
   ```bash
   pnpm run build
   pnpm run gmail:auth
   ```
3. `.env` に `GMAIL_POLL_ENABLED=true` と `ORCA_GMAIL_WEBHOOK_URL`（および必要に応じ `ORCA_GMAIL_WEBHOOK_SECRET`、`GMAIL_DELAY_MINUTES=30`）を設定して `pnpm run daemon` を起動し、`GET http://127.0.0.1:48731/v1/health` の `stats.gmailPoller` で状態を確認します。

---

## 開発・検証コマンド

| コマンド | 内容 |
| --- | --- |
| `pnpm run typecheck` | 全ワークスペースおよびテストの TypeScript 型チェック |
| `pnpm run build` | 全パッケージの TypeScript ビルド + Chrome 拡張機能の esbuild バンドル |
| `pnpm run check:extension` | ビルド済み拡張機能 JS ファイルの構文チェック（`node --check`） |
| `pnpm test` | Vitest 単体・結合テストの実行 |
| `pnpm run test:e2e` | 実 Chromium（Playwright）による拡張 → ローカルブリッジ → モック Orca Webhook 一気通貫 E2E |
| `pnpm run daemon` | ローカル常駐ブリッジの起動（`127.0.0.1` 限定） |
| `pnpm run spaces` | 観測済み Discord サーバー・チャンネル ID とオプトイン状態の読み取り専用一覧表示 |
| `pnpm run gchat:auth` | Google Chat 読み取り専用 OAuth 認可 CLI |
| `pnpm run gmail:auth` | Gmail 読み取り専用 OAuth 認可 CLI（`gmail-oauth` でも実行可） |
| `pnpm run mcp` | 読み取り専用 MCP サーバー（stdio / JSON-RPC）の単体起動 |
