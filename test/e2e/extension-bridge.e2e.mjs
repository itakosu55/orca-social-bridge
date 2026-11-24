#!/usr/bin/env node
// 実 Chromium (Playwright) による一気通貫 E2E 検証スクリプト:
// ビルド済み apps/browser-extension/dist を実 Chromium で読み込み、
// モック Discord ページ（WS zlib-stream + REST） → 拡張機能 → 実稼働ローカル bridge-daemon → モック Orca Webhook
// の全経路と、DM / メンション / 転送 / 添付 / 通常チャンネル抑止 / オーナー返信キャンセル / 機密非漏洩を検証する。

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { constants as zlibConstants, createDeflate } from 'node:zlib';
import { chromium } from 'playwright-core';
import { createBridgeServer, loadBridgeConfig } from '../../packages/bridge-daemon/dist/index.js';

const EXTENSION_DIR = resolve(process.cwd(), 'apps/browser-extension/dist');

const DUMMY_SECRETS = [
  'E2E_SECRET_AUTH_TOKEN_XYZ',
  'E2E_SECRET_COOKIE_VAL_ABC',
  'E2E_SECRET_SESSION_ID_555',
  'E2E_SECRET_WS_QUERY_TOK_321',
  'e2e_owner_secret@example.com',
  '+819099998888',
  'E2E_SECRET_ATT_EX_PARAM',
  'E2E_SECRET_ATT_HM_PARAM',
  'E2E_SECRET_FWD_SIGNED_TOK',
  'E2E_SECRET_EMBED_TOK',
];

const E2E_BRIDGE_TOKEN = 'e2e-local-bridge-token-do-not-leak-777';

function buildWsFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createZlibStreamEmitter() {
  const deflate = createDeflate();
  const chunks = [];
  deflate.on('data', (c) => chunks.push(c));
  return {
    async encode(obj) {
      chunks.length = 0;
      await new Promise((res, rej) => {
        deflate.write(JSON.stringify(obj), (err) => {
          if (err) return rej(err);
          deflate.flush(zlibConstants.Z_SYNC_FLUSH, () => res());
        });
      });
      return Buffer.concat(chunks);
    },
    end() {
      deflate.end();
    },
  };
}

/**
 * ローカルにインストール済みの Playwright Chromium または Chrome 実行ファイルを検出する。
 */
