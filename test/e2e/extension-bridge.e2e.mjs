#!/usr/bin/env node
// 実 Chromium (Playwright) による一気通貫 E2E 検証スクリプト（Phase 1 + Phase 2 全経路）:
// ビルド済み apps/browser-extension/dist を実 Chromium で読み込み、
// モック Discord ページ（WS zlib-stream + REST 履歴/検索/around）→ 拡張機能 → 実稼働ローカル bridge-daemon (SQLite+FTS5)
// → MCP サーバー (WAL query_only 直読) / モック Orca Webhook の全経路と、
// DM / メンション / リプライ / 転送 / 添付 / 編集(部分更新保護含む) / 削除 / 検索受動取込 / 欠損→around補完 /
// オーナー返信キャンセル / .sqlite・.sqlite-wal 生バイト機密非漏洩を検証する。

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { constants as zlibConstants, createDeflate } from 'node:zlib';
import { chromium } from 'playwright-core';
import { createSafeLogger, SqliteHistoryStore } from '../../packages/core/dist/index.js';
import { createSqliteDataProvider, McpHistoryServer } from '../../packages/orca-sink/dist/index.js';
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
  'E2E_SECRET_REACTION_MEMBER_PII',
  'E2E_SECRET_MERGED_MEMBER_NICK',
  'E2E_SECRET_PEER_MEMBER_NICK',
  'E2E_SECRET_GMU_MEMBER_NICK',
];

const E2E_BRIDGE_TOKEN = 'e2e-local-bridge-token-do-not-leak-777';

// 2026-11-24 ベースの決定的な Discord Snowflake ID 群
const SF_GUILD_ROLE_E2E = '1310000000000009001';
const SF_ROLE_DEV = '1310000000000009101';
const SF_ROLE_OPS = '1310000000000009102';
const SF_ROLE_OTHER = '1310000000000009103';
const SF_DM_HIST_OLD = '1310000000000000100';
const SF_DM_HIST_NEW = '1310000000000000150';
const SF_SEARCH_GUILD_B2 = '1310000000000000498';
const SF_SEARCH_GUILD_B1 = '1310000000000000499';
const SF_SEARCH_GUILD_HIT = '1310000000000000500';
const SF_SEARCH_GUILD_A1 = '1310000000000000501';
const SF_SEARCH_GUILD_A2 = '1310000000000000502';
const SF_SEARCH_DM_HIT = '1310000000000000510';
const SF_GUILD_EDITABLE = '1310000000000000600';
const SF_GUILD_DELETABLE = '1310000000000000610';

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

