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
2. **読み取り専用 MCP サーバー登録**: `orca bot tools add` で `orca-social-bridge`（`list_conversations` / `get_recent_messages` / `get_message_context`）を登録（同一コマンドで既に登録済みの場合は自動でスキップ）
3. **Webhook Automation 作成**: `orca automations create` で `webhook.call` トリガー（`where="body.platform = discord" subject-from=body.conversationKey pick=body.platform,...`）の自動化を作成（対象 Bot に同名 Automation が既にある場合は自動でスキップ）

> [!NOTE]
> - Bot ホームディレクトリの自動解決を上書きしたい場合は `--bot-dir <path>` を指定できます。
> - Windows（PowerShell）環境では `orca.cmd` 経由だと二重引用符や改行を含む `--on` / `--prompt` 引数が破損するため、本スクリプトはネイティブの `orca.exe` を直接呼び出します。手動でコマンドを実行する場合も `orca` ではなく `orca.exe` を使用してください。

---

## 3. Webhook URL の取得（Copy URL 手順）

Orca CLI はセキュリティ上 Webhook の秘密 URL を出力しないため、Orca アプリ画面から取得します。

1. Orca アプリを開き、対象 Bot（例: **`連絡対応`**）の **Automations** 画面を開きます。
2. 作成された **`SNS新着 返信候補提示 (orca-social-bridge)`** を選択します。
3. トリガー設定（`webhook.call`）に表示されている **「Copy URL」** ボタンをクリックして Webhook URL をクリップボードへコピーします。
4. 本リポジトリ直下に `.env` を作成し（未作成なら `Copy-Item .env.example .env`）、コピーした URL と任意の認証トークンを設定します：

```env
HOST=127.0.0.1
PORT=48731
BRIDGE_TOKEN=<任意の長いランダム文字列を設定>
ORCA_WEBHOOK_URL=<Copy URL でコピーした Webhook URL>
DRY_RUN=0

# DM・自分宛てメンション以外の通常チャンネルも通知対象にしたい場合のみ指定
ALLOWED_CHANNEL_IDS=
```

> [!CAUTION]
> `.env` には `ORCA_WEBHOOK_URL` および `BRIDGE_TOKEN` が含まれます。チャット・ログ・Git コミットへ絶対に含めないでください（`.gitignore` により除外済み）。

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

1. 別アカウントから Discord の DM または自分宛てメンション（`@自分`）を送る。
2. 拡張 Side Panel の「ブリッジ送信成功」カウントが増え、約 5 秒（`DEBOUNCE_MS`）後にローカルブリッジから Orca Webhook へ配送される。
3. Orca の `連絡対応` Bot チャットに受信サマリと返信候補 2〜3 案が届く。
4. 次に別アカウントから DM を送り、5 秒以内に自分自身で返信すると、ローカルブリッジが自動キャンセルして Bot が起動しないことを確認する。