function findBrowserExecutable() {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const pwRoot = join(localAppData, 'ms-playwright');
  if (existsSync(pwRoot)) {
    const dirs = readdirSync(pwRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']) {
        const candidate = join(pwRoot, dir, rel);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  const fallbacks = [
    join(process.env.ProgramFiles ?? '', 'Google/Chrome/Application/chrome.exe'),
    join(process.env['ProgramFiles(x86)'] ?? '', 'Google/Chrome/Application/chrome.exe'),
    join(localAppData, 'Google/Chrome/Application/chrome.exe'),
  ];
  for (const p of fallbacks) {
    if (p && existsSync(p)) {
      return p;
    }
  }
  return null;
}

/**
 * モック Orca Webhook サーバーを起動する。
 */
async function startMockOrcaWebhookServer() {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        // 無視
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const webhookSockets = new Set();
  server.on('connection', (sock) => {
    webhookSockets.add(sock);
    sock.on('close', () => webhookSockets.delete(sock));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/webhooks/e2e-orca-secret`,
    received,
    close: () =>
      new Promise((r) => {
        for (const sock of webhookSockets) {
          sock.destroy();
        }
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

/**
 * モック Discord ページ（HTTP REST + WS zlib-stream）を起動する。
 */
async function startMockDiscordServer() {
  let trafficTriggered = false;
  let trafficDone = false;

  const mockHtml = `<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"><title>Mock Discord Web (E2E)</title></head>
<body>
  <h1>Mock Discord Web (E2E)</h1>
  <pre id="log"></pre>
  <script>
    const logEl = document.getElementById('log');
    function log(m) { logEl.textContent += m + '\\n'; }
    let started = false;

    async function runTraffic() {
      if (started) return;
      started = true;
      const wsOrigin = location.origin.replace(/^http/, 'ws');

      // 1) まず REST 履歴取得（recentContext に載るが Webhook 通知は発火しない）
      await fetch('/api/v9/channels/dm-e2e-1/messages?limit=20', {
        headers: { Authorization: 'Bearer ${DUMMY_SECRETS[0]}' },
      });
      log('REST dm history fetched');

      // 2) WS zlib-stream で READY + 各 MESSAGE_CREATE シナリオを順番に受信
      await new Promise((resolve) => {
        const ws = new WebSocket(wsOrigin + '/?encoding=json&v=9&compress=zlib-stream&token=${DUMMY_SECRETS[3]}');
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('message', (ev) => log('WS recv bytes=' + ev.data.byteLength));
        ws.addEventListener('close', () => resolve());
        setTimeout(resolve, 4000);
      });

      await fetch('/control/done', { method: 'POST' });
      log('E2E mock traffic done');
    }

    const poll = setInterval(async () => {
      try {
        const res = await fetch('/control/status');
        const st = await res.json();
        if (st.triggered) {
          clearInterval(poll);
          await runTraffic();
        }
      } catch {}
    }, 80);
  </script>
</body>
</html>`;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/channels/@me/dm-e2e-1' || url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `discord_sess=${DUMMY_SECRETS[1]}; Path=/; HttpOnly`,
      });
      res.end(mockHtml);
      return;
    }

    if (url.pathname === '/control/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ triggered: trafficTriggered, done: trafficDone }));
      return;
    }

    if (url.pathname === '/control/done' && req.method === 'POST') {
      trafficDone = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === '/api/v9/channels/dm-e2e-1/messages') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify([
          {
            id: 'rest-dm-hist-1',
            channel_id: 'dm-e2e-1',
            author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
            content: '昨日の件、資料を後ほど送りますね',
            timestamp: '2026-11-24T09:00:00.000Z',
          },
        ]),
      );
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  const activeSockets = new Set();
  server.on('connection', (sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  });

  server.on('upgrade', async (req, socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
    socket.on('error', () => {});
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const emitter = createZlibStreamEmitter();
    try {
      const frames = [
        // 1) READY（selfUserId + PII + Guild/DM マップ）
        {
          op: 0,
          t: 'READY',
          s: 1,
          d: {
            session_id: DUMMY_SECRETS[2],
            user: {
              id: 'self-owner-999',
              username: 'owner',
              email: DUMMY_SECRETS[4],
              phone: DUMMY_SECRETS[5],
            },
            guilds: [
              {
                id: 'guild-e2e-1',
                properties: { name: 'E2E検証サーバー' },
                channels: [{ id: 'ch-guild-1', type: 0, name: 'general' }],
                threads: [],
              },
            ],
            private_channels: [
              { id: 'dm-e2e-1', type: 1 },
              { id: 'dm-e2e-cancel', type: 1 },
            ],
          },
        },
        // 2) DM 新着 1 通目（添付ファイルメタ付き・署名 URL は漏洩しないこと）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 2,
          d: {
            id: 'ws-dm-1',
            channel_id: 'dm-e2e-1',
            author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
            content: 'E2E DM 1通目: 見積書を添付します',
            attachments: [
              {
                id: 'att-e2e-1',
                filename: 'estimate.pdf',
                content_type: 'application/pdf',
                size: 40960,
                description: '11月分見積書',
                url: `https://cdn.discordapp.com/attachments/1/2/estimate.pdf?ex=${DUMMY_SECRETS[6]}&hm=${DUMMY_SECRETS[7]}`,
              },
            ],
            timestamp: '2026-11-24T12:00:01.000Z',
          },
        },
        // 3) DM 新着 2 通目（転送 message_snapshots 付き・1通目とデバウンス集約される）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 3,
          d: {
            id: 'ws-dm-2',
            channel_id: 'dm-e2e-1',
            author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
            content: '',
            message_reference: {
              type: 1,
              channel_id: 'origin-ch-5',
              guild_id: 'origin-g-5',
              message_id: 'origin-m-5',
            },
            message_snapshots: [
              {
                message: {
                  content: 'E2E 転送本文: 明日の14時で確定しました',
                  timestamp: '2026-11-24T11:30:00.000Z',
                  attachments: [
                    {
                      id: 'att-fwd-e2e',
                      filename: 'agenda.png',
                      content_type: 'image/png',
                      size: 8192,
                      width: 800,
                      height: 600,
                      url: `https://cdn.discordapp.com/fwd?token=${DUMMY_SECRETS[8]}`,
                    },
                  ],
                  embeds: [
                    {
                      title: '会議リンク',
                      description: 'オンライン会議室',
                      url: `https://meet.example.com/room?token=${DUMMY_SECRETS[9]}`,
                    },
                  ],
                },
              },
            ],
            timestamp: '2026-11-24T12:00:02.000Z',
          },
        },
        // 4) 無視される通常サーバーメッセージ（メンションなし・allowlist 外）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 4,
          d: {
            id: 'ws-guild-ignored',
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-charlie', username: 'charlie' },
            content: 'E2E 通常雑談メッセージ（通知対象外）',
            timestamp: '2026-11-24T12:00:03.000Z',
          },
        },
        // 5) サーバーでの自分宛てメンション（通知対象 reason='mention'）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 5,
          d: {
            id: 'ws-guild-mention',
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-bob', username: 'bob', global_name: 'ボブ' },
            content: '<@self-owner-999> E2E メンション確認お願いします',
            mentions: [{ id: 'self-owner-999', username: 'owner' }],
            timestamp: '2026-11-24T12:00:04.000Z',
          },
        },
        // 6) オーナー返信キャンセルケース（DM 2 へ他人から送信 → 直後に self-owner-999 が返信）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 6,
          d: {
            id: 'ws-cancel-incoming',
            channel_id: 'dm-e2e-cancel',
            author: { id: 'u-bob', username: 'bob' },
            content: 'E2E キャンセル対象のメッセージ',
            timestamp: '2026-11-24T12:00:05.000Z',
          },
        },
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 7,
          d: {
            id: 'ws-cancel-owner-reply',
            channel_id: 'dm-e2e-cancel',
            author: { id: 'self-owner-999', username: 'owner' },
            content: '今すぐ対応しました！',
            timestamp: '2026-11-24T12:00:06.000Z',
          },
        },
      ];

      for (const frame of frames) {
        const compressed = await emitter.encode(frame);
        socket.write(buildWsFrame(0x2, compressed));
        await new Promise((r) => setTimeout(r, 45));
      }

      emitter.end();
      await new Promise((r) => setTimeout(r, 150));
      socket.write(buildWsFrame(0x8, Buffer.alloc(0)));
      socket.end();
    } catch {
      socket.destroy();
    }
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    origin: `http://127.0.0.1:${port}`,
    triggerTraffic() {
      trafficTriggered = true;
    },
    isTrafficDone() {
      return trafficDone;
    },
    close: () =>
      new Promise((r) => {
        for (const sock of activeSockets) {
          sock.destroy();
        }
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

async function runE2E() {
  if (!existsSync(resolve(EXTENSION_DIR, 'manifest.json'))) {
    throw new Error(`ビルド済み拡張機能が見つかりません: ${EXTENSION_DIR}（先に pnpm run build を実行してください）`);
  }

  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    throw new Error('Chromium / Chrome 実行ファイルが見つかりませんでした。');
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'osb-e2e-'));
  const userDataDir = join(tempDir, 'chrome-profile');
  const historyFile = join(tempDir, 'history.json');
  const pendingFile = join(tempDir, 'pending.json');

  const mockWebhook = await startMockOrcaWebhookServer();
  const mockDiscord = await startMockDiscordServer();

  const daemonConfig = loadBridgeConfig(
    {
      HOST: '127.0.0.1',
      PORT: '0',
      BRIDGE_TOKEN: E2E_BRIDGE_TOKEN,
      ORCA_WEBHOOK_URL: mockWebhook.url,
      DRY_RUN: '0',
      DEBOUNCE_MS: '450',
      MAX_WAIT_MS: '1200',
      HISTORY_FILE: historyFile,
      PENDING_FILE: pendingFile,
    },
    { envFile: '__nonexistent__.env' },
  );
  const bridgeDaemon = createBridgeServer({ config: daemonConfig });
  const daemonInfo = await bridgeDaemon.start();

  console.log(`[e2e] Browser: ${executablePath}`);
  console.log(`[e2e] Extension: ${EXTENSION_DIR}`);
  console.log(`[e2e] Bridge Daemon: ${daemonInfo.url}`);
  console.log(`[e2e] Mock Discord: ${mockDiscord.origin}`);

  let context = null;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      executablePath,
      headless: true,
      args: [
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
      ],
    });

    // 拡張機能の Service Worker 起動を待機して extensionId を取得
    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
    }
    const swUrl = new URL(sw.url());
    const extensionOrigin = `${swUrl.protocol}//${swUrl.host}`;
    console.log(`[e2e] Extension loaded: ${extensionOrigin}`);

    // モック Discord ページをタブで開く
    const mockPage = await context.newPage();
    await mockPage.goto(`${mockDiscord.origin}/channels/@me/dm-e2e-1`, { waitUntil: 'domcontentloaded' });

    // Side Panel HTML を独立ページとして開き、UI から設定保存・接続テスト・アタッチを実行
    const uiPage = await context.newPage();
    await uiPage.goto(`${extensionOrigin}/sidepanel/sidepanel.html`, { waitUntil: 'domcontentloaded' });
    await uiPage.waitForSelector('#bridge-url');

    // ローカルブリッジ設定を UI 経由で入力・保存・接続テスト
    await uiPage.check('#bridge-enabled');
    await uiPage.fill('#bridge-url', daemonInfo.url);
    await uiPage.fill('#bridge-token', E2E_BRIDGE_TOKEN);
    await uiPage.click('#bridge-save-btn');
    await uiPage.waitForFunction(
      () => document.getElementById('bridge-feedback')?.textContent?.includes('保存しました'),
      { timeout: 5000 },
    );

    await uiPage.click('#bridge-test-btn');
    await uiPage.waitForFunction(
      () => document.getElementById('bridge-feedback')?.textContent?.includes('接続成功'),
      { timeout: 5000 },
    );
    console.log('[e2e] Bridge connection test passed from Side Panel UI');

    // タブ一覧からモックタブを特定し、実 chrome.debugger.attach + Network.enable を実行
    const attachResult = await uiPage.evaluate(async (origin) => {
      for (let i = 0; i < 20; i += 1) {
        const tabsRes = await chrome.runtime.sendMessage({ type: 'LIST_TABS' });
        const target = tabsRes?.tabs?.find((t) => t.url.startsWith(origin));
        if (target) {
          return await chrome.runtime.sendMessage({ type: 'ATTACH_TAB', tabId: target.id });
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      return { ok: false, error: 'モックタブが見つかりません' };
    }, mockDiscord.origin);

    if (!attachResult?.ok) {
      throw new Error(`ATTACH_TAB 失敗: ${JSON.stringify(attachResult)}`);
    }
    console.log('[e2e] chrome.debugger attached to Mock Discord tab');

    // モック Discord のトラフィックを開始
    mockDiscord.triggerTraffic();
    for (let i = 0; i < 60; i += 1) {
      if (mockDiscord.isTrafficDone()) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!mockDiscord.isTrafficDone()) {
      throw new Error('モック Discord 通信の完了待機がタイムアウトしました');
    }

    // 拡張→ブリッジ送信とデバウンス完了（450ms + 余裕）を待機
    await new Promise((r) => setTimeout(r, 1200));
    await bridgeDaemon.tracker.whenIdle();

    // 拡張機能の状態・storage・UI テキストを取得
    const extCapture = await uiPage.evaluate(async () => {
      const stateRes = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
      const sessionStorage = await chrome.storage.session.get(null);
      return {
        envelope: stateRes,
        sessionStorage,
        uiText: document.body.innerText,
      };
    });

    const historyFileRaw = existsSync(historyFile) ? readFileSync(historyFile, 'utf8') : '';
    const webhooks = mockWebhook.received;

    console.log(`[e2e] Delivered webhooks count: ${webhooks.length}`);
    console.log(
      '[e2e] Delivered webhook summaries:',
      JSON.stringify(
        webhooks.map((w) => ({
          conversationKey: w.conversationKey,
          scope: w.scope,
          reason: w.reason,
          msgIds: w.messages.map((m) => m.id),
          ctxIds: w.recentContext.map((c) => c.id),
        })),
      ),
    );

    const dmHook = webhooks.find((w) => w.conversationKey === 'discord:channel:dm-e2e-1');
    const mentionHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-guild-1');
    const cancelHook = webhooks.find((w) => w.conversationKey === 'discord:channel:dm-e2e-cancel');

    const assertions = [
      [extCapture.envelope.state.selfUserId === 'self-owner-999', 'READY から selfUserId を受動取得できていること'],
      [extCapture.envelope.bridgeStats.sentOk >= 7, '拡張機能からローカルブリッジへ全イベントが送信成功していること'],
      [extCapture.envelope.bridgeStats.sentErrors === 0, 'ブリッジ送信エラーが 0 件であること'],
      [webhooks.length === 2, `モック Orca Webhook 配送件数が期待通り 2 件であること（実際=${webhooks.length}）`],
      [Boolean(dmHook), 'DM バッチがモック Orca Webhook に届いていること'],
      [dmHook?.schemaVersion === '1' && dmHook?.platform === 'discord' && dmHook?.source === 'browser-cdp', 'DM Webhook のトップレベル固定項目が正しいこと'],
      [dmHook?.scope === 'dm' && dmHook?.reason === 'dm', 'DM Webhook の scope/reason が dm であること'],
      [
        JSON.stringify(dmHook?.messages.map((m) => m.id)) === JSON.stringify(['ws-dm-1', 'ws-dm-2']),
        'DM 連投 2 通がデバウンスで 1 つの Webhook にまとまっていること',
      ],
      [
        dmHook?.messages[0]?.attachments?.[0]?.filename === 'estimate.pdf' &&
          dmHook?.messages[0]?.attachments?.[0]?.contentType === 'application/pdf',
        'DM メッセージの attachments メタ情報が届いていること',
      ],
      [
        dmHook?.messages[1]?.forwards?.[0]?.content === 'E2E 転送本文: 明日の14時で確定しました' &&
          dmHook?.messages[1]?.forwards?.[0]?.attachments?.[0]?.filename === 'agenda.png',
        'DM メッセージの message_snapshots 転送内容・転送添付が届いていること',
      ],
      [
        dmHook?.recentContext?.some((c) => c.id === 'rest-dm-hist-1'),
        'REST 履歴メッセージが recentContext として添付されていること',
      ],
      [
        dmHook?.capabilities?.canAutoReply === false && dmHook?.capabilities?.canDraftInBrowser === false,
        'capabilities が自動送信不可になっていること',
      ],
      [Boolean(mentionHook), '自分宛てメンションがモック Orca Webhook に届いていること'],
      [
        mentionHook?.scope === 'guild' &&
          mentionHook?.reason === 'mention' &&
          mentionHook?.guild?.id === 'guild-e2e-1' &&
          mentionHook?.guild?.name === 'E2E検証サーバー' &&
          mentionHook?.channel?.name === 'general',
        'メンション Webhook の Guild / Channel 解決結果が正しいこと',
      ],
      [
        JSON.stringify(mentionHook?.messages.map((m) => m.id)) === JSON.stringify(['ws-guild-mention']),
        '通常サーバーメッセージ (ws-guild-ignored) は Webhook に含まれず、メンションのみ含まれること',
      ],
      [
        mentionHook?.recentContext?.some((c) => c.id === 'ws-guild-ignored'),
        '無視された通常サーバーメッセージは履歴ストアには保存され recentContext で参照できること',
      ],
      [!cancelHook, 'オーナー返信によりキャンセルされた DM (dm-e2e-cancel) が Webhook へ一切届いていないこと'],
      [
        extCapture.uiText.includes('E2E 転送本文: 明日の14時で確定しました'),
        'Side Panel UI 上に転送メッセージ内容が表示されていること',
      ],
      [
        extCapture.uiText.includes('estimate.pdf'),
        'Side Panel UI 上に添付ファイルメタ情報が表示されていること',
      ],
    ];

    for (const [ok, label] of assertions) {
      if (!ok) {
        throw new Error(`E2E アサーション失敗: ${label}`);
      }
    }

    // 機密非漏洩チェック（拡張状態・session storage・UI テキスト・履歴 JSON・Webhook ペイロードのすべて）
    const leakTargets = JSON.stringify({
      extCapture,
      historyFileRaw,
      webhooks,
    });
    for (const secret of [...DUMMY_SECRETS, E2E_BRIDGE_TOKEN]) {
      if (leakTargets.includes(secret)) {
        throw new Error(`機密情報漏洩を検出しました: ${secret}`);
      }
    }

    // デタッチ確認
    const detachRes = await uiPage.evaluate(async () => chrome.runtime.sendMessage({ type: 'DETACH_TAB' }));
    if (!detachRes?.ok || detachRes.state?.status !== 'idle') {
      throw new Error(`DETACH_TAB 失敗: ${JSON.stringify(detachRes)}`);
    }

    console.log('[e2e] PASS: 拡張機能 → ローカルブリッジ → モック Orca Webhook 全 E2E アサーション＆機密非漏洩チェック合格！');
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    await bridgeDaemon.stop().catch(() => {});
    await mockDiscord.close().catch(() => {});
    await mockWebhook.close().catch(() => {});
    try {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows でプロセス終了直後のロックが残る場合は無視
    }
  }
}

runE2E().catch((err) => {
  console.error('[e2e] FAIL:', err);
  process.exit(1);
});