function findBrowserExecutable() {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const pwRoot = join(localAppData, 'ms-playwright');
  if (localAppData && existsSync(pwRoot)) {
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

  const linuxPwRoot = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(linuxPwRoot)) {
    const dirs = readdirSync(linuxPwRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const candidate = join(linuxPwRoot, dir, rel);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  const fallbacks = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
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

async function startMockDiscordServer() {
  let trafficTriggered = false;
  let trafficDone = false;
  let aroundTriggered = false;
  let aroundDone = false;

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
    let aroundStarted = false;

    async function runTraffic() {
      if (started) return;
      started = true;
      const wsOrigin = location.origin.replace(/^http/, 'ws');

      // 1) REST 履歴取得（最新 + before ページングで連続カバレッジマージ検証）
      await fetch('/api/v9/channels/dm-e2e-1/messages?limit=50', {
        headers: { Authorization: 'Bearer ${DUMMY_SECRETS[0]}' },
      });
      await fetch('/api/v9/channels/dm-e2e-1/messages?before=${SF_DM_HIST_NEW}&limit=50', {
        headers: { Authorization: 'Bearer ${DUMMY_SECRETS[0]}' },
      });
      log('REST dm history + before fetched');

      // 2) WS zlib-stream で READY + 新着・リプライ・部分更新・編集・削除・キャンセルを受信
      await new Promise((resolve) => {
        const ws = new WebSocket(wsOrigin + '/?encoding=json&v=9&compress=zlib-stream&token=${DUMMY_SECRETS[3]}');
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('message', (ev) => log('WS recv bytes=' + ev.data.byteLength));
        ws.addEventListener('close', () => resolve());
        setTimeout(resolve, 4500);
      });

      // 3) Phase 2: サーバー検索・DM 検索の受動取り込み（Webhook 不発・カバレッジ対象外）
      await fetch('/api/v9/guilds/guild-e2e-1/messages/search?content=仕様合意', {
        headers: { Authorization: 'Bearer ${DUMMY_SECRETS[0]}' },
      });
      await fetch('/api/v9/channels/dm-e2e-1/messages/search?content=領収書', {
        headers: { Authorization: 'Bearer ${DUMMY_SECRETS[0]}' },
      });
      log('REST guild & dm search fetched');

      await fetch('/control/done', { method: 'POST' });
      log('E2E mock traffic done');
    }

    async function runAroundJump() {
      if (aroundStarted) return;
      aroundStarted = true;
      // オーナーがジャンプ URL を開いた際に Discord クライアントが発火する around=50 取得を模擬
      await fetch('/api/v9/channels/ch-guild-1/messages?around=${SF_SEARCH_GUILD_HIT}&limit=50', {
        headers: { Authorization: 'Bearer ${DUMMY_SECRETS[0]}' },
      });
      await fetch('/control/around-done', { method: 'POST' });
      log('REST around jump fetched');
    }

    const poll = setInterval(async () => {
      try {
        const res = await fetch('/control/status');
        const st = await res.json();
        if (st.triggered && !started) {
          await runTraffic();
        }
        if (st.aroundTriggered && !aroundStarted) {
          await runAroundJump();
          clearInterval(poll);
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
      res.end(
        JSON.stringify({
          triggered: trafficTriggered,
          done: trafficDone,
          aroundTriggered,
          aroundDone,
        }),
      );
      return;
    }

    if (url.pathname === '/control/done' && req.method === 'POST') {
      trafficDone = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === '/control/around-done' && req.method === 'POST') {
      aroundDone = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === '/api/v9/channels/dm-e2e-1/messages') {
      const before = url.searchParams.get('before');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      if (before === SF_DM_HIST_NEW) {
        res.end(
          JSON.stringify([
            {
              id: SF_DM_HIST_OLD,
              channel_id: 'dm-e2e-1',
              author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
              content: '一昨日の初回相談メッセージです',
              timestamp: '2026-11-23T09:00:00.000Z',
            },
          ]),
        );
      } else {
        res.end(
          JSON.stringify([
            {
              id: SF_DM_HIST_NEW,
              channel_id: 'dm-e2e-1',
              author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
              content: '昨日の件、資料を後ほど送りますね',
              timestamp: '2026-11-24T09:00:00.000Z',
            },
          ]),
        );
      }
      return;
    }

    if (url.pathname === '/api/v9/guilds/guild-e2e-1/messages/search') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          total_results: 1,
          messages: [
            [
              {
                id: SF_SEARCH_GUILD_HIT,
                channel_id: 'ch-guild-1',
                guild_id: 'guild-e2e-1',
                author: { id: 'u-bob', username: 'bob', global_name: 'ボブ' },
                content: 'Phase 2 の仕様合意メモをここに残します',
                hit: true,
                timestamp: '2026-11-20T10:00:00.000Z',
              },
            ],
          ],
        }),
      );
      return;
    }

    if (url.pathname === '/api/v9/channels/dm-e2e-1/messages/search') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          total_results: 1,
          messages: [
            [
              {
                id: SF_SEARCH_DM_HIT,
                channel_id: 'dm-e2e-1',
                author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
                content: '先月分の領収書 PDF を送付しました',
                hit: true,
                timestamp: '2026-11-10T08:00:00.000Z',
              },
            ],
          ],
        }),
      );
      return;
    }

    if (url.pathname === '/api/v9/channels/ch-guild-1/messages' && url.searchParams.get('around') === SF_SEARCH_GUILD_HIT) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify([
          {
            id: SF_SEARCH_GUILD_A2,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
            content: '後文脈2: 承知しました！',
            timestamp: '2026-11-20T10:02:00.000Z',
          },
          {
            id: SF_SEARCH_GUILD_A1,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-charlie', username: 'charlie' },
            content: '後文脈1: 異論ありません',
            timestamp: '2026-11-20T10:01:00.000Z',
          },
          {
            id: SF_SEARCH_GUILD_HIT,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-bob', username: 'bob', global_name: 'ボブ' },
            content: 'Phase 2 の仕様合意メモをここに残します',
            timestamp: '2026-11-20T10:00:00.000Z',
          },
          {
            id: SF_SEARCH_GUILD_B1,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
            content: '前文脈1: 決まった内容をまとめてもらえますか？',
            timestamp: '2026-11-20T09:59:00.000Z',
          },
          {
            id: SF_SEARCH_GUILD_B2,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-bob', username: 'bob', global_name: 'ボブ' },
            content: '前文脈2: 会議お疲れ様でした',
            timestamp: '2026-11-20T09:58:00.000Z',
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
                channels: [
                  { id: 'ch-guild-1', type: 0, name: 'general' },
                  { id: 'ch-guild-2', type: 0, name: 'alerts' },
                  { id: 'ch-guild-thread-cancel', type: 0, name: 'threads-demo' },
                ],
                threads: [],
              },
              {
                id: 'guild-e2e-optout',
                properties: { name: 'E2Eオプトアウトサーバー' },
                channels: [{ id: 'ch-optout-1', type: 0, name: 'community' }],
                threads: [],
              },
              {
                id: SF_GUILD_ROLE_E2E,
                properties: { name: 'E2Eロール検証サーバー' },
                channels: [
                  { id: 'ch-role-a', type: 0, name: 'role-handoff' },
                  { id: 'ch-role-b', type: 0, name: 'role-ops' },
                  { id: 'ch-role-everyone', type: 0, name: 'announcements' },
                ],
                roles: [
                  { id: SF_ROLE_DEV, name: 'dev' },
                  { id: SF_ROLE_OPS, name: 'ops' },
                  { id: SF_ROLE_OTHER, name: 'design' },
                ],
                threads: [],
              },
            ],
            merged_members: [
              [],
              [],
              [
                {
                  user_id: 'self-owner-999',
                  nick: DUMMY_SECRETS[11],
                  roles: [SF_ROLE_DEV, SF_ROLE_OPS],
                },
              ],
            ],
            private_channels: [
              { id: 'dm-e2e-1', type: 1 },
              { id: 'dm-e2e-cancel', type: 1 },
              { id: 'dm-e2e-bot', type: 1 },
              { id: 'dm-e2e-react', type: 1 },
            ],
          },
        },
        // 2) DM 新着 1 通目（添付メタ + リプライ付き）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 2,
          d: {
            id: '1310000000000000701',
            channel_id: 'dm-e2e-1',
            author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
            content: 'E2E DM 1通目: 見積書を添付します',
            message_reference: {
              type: 0,
              channel_id: 'dm-e2e-1',
              message_id: SF_DM_HIST_NEW,
            },
            referenced_message: {
              id: SF_DM_HIST_NEW,
              channel_id: 'dm-e2e-1',
              author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
              content: '昨日の件、資料を後ほど送りますね',
              timestamp: '2026-11-24T09:00:00.000Z',
            },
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
            id: '1310000000000000702',
            channel_id: 'dm-e2e-1',
            author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
            content: '',
            message_reference: {
              type: 1,
              channel_id: 'origin-ch-5',
              guild_id: 'origin-g-5',
              message_id: '1310000000000000005',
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
        // 4) 通常サーバーメッセージ（部分更新＋編集テスト対象・通知対象外）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 4,
          d: {
            id: SF_GUILD_EDITABLE,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-charlie', username: 'charlie' },
            content: '編集前の雑談メッセージ（火曜日予定）',
            timestamp: '2026-11-24T12:00:03.000Z',
          },
        },
        // 4b) Embed 展開の部分 MESSAGE_UPDATE（content 欠落で元本文を壊さないこと）
        {
          op: 0,
          t: 'MESSAGE_UPDATE',
          s: 5,
          d: {
            id: SF_GUILD_EDITABLE,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            embeds: [{ title: '展開リンク見出し', url: `https://docs.example.test/?token=${DUMMY_SECRETS[9]}` }],
          },
        },
        // 4c) テキスト編集 MESSAGE_UPDATE（FTS5 が最新文言へ追従すること）
        {
          op: 0,
          t: 'MESSAGE_UPDATE',
          s: 6,
          d: {
            id: SF_GUILD_EDITABLE,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-charlie', username: 'charlie' },
            content: '編集後の雑談メッセージ（水曜日へ変更済）',
            edited_timestamp: '2026-11-24T12:00:03.500Z',
          },
        },
        // 4d) 削除される通常メッセージ + 直後に MESSAGE_DELETE
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 7,
          d: {
            id: SF_GUILD_DELETABLE,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-charlie', username: 'charlie' },
            content: 'すぐ削除されるテスト発言です',
            timestamp: '2026-11-24T12:00:03.800Z',
          },
        },
        {
          op: 0,
          t: 'MESSAGE_DELETE',
          s: 8,
          d: {
            id: SF_GUILD_DELETABLE,
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
          },
        },
        // 5) サーバーでの自分宛てメンション（通知対象 reason='mention'）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 9,
          d: {
            id: '1310000000000000705',
            channel_id: 'ch-guild-1',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-bob', username: 'bob', global_name: 'ボブ' },
            content: '<@self-owner-999> E2E メンション確認お願いします',
            mentions: [{ id: 'self-owner-999', username: 'owner' }],
            timestamp: '2026-11-24T12:00:04.000Z',
          },
        },
        // 6) オーナー返信キャンセルケース
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 10,
          d: {
            id: '1310000000000000706',
            channel_id: 'dm-e2e-cancel',
            author: { id: 'u-bob', username: 'bob' },
            content: 'E2E キャンセル対象のメッセージ',
            timestamp: '2026-11-24T12:00:05.000Z',
          },
        },
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 11,
          d: {
            id: '1310000000000000707',
            channel_id: 'dm-e2e-cancel',
            author: { id: 'self-owner-999', username: 'owner' },
            content: '今すぐ対応しました！',
            timestamp: '2026-11-24T12:00:06.000Z',
          },
        },
        // 7) Phase 3: オプトアウトサーバー宛てメンション（SQLite保存のみ・Webhook非発火）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 12,
          d: {
            id: '1310000000000000710',
            channel_id: 'ch-optout-1',
            guild_id: 'guild-e2e-optout',
            author: { id: 'u-bob', username: 'bob', global_name: 'ボブ' },
            content: '<@self-owner-999> オプトアウト外サーバーのメンション記録',
            mentions: [{ id: 'self-owner-999', username: 'owner' }],
            timestamp: '2026-11-24T12:00:07.000Z',
          },
        },
        // 8) Phase 3: Bot 発言（DM・サーバーメンションともに SQLite 保存のみ・Webhook 非発火）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 13,
          d: {
            id: '1310000000000000711',
            channel_id: 'dm-e2e-bot',
            author: { id: 'bot-e2e-1', username: 'deploy-bot', bot: true },
            content: 'E2E Bot DM 通知（DB記録のみ対象）',
            timestamp: '2026-11-24T12:00:08.000Z',
          },
        },
        // 9) Phase 3: リアクションキャンセル（DM 新着 → 自分リアクション → Webhook 非発火、member PII 非漏洩）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 14,
          d: {
            id: '1310000000000000720',
            channel_id: 'dm-e2e-react',
            author: { id: 'u-alice', username: 'alice' },
            content: 'リアクションで完了予定のメッセージ',
            timestamp: '2026-11-24T12:00:09.000Z',
          },
        },
        {
          op: 0,
          t: 'MESSAGE_REACTION_ADD',
          s: 15,
          d: {
            user_id: 'self-owner-999',
            channel_id: 'dm-e2e-react',
            message_id: '1310000000000000720',
            emoji: { id: null, name: '👍' },
            member: { nick: DUMMY_SECRETS[10] },
          },
        },
        // 10) Phase 3: メッセージ起点スレッド作成キャンセル（newly_created=true → Webhook 非発火）
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 16,
          d: {
            id: '1310000000000000730',
            channel_id: 'ch-guild-thread-cancel',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-bob', username: 'bob' },
            content: '<@self-owner-999> スレッドを作って対応する案件',
            mentions: [{ id: 'self-owner-999', username: 'owner' }],
            timestamp: '2026-11-24T12:00:10.000Z',
          },
        },
        {
          op: 0,
          t: 'THREAD_CREATE',
          s: 17,
          d: {
            id: '1310000000000000730',
            type: 11,
            guild_id: 'guild-e2e-1',
            parent_id: 'ch-guild-thread-cancel',
            owner_id: 'self-owner-999',
            name: '対応スレッド',
            newly_created: true,
          },
        },
        // 11) Phase 3: 既存スレッド同期（newly_created=false）では誤キャンセルされず Webhook 発火すること
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 18,
          d: {
            id: '1310000000000000731',
            channel_id: 'ch-guild-2',
            guild_id: 'guild-e2e-1',
            author: { id: 'u-bob', username: 'bob' },
            content: '<@self-owner-999> 既存スレッド同期では消えないメンション',
            mentions: [{ id: 'self-owner-999', username: 'owner' }],
            timestamp: '2026-11-24T12:00:11.000Z',
          },
        },
        {
          op: 0,
          t: 'THREAD_CREATE',
          s: 19,
          d: {
            id: '1310000000000000731',
            type: 11,
            guild_id: 'guild-e2e-1',
            parent_id: 'ch-guild-2',
            owner_id: 'self-owner-999',
            name: '既存スレッド同期',
            newly_created: false,
          },
        },
        // 12) Phase 4 シナリオ A: @dev ロール宛て -> 同ロール他メンバー応答(キャンセル) -> 引き継ぎ @自分 メンション -> Webhook 発火 (reason='mention')
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 20,
          d: {
            id: '1310000000000000801',
            channel_id: 'ch-role-a',
            guild_id: SF_GUILD_ROLE_E2E,
            author: { id: 'u-alice', username: 'alice' },
            content: '<@&1310000000000009101> 調査お願いします',
            mention_roles: [SF_ROLE_DEV],
            timestamp: '2026-11-24T12:00:12.000Z',
          },
        },
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 21,
          d: {
            id: '1310000000000000802',
            channel_id: 'ch-role-a',
            guild_id: SF_GUILD_ROLE_E2E,
            author: { id: 'u-peer-dev', username: 'peerdev' },
            member: { nick: DUMMY_SECRETS[12], roles: [SF_ROLE_DEV] },
            content: 'こちらで一次確認しました！',
            timestamp: '2026-11-24T12:00:12.200Z',
          },
        },
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 22,
          d: {
            id: '1310000000000000803',
            channel_id: 'ch-role-a',
            guild_id: SF_GUILD_ROLE_E2E,
            author: { id: 'u-peer-dev', username: 'peerdev' },
            member: { nick: DUMMY_SECRETS[12], roles: [SF_ROLE_DEV] },
            content: '<@self-owner-999> 権限が必要になったので引き継ぎお願いします',
            mentions: [{ id: 'self-owner-999', username: 'owner' }],
            timestamp: '2026-11-24T12:00:12.400Z',
          },
        },
        // 13) Phase 4 シナリオ B: @ops ロール宛て -> 他メンバーリアクションのみ＆別ロール発言のみ -> キャンセルされず role_mention 発火
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 23,
          d: {
            id: '1310000000000000811',
            channel_id: 'ch-role-b',
            guild_id: SF_GUILD_ROLE_E2E,
            author: { id: 'u-bob', username: 'bob' },
            content: '<@&1310000000000009102> 本番アラート確認してください',
            mention_roles: [SF_ROLE_OPS],
            timestamp: '2026-11-24T12:00:13.000Z',
          },
        },
        {
          op: 0,
          t: 'MESSAGE_REACTION_ADD',
          s: 24,
          d: {
            user_id: 'u-peer-ops',
            channel_id: 'ch-role-b',
            message_id: '1310000000000000811',
            guild_id: SF_GUILD_ROLE_E2E,
            emoji: { id: null, name: '👀' },
            member: { nick: DUMMY_SECRETS[10], roles: [SF_ROLE_OPS] },
          },
        },
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 25,
          d: {
            id: '1310000000000000812',
            channel_id: 'ch-role-b',
            guild_id: SF_GUILD_ROLE_E2E,
            author: { id: 'u-designer', username: 'designer' },
            member: { nick: DUMMY_SECRETS[12], roles: [SF_ROLE_OTHER] },
            content: 'デザイン側では影響なさそうです',
            timestamp: '2026-11-24T12:00:13.300Z',
          },
        },
        // 14) Phase 4 シナリオ C: @everyone (mention_everyone: true) -> SQLite 保存のみ・Webhook 不発
        {
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 26,
          d: {
            id: '1310000000000000821',
            channel_id: 'ch-role-everyone',
            guild_id: SF_GUILD_ROLE_E2E,
            author: { id: 'u-bob', username: 'bob' },
            content: '@everyone E2E 全員宛てアナウンス保存テスト',
            mention_roles: [],
            mention_everyone: true,
            timestamp: '2026-11-24T12:00:14.000Z',
          },
        },
        // 15) 第三者 GUILD_MEMBER_UPDATE の PII 非漏洩検証
        {
          op: 0,
          t: 'GUILD_MEMBER_UPDATE',
          s: 27,
          d: {
            guild_id: SF_GUILD_ROLE_E2E,
            user: { id: 'u-peer-gmu', username: 'gmu', email: 'gmu@secret.test' },
            nick: DUMMY_SECRETS[13],
            roles: [SF_ROLE_OTHER],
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
    triggerAroundJump() {
      aroundTriggered = true;
    },
    isAroundDone() {
      return aroundDone;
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

async function callMcpTool(server, name, args) {
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: Math.floor(Math.random() * 100000),
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return JSON.parse(res.result.content[0].text);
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
  const dbFile = join(tempDir, 'bridge.sqlite');
  const pendingFile = join(tempDir, 'pending.json');

  const mockWebhook = await startMockOrcaWebhookServer();
  const mockDiscord = await startMockDiscordServer();

  const daemonLogs = [];
  const daemonConfig = loadBridgeConfig(
    {
      HOST: '127.0.0.1',
      PORT: '0',
      BRIDGE_TOKEN: E2E_BRIDGE_TOKEN,
      ORCA_WEBHOOK_URL: mockWebhook.url,
      DRY_RUN: '0',
      ALLOWED_GUILD_IDS: `guild-e2e-1,${SF_GUILD_ROLE_E2E}`,
      UNREPLIED_DELAY_MS: '700',
      UNREPLIED_MAX_WAIT_MS: '1500',
      DB_FILE: dbFile,
      HISTORY_FILE: '',
      PENDING_FILE: pendingFile,
    },
    { envFile: '__nonexistent__.env' },
  );
  const bridgeDaemon = createBridgeServer({
    config: daemonConfig,
    logger: createSafeLogger([E2E_BRIDGE_TOKEN], (line) => daemonLogs.push(line)),
  });
  const daemonInfo = await bridgeDaemon.start();

  console.log(`[e2e] Browser: ${executablePath}`);
  console.log(`[e2e] Extension: ${EXTENSION_DIR}`);
  console.log(`[e2e] Bridge Daemon: ${daemonInfo.url}`);
  console.log(`[e2e] Mock Discord: ${mockDiscord.origin}`);

  let context = null;
  let mcpReader = null;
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

    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
    }
    const swUrl = new URL(sw.url());
    const extensionOrigin = `${swUrl.protocol}//${swUrl.host}`;
    console.log(`[e2e] Extension loaded: ${extensionOrigin}`);

    const mockPage = await context.newPage();
    await mockPage.goto(`${mockDiscord.origin}/channels/@me/dm-e2e-1`, { waitUntil: 'domcontentloaded' });

    const optionsPage = await context.newPage();
    await optionsPage.goto(`${extensionOrigin}/options/options.html`, { waitUntil: 'domcontentloaded' });
    await optionsPage.waitForSelector('#bridge-url');

    await optionsPage.check('#bridge-enabled');
    await optionsPage.fill('#bridge-url', daemonInfo.url);
    await optionsPage.fill('#bridge-token', E2E_BRIDGE_TOKEN);
    await optionsPage.click('#bridge-save-btn');
    await optionsPage.waitForFunction(
      () => document.getElementById('bridge-feedback')?.textContent?.includes('保存しました'),
      { timeout: 5000 },
    );

    await optionsPage.click('#bridge-test-btn');
    await optionsPage.waitForFunction(
      () => document.getElementById('bridge-feedback')?.textContent?.includes('接続成功'),
      { timeout: 5000 },
    );
    await optionsPage.waitForFunction(
      () => !document.getElementById('filters-editor-container')?.hidden,
      { timeout: 5000 },
    );
    console.log('[e2e] Bridge connection test & filters load passed from Options UI');

    const uiPage = await context.newPage();
    await uiPage.goto(`${extensionOrigin}/sidepanel/sidepanel.html`, { waitUntil: 'domcontentloaded' });
    await uiPage.waitForSelector('#tab-select');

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

    mockDiscord.triggerTraffic();
    for (let i = 0; i < 80; i += 1) {
      if (mockDiscord.isTrafficDone()) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!mockDiscord.isTrafficDone()) {
      throw new Error('モック Discord 通信の完了待機がタイムアウトしました');
    }

    await new Promise((r) => setTimeout(r, 1700));
    await bridgeDaemon.tracker.whenIdle();

    // MCP サーバー（SQLite WAL query_only 直接読取）で Phase 2 + Phase 3 検索・サーバー一覧・カバレッジ・編集/削除を検証
    mcpReader = new SqliteHistoryStore({ dbPath: dbFile, readOnly: true });
    const mcpServer = new McpHistoryServer(createSqliteDataProvider(mcpReader));

    const searchGuild = await callMcpTool(mcpServer, 'search_messages', { query: '仕様合意' });
    const searchOptout = await callMcpTool(mcpServer, 'search_messages', { query: 'オプトアウト外サーバー' });
    const searchBotDm = await callMcpTool(mcpServer, 'search_messages', { query: 'deploy-bot' });
    const searchEveryone = await callMcpTool(mcpServer, 'search_messages', { query: '全員宛てアナウンス' });
    const listSpacesRes = await callMcpTool(mcpServer, 'list_spaces', { platform: 'discord' });
    const searchDm = await callMcpTool(mcpServer, 'search_messages', { query: '領収書' });
    const searchEditedOld = await callMcpTool(mcpServer, 'search_messages', { query: '火曜日予定' });
    const searchEditedNew = await callMcpTool(mcpServer, 'search_messages', { query: '水曜日へ変更済' });
    const searchDeletedDefault = await callMcpTool(mcpServer, 'search_messages', { query: 'すぐ削除される' });
    const searchDeletedInclude = await callMcpTool(mcpServer, 'search_messages', {
      query: 'すぐ削除される',
      includeDeleted: true,
    });
    const dmCoverage = await callMcpTool(mcpServer, 'get_channel_coverage', { channelId: 'dm-e2e-1' });

    // 検索ヒットメッセージは前後未取得なので hasBeforeGap=true + suggestedJumpUrl が返ること
    const ctxBeforeAround = await callMcpTool(mcpServer, 'get_message_context', {
      channelId: 'ch-guild-1',
      messageId: SF_SEARCH_GUILD_HIT,
      before: 2,
      after: 2,
    });

    // オーナーがジャンプ URL を開いた際の around=50 取得を模擬
    mockDiscord.triggerAroundJump();
    for (let i = 0; i < 40; i += 1) {
      if (mockDiscord.isAroundDone()) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!mockDiscord.isAroundDone()) {
      throw new Error('around ジャンプ通信の完了待機がタイムアウトしました');
    }
    await new Promise((r) => setTimeout(r, 600));

    const ctxAfterAround = await callMcpTool(mcpServer, 'get_message_context', {
      channelId: 'ch-guild-1',
      messageId: SF_SEARCH_GUILD_HIT,
      before: 2,
      after: 2,
    });

    // Side Panel ダッシュボードの更新＆ログタブ表示、Options 画面のサーバー・ロール表示を取得
    await uiPage.click('#refresh-health-btn');
    await uiPage.waitForFunction(
      () => document.getElementById('stage-daemon-badge')?.textContent?.includes('接続OK'),
      { timeout: 5000 },
    );
    const dashboardText = await uiPage.evaluate(() => document.body.innerText);

    await uiPage.click('#tab-btn-logs');
    const extCapture = await uiPage.evaluate(async () => {
      const stateRes = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
      const sessionStorage = await chrome.storage.session.get(null);
      return {
        envelope: stateRes,
        sessionStorage,
        uiText: document.body.innerText,
      };
    });

    await optionsPage.click('#reload-filters-top-btn');
    await optionsPage.waitForFunction(
      () => document.body.innerText.includes('E2E検証サーバー') && document.body.innerText.includes('guild-e2e-optout'),
      { timeout: 5000 },
    );
    await optionsPage.selectOption('#roles-guild-select', SF_GUILD_ROLE_E2E);
    await optionsPage.waitForFunction(
      () => document.body.innerText.includes('自己所属ロール: 2 件観測済み'),
      { timeout: 5000 },
    );
    const optionsUiText = await optionsPage.evaluate(() => document.body.innerText);

    const webhooks = mockWebhook.received;
    const dmHook = webhooks.find((w) => w.conversationKey === 'discord:channel:dm-e2e-1');
    const mentionHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-guild-1');
    const threadSyncNonCancelHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-guild-2');
    const cancelHook = webhooks.find((w) => w.conversationKey === 'discord:channel:dm-e2e-cancel');
    const optoutHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-optout-1');
    const botHook = webhooks.find((w) => w.conversationKey === 'discord:channel:dm-e2e-bot');
    const reactCancelHook = webhooks.find((w) => w.conversationKey === 'discord:channel:dm-e2e-react');
    const threadCancelHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-guild-thread-cancel');
    const roleHandoffHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-role-a');
    const roleOpsHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-role-b');
    const everyoneHook = webhooks.find((w) => w.conversationKey === 'discord:channel:ch-role-everyone');

    const assertions = [
      [extCapture.envelope.state.selfUserId === 'self-owner-999', 'READY から selfUserId を受動取得できていること'],
      [extCapture.envelope.bridgeStats.sentOk >= 7, '拡張機能からローカルブリッジへ全イベントが送信成功していること'],
      [extCapture.envelope.bridgeStats.sentErrors === 0, 'ブリッジ送信エラーが 0 件であること'],
      [webhooks.length === 5, `モック Orca Webhook 配送件数が期待通り 5 件であること（実際=${webhooks.length}）`],
      [Boolean(dmHook), 'DM バッチがモック Orca Webhook に届いていること'],
      [dmHook?.schemaVersion === '1' && dmHook?.platform === 'discord' && dmHook?.source === 'browser-cdp', 'DM Webhook のトップレベル固定項目が正しいこと'],
      [dmHook?.scope === 'dm' && dmHook?.reason === 'dm', 'DM Webhook の scope/reason が dm であること'],
      [
        JSON.stringify(dmHook?.messages.map((m) => m.id)) ===
          JSON.stringify(['1310000000000000701', '1310000000000000702']),
        'DM 連投 2 通がデバウンスで 1 つの Webhook にまとまっていること',
      ],
      [
        dmHook?.messages[0]?.replyTo?.messageId === SF_DM_HIST_NEW &&
          dmHook?.messages[0]?.replyTo?.contentPreview?.includes('資料を後ほど送りますね'),
        'DM Webhook ペイロードに構造化 replyTo が含まれていること',
      ],
      [
        dmHook?.messages[0]?.attachments?.[0]?.filename === 'estimate.pdf' &&
          dmHook?.messages[0]?.attachments?.[0]?.contentType === 'application/pdf',
        'DM メッセージの attachments メタ情報が届いていること',
      ],
      [
        dmHook?.messages[1]?.forwards?.[0]?.content === 'E2E 転送本文: 明日の14時で確定しました' &&
          dmHook?.messages[1]?.forwards?.[0]?.sourceJumpUrl ===
            'https://discord.com/channels/origin-g-5/origin-ch-5/1310000000000000005',
        'DM メッセージの message_snapshots 転送内容・sourceJumpUrl が届いていること',
      ],
      [
        dmHook?.recentContext?.some((c) => c.id === SF_DM_HIST_NEW),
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
        JSON.stringify(mentionHook?.messages.map((m) => m.id)) === JSON.stringify(['1310000000000000705']),
        '通常サーバーメッセージ・検索結果は Webhook に含まれず、メンションのみ含まれること',
      ],
      [
        mentionHook?.recentContext?.some((c) => c.id === SF_GUILD_EDITABLE) &&
          !mentionHook?.recentContext?.some((c) => c.id === SF_GUILD_DELETABLE),
        '編集済み通常メッセージは recentContext に載り、削除済みメッセージは除外されること',
      ],
      [!cancelHook, 'オーナー返信によりキャンセルされた DM が Webhook へ一切届いていないこと'],
      // Phase 2 MCP 検証
      [searchGuild.results.map((r) => r.message.id).includes(SF_SEARCH_GUILD_HIT), 'Guild 検索受動取込結果が FTS5 でヒットすること'],
      [searchDm.results.map((r) => r.message.id).includes(SF_SEARCH_DM_HIT), 'DM 検索受動取込結果が FTS5 でヒットすること'],
      [searchEditedOld.results.length === 0 && searchEditedNew.results.length === 1, '部分更新で本文破壊せず、編集後の最新文言へ FTS5 が追従すること'],
      [
        searchDeletedDefault.results.length === 0 &&
          searchDeletedInclude.results.length === 1 &&
          searchDeletedInclude.results[0]?.message?.isDeleted === true,
        'MESSAGE_DELETE が論理削除として反映され、既定検索から除外・includeDeleted で参照できること',
      ],
      [
        dmCoverage.reachedBeginning === true && dmCoverage.coverageIntervals.length === 1,
        'DM の latest + before 連続取得が 1 区間へ自動マージされ reachedBeginning=true になること',
      ],
      [
        ctxBeforeAround.coverage?.hasBeforeGap === true &&
          ctxBeforeAround.coverage?.hasAfterGap === true &&
          ctxBeforeAround.coverage?.suggestedJumpUrl ===
            `https://discord.com/channels/guild-e2e-1/ch-guild-1/${SF_SEARCH_GUILD_HIT}`,
        '検索単発メッセージは前後ギャップあり＋ジャンプ URL を案内すること',
      ],
      [
        JSON.stringify(ctxAfterAround.before.map((m) => m.message.id)) ===
          JSON.stringify([SF_SEARCH_GUILD_B2, SF_SEARCH_GUILD_B1]) &&
          JSON.stringify(ctxAfterAround.after.map((m) => m.message.id)) ===
            JSON.stringify([SF_SEARCH_GUILD_A1, SF_SEARCH_GUILD_A2]) &&
          ctxAfterAround.coverage?.hasBeforeGap === false &&
          ctxAfterAround.coverage?.hasAfterGap === false &&
          ctxAfterAround.coverage?.suggestedJumpUrl === null,
        'ジャンプ URL 遷移時の around=50 受動取込で前後文脈が連続補完されること',
      ],
      [dashboardText.includes('拡張機能') && dashboardText.includes('Bridge Daemon') && dashboardText.includes('Orca Webhook'), 'Side Panel ダッシュボードに 3 段階パイプラインヘルスが表示されていること'],
      [extCapture.uiText.includes('E2E 転送本文: 明日の14時で確定しました'), 'Side Panel ログタブに転送本文が表示されていること'],
      [extCapture.uiText.includes('estimate.pdf'), 'Side Panel ログタブに添付ファイルが表示されていること'],
      [optionsUiText.includes('E2E検証サーバー') && optionsUiText.includes('guild-e2e-optout'), 'Options UI に観測済みサーバー一覧が表示されていること'],
      // Phase 3 アサーション
      [
        Boolean(mentionHook?.timing) &&
          mentionHook?.timing?.delayMs === 700 &&
          mentionHook?.timing?.wasRestoredAfterRestart === false,
        'Webhook ペイロードに Phase 3 timing メタが含まれていること',
      ],
      [
        !optoutHook && searchOptout.results.map((r) => r.message.id).includes('1310000000000000710'),
        'オプトアウトサーバーメンションは SQLite 検索ヒットしつつ Webhook 非発火であること',
      ],
      [
        !botHook && searchBotDm.results.map((r) => r.message.id).includes('1310000000000000711'),
        'Bot DM 発言は SQLite 検索ヒットしつつ Webhook 非発火であること',
      ],
      [!reactCancelHook, 'MESSAGE_REACTION_ADD によるリアクションキャンセルで Webhook 非発火であること'],
      [!threadCancelHook, 'THREAD_CREATE(newly_created=true) によるスレッド作成キャンセルで Webhook 非発火であること'],
      [
        Boolean(threadSyncNonCancelHook) &&
          threadSyncNonCancelHook?.messages?.some((m) => m.id === '1310000000000000731'),
        'THREAD_CREATE(newly_created=false) の既存スレッド同期では誤キャンセルされず Webhook 発火すること',
      ],
      [
        listSpacesRes.spaces?.some((s) => s.spaceId === 'guild-e2e-1') &&
          listSpacesRes.spaces?.some((s) => s.spaceId === 'guild-e2e-optout'),
        'MCP list_spaces が観測済みサーバー一覧を返すこと',
      ],
      // Phase 4 アサーション
      [
        Boolean(roleHandoffHook) &&
          roleHandoffHook?.reason === 'mention' &&
          JSON.stringify(roleHandoffHook?.messages.map((m) => m.id)) === JSON.stringify(['1310000000000000803']),
        'Phase 4 シナリオA: 同ロール他メンバー応答で @dev 保留がキャンセルされ、その後の引き継ぎ @自分 メンションのみが mention 発火すること',
      ],
      [
        Boolean(roleOpsHook) &&
          roleOpsHook?.reason === 'role_mention' &&
          roleOpsHook?.messages[0]?.triggerReason === 'role_mention' &&
          JSON.stringify(roleOpsHook?.messages[0]?.matchedRoleIds) === JSON.stringify([SF_ROLE_OPS]) &&
          JSON.stringify(roleOpsHook?.messages[0]?.matchedRoleNames) === JSON.stringify(['ops']) &&
          roleOpsHook?.messages[0]?.peerCancelable === true,
        'Phase 4 シナリオB: リアクションのみ・別ロール発言のみではキャンセルされず role_mention + matchedRoleNames が発火すること',
      ],
      [
        !everyoneHook && searchEveryone.results.map((r) => r.message.id).includes('1310000000000000821'),
        'Phase 4 シナリオC: @everyone は SQLite 検索ヒットしつつ Webhook 非発火であること',
      ],
      [
        optionsUiText.includes('自己所属ロール: 2 件観測済み') && extCapture.uiText.includes('@ops'),
        'Options UI に自ロール観測件数および Side Panel UI に @ops ロールメンションバッジが表示されていること',
      ],
    ];

    for (const [ok, label] of assertions) {
      if (!ok) {
        throw new Error(`E2E アサーション失敗: ${label}`);
      }
    }

    // 機密・PII 非漏洩チェック（拡張状態・session storage・UI・Webhook・pending.json・SQLite 本体＆WAL 生バイト列・ログ）
    const dbRawBytes = existsSync(dbFile) ? readFileSync(dbFile).toString('latin1') : '';
    const walPath = `${dbFile}-wal`;
    const walRawBytes = existsSync(walPath) ? readFileSync(walPath).toString('latin1') : '';
    const pendingRawText = existsSync(pendingFile) ? readFileSync(pendingFile, 'utf8') : '';
    const daemonLogText = daemonLogs.join('\n');
    const leakTargets =
      JSON.stringify({ extCapture, webhooks }) +
      '\n' +
      pendingRawText +
      '\n' +
      daemonLogText +
      '\n' +
      dbRawBytes +
      '\n' +
      walRawBytes;

    for (const secret of [...DUMMY_SECRETS, E2E_BRIDGE_TOKEN, 'gmu@secret.test']) {
      if (leakTargets.includes(secret)) {
        throw new Error(`機密情報漏洩を検出しました: ${secret}`);
      }
    }
    if ((dbRawBytes + walRawBytes + pendingRawText).includes('authorRoleIds') || (dbRawBytes + walRawBytes).includes('u-peer-gmu')) {
      throw new Error('第三者ロール情報または第三者ユーザー履歴が永続ストアへ漏洩しました');
    }

    const detachRes = await uiPage.evaluate(async () => chrome.runtime.sendMessage({ type: 'DETACH_TAB' }));
    if (!detachRes?.ok || detachRes.state?.status !== 'idle') {
      throw new Error(`DETACH_TAB 失敗: ${JSON.stringify(detachRes)}`);
    }

    console.log(
      '[e2e] PASS: 拡張機能 → ローカルブリッジ(SQLite+FTS5) → MCP(WAL直読) → モック Orca Webhook 全 Phase 1+2 E2E アサーション＆機密非漏洩チェック合格！',
    );
  } finally {
    if (mcpReader) {
      mcpReader.close(false);
    }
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
