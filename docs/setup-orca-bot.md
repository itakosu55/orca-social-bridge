# Orca Bot（`連絡対応` Bot 等）導入手順

本ドキュメントでは、`orca-social-bridge` を Orca の **`連絡対応` Bot**（または任意の Bot）へ接続し、Discord の DM・自分宛てメンション・指定チャンネルの新着に対して返信候補 2〜3 案を提示するまでの手順を説明します。

> [!IMPORTANT]
> Phase 1 では安全運用のため**自動送信は一切行いません**。Bot チャット上に提示された返信候補を確認し、オーナー自身で Discord へ貼り付けて送信してください。

---

## 1. 事前ビルド

リポジトリ直下で依存関係インストールとビルドを行います。

```bash
pnpm install
pnpm run build
```

---

## 2. 導入スクリプトのドライラン確認

まずは `--dry-run` で、配置先ファイルや実行される `orca` コマンドを確認します（このコマンドは既存の Bot 設定を一切変更しません）。

```bash
node orca/scripts/install-to-bot.mjs --bot "連絡対応" --dry-run
```

問題なければ `--dry-run` を外して実行します：

```bash
node orca/scripts/install-to-bot.mjs --bot "連絡対応"
```

これにより以下が実行されます：

1. **スキル配置**: `orca/skills/social-reply-assistant/SKILL.md` を対象 Bot の実ホームディレクトリ（`~/.orca/bots/*/bot.json` から自動解決。例: `連絡対応` Bot の場合は `~/.orca/bots/bot/skills/social-reply-assistant/SKILL.md`）へコピー
2. **読み取り専用 MCP サーバー登録**: `orca bot tools add` で `orca-social-bridge`（`--db-file <repo>/data/bridge.sqlite --bot-id <Bot UUID>` を WAL `PRAGMA query_only=ON` で直接参照する読み取り専用 6 ツール: `list_conversations` / `list_spaces` / `get_recent_messages` / `get_message_context` / `search_messages` / `get_channel_coverage`）を登録（同一コマンドで既に登録済みの場合は自動でスキップ）。Bot 名を変更しても不変の Bot UUID で識別され続けます。
3. **Webhook Automation 作成**: `orca automations create` で `webhook.call` トリガー（`where="body.platform = discord" subject-from=body.conversationKey pick=body.platform,...,body.timing`）の自動化を作成（対象 Bot に同名 Automation が既にある場合は自動でスキップ）

> [!NOTE]
> - Bot ホームディレクトリの自動解決を上書きしたい場合は `--bot-dir <path>` を指定できます。
> - Windows（PowerShell）環境では `orca.cmd` 経由だと二重引用符や改行を含む `--on` / `--prompt` 引数が破損するため、本スクリプトはネイティブの `orca.exe` を直接呼び出します。手動でコマンドを実行する場合も `orca` ではなく `orca.exe` を使用してください。

---

## 3. Webhook URL と Standard Webhooks 署名シークレットの設定

Orca CLI はセキュリティ上 Webhook の秘密 URL や署名シークレットを出力しないため、Orca アプリ画面から取得します。

1. Orca アプリを開き、対象 Bot（例: **`連絡対応`**）の **Automations** 画面を開きます。
2. 作成された **`SNS新着 返信候補提示 (orca-social-bridge)`** を選択します。
3. トリガー設定（`webhook.call`）に表示されている **「Copy URL」** ボタンをクリックして Webhook URL をクリップボードへコピーします。
4. Orca 側で **Standard Webhooks 署名検証**（`checks: standard signature`）を有効にしている場合は、同じ Automation 設定画面で署名シークレットを生成・コピーします（通常 `whsec_` で始まる Base64 文字列）。
   - 未有効のまま運用する場合は `ORCA_WEBHOOK_SECRET` を空欄のままにしておくと、署名ヘッダを付けずに送信します（後方互換）。
   - Standard Webhooks 署名検証が有効な状態で `ORCA_WEBHOOK_SECRET` が未設定だと、未署名 POST は Orca に拒否されるため必ず設定してください。
5. 本リポジトリ直下に `.env` を作成し（未作成なら `Copy-Item .env.example .env`）、コピーした URL・署名シークレット・任意の認証トークンを設定します：

