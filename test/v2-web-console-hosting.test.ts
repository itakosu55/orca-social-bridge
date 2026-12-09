import { request as httpRequest } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCanonicalEnvelope } from '@orca-social-bridge/domain';
import {
  createBridgeServer,
  loadBridgeConfig,
  runUiCli,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

function sendRawRequest(
  port: number,
  path: string,
  hostHeader: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Host: hostHeader },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v3-host-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'phase3-hosting-token-9988',
      DRY_RUN: 'true',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
    },
    { envFile: '__nonexistent__.env', cwd: dir },
  );
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 3 Daemon Unified SPA Hosting, Ticket Auth, SSE Cookie & New Control-Plane APIs', () => {
  it('serves built SPA assets, rejects bad Host headers, exchanges tickets via CLI, authenticates SSE via HttpOnly cookie, and serves Phase 3 APIs', async () => {
    const distDir = resolve(process.cwd(), 'apps/web-console/dist');
    expect(existsSync(join(distDir, 'index.html'))).toBe(true);

    const dir = makeTempDir();
    let cleLaunchCalls = 0;
    let googleReauthCalls = 0;

    const handle = createBridgeServer({
      config: makeConfig(dir),
      webConsoleDistDir: distDir,
      launchCleReauth: async () => {
        cleLaunchCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return { ok: true };
      },
      launchGoogleOAuthReauth: async ({ onAuthUrl }) => {
        googleReauthCalls += 1;
        onAuthUrl('https://accounts.google.com/o/oauth2/v2/auth?state=test-state');
        await new Promise((r) => setTimeout(r, 40));
      },
    });
    handles.push(handle);
    const { port, url } = await handle.start();

    // 1. Static SPA serving (unauthenticated GET /, SPA fallback /routing, /config, /metrics)
    const rootRes = await fetch(`${url}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get('content-type')).toContain('text/html');
    expect(rootRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(rootRes.headers.get('content-security-policy')).toContain("default-src 'self'");
    const html = await rootRes.text();
    expect(html).toContain('Orca Social Bridge');

    const assetMatch = /\/assets\/[^"']+\.js/.exec(html);
    expect(assetMatch).not.toBeNull();
    const assetRes = await fetch(`${url}${assetMatch![0]}`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toContain('javascript');
    expect(assetRes.headers.get('cache-control')).toContain('immutable');

    for (const spaRoute of ['/routing', '/config', '/metrics']) {
      const spaRes = await fetch(`${url}${spaRoute}`);
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get('content-type')).toContain('text/html');
    }

    // Missing asset does not fall back to index.html
    const missingAssetRes = await fetch(`${url}/assets/does-not-exist-1234.js`);
    expect(missingAssetRes.status).toBe(404);

    // Path traversal blocked
    const traversalRes = await sendRawRequest(port, '/../secrets.json', `127.0.0.1:${port}`);
    expect([403, 404]).toContain(traversalRes.status);

    // 2. DNS-rebinding Host header rejection on SPA & API routes
    const evilSpaRes = await sendRawRequest(port, '/', `evil.example.com:${port}`);
    expect(evilSpaRes.status).toBe(403);
    expect(JSON.parse(evilSpaRes.body)).toMatchObject({ ok: false, error: 'forbidden_host' });

    // 3. Unauthenticated /v2/stream and /v2/auth/ticket are rejected
    expect((await fetch(`${url}/v2/stream`)).status).toBe(401);
    expect((await fetch(`${url}/v2/auth/ticket`, { method: 'POST', body: '{}' })).status).toBe(401);

    // 4. `pnpm ui` CLI mints one-time ticket and builds ?ticket=... URL without opening browser
    const printed: string[] = [];
    let openedUrl: string | null = null;
    const cliResult = await runUiCli(
      ['--port', String(port), '--token', 'phase3-hosting-token-9988', '--no-open'],
      {
        cwd: dir,
        stdout: (msg) => printed.push(msg),
        openBrowser: (u) => {
          openedUrl = u;
        },
      },
    );
    expect(openedUrl).toBeNull();
    expect(cliResult).not.toBeNull();
    expect(printed[0]).toBe(`${url}/?ticket=${encodeURIComponent(cliResult!.ticket)}`);

    // 5. Exchange ticket via /v2/auth/ticket-exchange -> HttpOnly; SameSite=Strict cookie
    const exchangeRes = await fetch(`${url}/v2/auth/ticket-exchange`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ ticket: cliResult!.ticket }),
    });
    expect(exchangeRes.status).toBe(200);
    const setCookie = exchangeRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('osb_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookiePair = setCookie.split(';')[0]!;

    // GET /v2/auth/session alias confirms session
    const sessionCheck = await fetch(`${url}/v2/auth/session`, {
      headers: { cookie: cookiePair },
    });
    expect(sessionCheck.status).toBe(200);
    expect(await sessionCheck.json()).toMatchObject({ ok: true, authenticated: true, method: 'session' });

    // 6. Connect SSE /v2/stream using HttpOnly session cookie (no Bearer header!)
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${url}/v2/stream`, {
      headers: { cookie: cookiePair },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted
      }
    })();

    // 7. Test /v2/messages/recent, /v2/storage/policies, /v2/storage/maintenance
    const env = parseCanonicalEnvelope({
      source: 'gmail',
      itemKey: 'gmail-recent-1',
      conversationKey: 'gmail:thread:t-recent-1',
      scope: 'direct',
      containers: [{ kind: 'mailbox', id: 'INBOX', name: 'Inbox' }],
      sender: { id: 'alice@example.org', displayName: 'Alice', domain: 'example.org', kind: 'human' },
      tags: ['Orca/Inbox'],
      signals: ['direct_message'],
      content: { rawText: 'Hello Phase 3', normalizedText: 'Hello Phase 3', attachments: [] },
      traits: { category: 'primary', isArchived: false },
      timestamps: { occurredAt: '2026-12-09T09:00:00.000Z', capturedAt: '2026-12-09T09:00:01.000Z' },
    });
    await handle.v2.ingestUseCase.execute(env);

    const recentRes = await fetch(`${url}/v2/messages/recent?limit=10`, {
      headers: { cookie: cookiePair },
    });
    expect(recentRes.status).toBe(200);
    const recentJson = (await recentRes.json()) as { envelopes: Array<{ itemKey: string }> };
    expect(recentJson.envelopes.some((e) => e.itemKey === 'gmail-recent-1')).toBe(true);

    const storageGet = await fetch(`${url}/v2/storage/policies`, {
      headers: { cookie: cookiePair },
    });
    expect(storageGet.status).toBe(200);
    const storageGetJson = (await storageGet.json()) as {
      policies: Array<{ source: string }>;
      stats: { envelopeCount: number };
    };
    expect(storageGetJson.policies.length).toBeGreaterThanOrEqual(4);
    expect(storageGetJson.stats.envelopeCount).toBeGreaterThanOrEqual(1);

    const storagePut = await fetch(`${url}/v2/storage/policies/discord`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ mode: 'windowed', retentionDays: 14 }),
    });
    expect(storagePut.status).toBe(200);

    const maintRes = await fetch(`${url}/v2/storage/maintenance`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ optimizeFts: true, walCheckpoint: true }),
    });
    expect(maintRes.status).toBe(200);
    expect(await maintRes.json()).toMatchObject({
      ok: true,
      result: { walCheckpointed: true },
    });

    // 8. Test Auth Lifecycle endpoints (CLE MFA launch + concurrency lock, Google OAuth credentials + reauth)
    const providersRes = await fetch(`${url}/v2/auth/providers`, {
      headers: { cookie: cookiePair },
    });
    expect(providersRes.status).toBe(200);

    const cleLaunch1 = await fetch(`${url}/v2/auth/cle/launch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
      },
      body: '{}',
    });
    expect(cleLaunch1.status).toBe(202);

    // Concurrent launch returns 409 lock conflict
    const cleLaunch2 = await fetch(`${url}/v2/auth/cle/launch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
      },
      body: '{}',
    });
    expect(cleLaunch2.status).toBe(409);
    expect(cleLaunchCalls).toBe(1);

    // Save mock Google OAuth client credentials & start OAuth reauth
    const saveCreds = await fetch(`${url}/v2/auth/google/gmail/credentials`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({
        installed: {
          client_id: 'demo-client-id-123456.apps.googleusercontent.com',
          client_secret: 'demo-secret-not-real',
        },
      }),
    });
    expect(saveCreds.status).toBe(200);

    const googleReauth = await fetch(`${url}/v2/auth/google/gmail/reauth`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
      },
      body: '{}',
    });
    expect(googleReauth.status).toBe(202);
    const googleReauthJson = (await googleReauth.json()) as {
      state: { status: string; authUrl: string };
    };
    expect(googleReauthJson.state.status).toBe('awaiting_callback');
    expect(googleReauthJson.state.authUrl).toContain('accounts.google.com');
    expect(googleReauthCalls).toBe(1);

    // Wait briefly for SSE events to arrive
    await new Promise((r) => setTimeout(r, 80));
    expect(sseBuf).toContain(': connected');
    expect(sseBuf).toContain('event: config');
    expect(sseBuf).toContain('event: poller');

    sseAbort.abort();
    await pump;
  });
});