```env
HOST=127.0.0.1
PORT=48731
BRIDGE_TOKEN=<任意の長いランダム文字列を設定>
ORCA_WEBHOOK_URL=<Copy URL でコピーした Webhook URL>
# Orca 側で Standard Webhooks 署名検証を有効にした場合のみ設定（未有効時は空欄可）
ORCA_WEBHOOK_SECRET=<Orca UI で生成・コピーした whsec_... シークレット>
DRY_RUN=0

# 通知フィルタ（既定: DM / グループ DM は ON、サーバーメンションはオプトイン制・Bot 除外 ON）
MENTION_GUILD_MODE=allowlist
# サーバーメンション通知を有効にしたいサーバー ID（`pnpm run spaces` で確認可）
ALLOWED_GUILD_IDS=
# DM・メンション以外の通常チャンネルも通知対象にしたい場合のみ指定
ALLOWED_CHANNEL_IDS=

# Phase 3: 30 分未反応通知（Sliding Window。テスト等で短縮したい場合は 5000 等を指定）
UNREPLIED_DELAY_MS=1800000
UNREPLIED_MAX_WAIT_MS=0

# Phase 2/3 SQLite データベースパス（既定 ./data/bridge.sqlite、既存 history.json は自動移行）
DB_FILE=./data/bridge.sqlite
# 保持日数（0 = 無制限保持）
DB_RETENTION_DAYS=0
```

> [!TIP]
> より詳細なチャンネル／サーバー／送信者除外や待機時間オーバーライドを設定したい場合は、`orca/templates/filters.example.json` をリポジトリ直下の `filters.local.json` へコピーして編集できます（`*.local.json` は `.gitignore` 済み）。観測済みサーバー ID は `pnpm run spaces`、拡張 Side Panel の「観測済みサーバー一覧」、または Bot へ `list_spaces` で質問して確認できます。

> [!CAUTION]
> `.env` には `ORCA_WEBHOOK_URL`、`ORCA_WEBHOOK_SECRET`、`BRIDGE_TOKEN` などの機密情報が含まれます。**チャット・AI へのメッセージ・Issue・ログ・Git コミットへ絶対に貼り付けないでください**（`.env` は `.gitignore` により除外済み）。ローカルブリッジ起動時のログには署名有効化フラグ（`webhookSigned=true/false`）のみが出力され、シークレット本体や署名値は出力されません。

---

## 4. ローカルブリッジ起動と Chrome 拡張設定

1. ローカルブリッジを起動します：
   ```bash
   pnpm run daemon
   ```
2. Chrome で `chrome://extensions/` を開き、デベロッパーモードを ON にして **`apps/browser-extension/dist`** を「パッケージ化されていない拡張機能を読み込む」で読み込みます。
3. 拡張アイコンをクリックして Side Panel を開き、**「ローカルブリッジ連携」** パネルに以下を入力します：
   - **捕捉イベントをローカルブリッジへ送信する**: チェック ON
   - **Bridge URL**: `http://127.0.0.1:48731`
   - **ローカル認証トークン**: `.env` の `BRIDGE_TOKEN`
4. **「設定を保存」→「接続テスト」** を押し、`接続成功（... / 認証 OK）` が表示されることを確認します。
5. Discord タブを選択して **「監視開始 (Attach)」** をクリックし、既に開いているタブなら一度 F5 で再読み込みします（`自分ユーザー ID（READY 受動取得）` が表示されれば準備完了です）。

---

## 5. 動作確認チェックリスト

1. **観測済みサーバー ID の確認とオプトイン設定（サーバーメンションも通知したい場合）**:
   - `pnpm run spaces`（または拡張 Side Panel の「観測済みサーバー一覧」）でサーバー ID を確認し、`filters.local.json` の `mentions.allowedGuilds` または `.env` の `ALLOWED_GUILD_IDS` へ追加する。
   - オプトイン外のサーバーでのメンションや Bot の発言は、ローカル SQLite（`search_messages`）へは記録されつつ、Webhook 通知は発火しないことを確認する。
2. 別アカウントから Discord の DM またはオプトイン済みサーバー宛てメンション（`@自分`）を送る。
3. 拡張 Side Panel の「ブリッジ送信成功」カウントが増え、設定した未反応待機時間（既定 30 分 = `UNREPLIED_DELAY_MS=1800000`、動作確認時は一時的に `5000` 等へ短縮可）後にローカルブリッジから Orca Webhook へ配送される。
4. Orca の `連絡対応` Bot チャットに経過時間（`timing`）付きの受信サマリと返信候補 2〜3 案が届く。
5. 次に別アカウントから DM を送り、待機時間内に **自分自身で返信**・**対象メッセージへリアクション付与**・**対象メッセージから新規スレッド作成** のいずれかを行うと、ローカルブリッジが自動キャンセルして Bot が起動しないことを確認する（既読だけではキャンセルされない）。
