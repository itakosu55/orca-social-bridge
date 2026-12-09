import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: opts.method ?? 'GET',
        headers: { Host: hostHeader, ...(opts.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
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

function makeConfig(dir: string, extraEnv: Record<string, string> = {}): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'phase3-hosting-token-9988',
      DRY_RUN: 'true',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
      ...extraEnv,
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
    expect(rootRes.headers.get('content-security-policy')).toContain("manifest-src 'self'");
    const html = await rootRes.text();
    expect(html).toContain('Orca Social Bridge');
    expect(html).toContain('/manifest.webmanifest');
    expect(html).toContain('/apple-touch-icon.png');

    // 1b. PWA Web App Manifest & brand SVG/PNG icons are served unauthenticated with exact MIME types
    const manifestRes = await fetch(`${url}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-type')).toContain('application/manifest+json');
    const manifestJson = (await manifestRes.json()) as {
      display: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };
    expect(manifestJson.display).toBe('standalone');
    expect(manifestJson.icons.length).toBeGreaterThanOrEqual(4);

    for (const svgPath of ['/favicon.svg', '/logo.svg']) {
      const svgRes = await fetch(`${url}${svgPath}`);
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get('content-type')).toContain('image/svg+xml');
      const svgText = await svgRes.text();
      expect(svgText).toContain('<svg');
    }

    const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const pngPath of [
      '/apple-touch-icon.png',
      '/icons/icon-192.png',
      '/icons/icon-512.png',
      '/icons/icon-maskable-192.png',
      '/icons/icon-maskable-512.png',
    ]) {
      const pngRes = await fetch(`${url}${pngPath}`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toContain('image/png');
      const buf = Buffer.from(await pngRes.arrayBuffer());
      expect(buf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    }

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
    expect(printed[0]).toBe(
      `http://localhost:${port}/?ticket=${encodeURIComponent(cliResult!.ticket)}`,
    );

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
    expect(sseRes.headers.get('cache-control')).toContain('no-cache');
    expect(sseRes.headers.get('cache-control')).toContain('no-transform');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');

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

  it('supports Tailscale Serve ALLOWED_HOSTS, HTTPS Origin CSRF, Secure cookies, and ui-cli --tailscale without bypassing auth', async () => {
    const distDir = resolve(process.cwd(), 'apps/web-console/dist');
    expect(existsSync(join(distDir, 'index.html'))).toBe(true);

    const dir = makeTempDir();
    const allowedHost = 'my-bridge-host.example.ts.net';
    const explicitPortHost = 'alt-bridge-host.example.ts.net:8443';
    const handle = createBridgeServer({
      config: makeConfig(dir, {
        ALLOWED_HOSTS: ` ${allowedHost} , , ${explicitPortHost} `,
      }),
      webConsoleDistDir: distDir,
    });
    handles.push(handle);
    const { port, url } = await handle.start();

    // 1. Unlisted external Host is still rejected with 403
    const evilHost = await sendRawRequest(port, '/', 'evil.example.com');
    expect(evilHost.status).toBe(403);
    expect(JSON.parse(evilHost.body)).toMatchObject({ ok: false, error: 'forbidden_host' });

    // 2. Bare ALLOWED_HOSTS entry accepts <host> and <host>:443 (case-insensitive), rejects arbitrary ports
    expect((await sendRawRequest(port, '/', 'MY-BRIDGE-HOST.example.ts.net')).status).toBe(200);
    expect((await sendRawRequest(port, '/', `${allowedHost}:443`)).status).toBe(200);
    expect((await sendRawRequest(port, '/', `${allowedHost}:9999`)).status).toBe(403);

    // Explicit port entry accepts only that port
    expect((await sendRawRequest(port, '/', explicitPortHost)).status).toBe(200);
    expect((await sendRawRequest(port, '/', 'alt-bridge-host.example.ts.net')).status).toBe(403);

    // 3. Tailscale-User-Login header NEVER bypasses auth
    const forgedProxyAuth = await sendRawRequest(port, '/v2/config', allowedHost, {
      headers: { 'Tailscale-User-Login': 'someone@example.com' },
    });
    expect(forgedProxyAuth.status).toBe(401);

    // 4. Local HTTP login sets Set-Cookie WITHOUT Secure and with >= 7-day Max-Age
    const localLoginRes = await fetch(`${url}/v2/auth/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ token: 'phase3-hosting-token-9988' }),
    });
    expect(localLoginRes.status).toBe(200);
    const localCookie = localLoginRes.headers.get('set-cookie') ?? '';
    expect(localCookie).toContain('HttpOnly');
    expect(localCookie).toContain('SameSite=Strict');
    expect(localCookie).not.toContain('Secure');
    const maxAgeMatch = /Max-Age=(\d+)/.exec(localCookie);
    expect(maxAgeMatch).not.toBeNull();
    expect(Number(maxAgeMatch![1])).toBeGreaterThanOrEqual(7 * 24 * 60 * 60);

    // 5. HTTPS proxied login via allowed Host + HTTPS Origin + X-Forwarded-Proto: https sets Secure cookie & no CORS
    const remoteLoginRes = await sendRawRequest(port, '/v2/auth/session', allowedHost, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `https://${allowedHost}`,
        'x-forwarded-proto': 'https, http',
      },
      body: JSON.stringify({ token: 'phase3-hosting-token-9988' }),
    });
    expect(remoteLoginRes.status).toBe(200);
    expect(remoteLoginRes.headers['access-control-allow-origin']).toBeUndefined();
    const remoteSetCookie = Array.isArray(remoteLoginRes.headers['set-cookie'])
      ? remoteLoginRes.headers['set-cookie'][0]!
      : (remoteLoginRes.headers['set-cookie'] ?? '');
    expect(remoteSetCookie).toContain('osb_session=');
    expect(remoteSetCookie).toContain('HttpOnly');
    expect(remoteSetCookie).toContain('SameSite=Strict');
    expect(remoteSetCookie).toContain('Secure');
    const remoteCookiePair = remoteSetCookie.split(';')[0]!;

    // Authenticated mutating POST/PUT succeeds with matching HTTPS Origin (including :443 normalized)
    const remoteMutate = await sendRawRequest(port, '/v2/config', allowedHost, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: remoteCookiePair,
        origin: `https://${allowedHost}:443`,
        'x-forwarded-proto': 'https',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ patch: { 'general.tz': 'Asia/Tokyo' }, summary: 'Remote Tailscale update' }),
    });
    expect(remoteMutate.status).toBe(200);
    expect(remoteMutate.headers['access-control-allow-origin']).toBeUndefined();

    // Mutating POST with mismatched/evil Origin even on allowed Host is rejected (403)
    const evilOriginLogin = await sendRawRequest(port, '/v2/auth/session', allowedHost, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ token: 'phase3-hosting-token-9988' }),
    });
    expect(evilOriginLogin.status).toBe(403);
    expect(JSON.parse(evilOriginLogin.body)).toMatchObject({ ok: false, error: 'csrf_origin_rejected' });

    const evilOriginMutate = await sendRawRequest(port, '/v2/config', allowedHost, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: remoteCookiePair,
        origin: 'https://evil.example.com',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ patch: { 'general.tz': 'UTC' }, summary: 'Evil origin' }),
    });
    expect(evilOriginMutate.status).toBe(403);

    // Logout over HTTPS clears cookie with Secure flag
    const remoteLogout = await sendRawRequest(port, '/v2/auth/logout', allowedHost, {
      method: 'POST',
      headers: {
        cookie: remoteCookiePair,
        origin: `https://${allowedHost}`,
        'x-forwarded-proto': 'https',
      },
    });
    expect(remoteLogout.status).toBe(200);
    const logoutSetCookie = Array.isArray(remoteLogout.headers['set-cookie'])
      ? remoteLogout.headers['set-cookie'][0]!
      : (remoteLogout.headers['set-cookie'] ?? '');
    expect(logoutSetCookie).toContain('Max-Age=0');
    expect(logoutSetCookie).toContain('Secure');

    // 6. `ui-cli` --tailscale reads ALLOWED_HOSTS from .env in cwd, mints local ticket, prints https:// URL without opening local browser
    writeFileSync(
      join(dir, '.env'),
      `PORT=${port}\nBRIDGE_TOKEN=phase3-hosting-token-9988\nALLOWED_HOSTS=${allowedHost}\n`,
      'utf8',
    );
    const printed: string[] = [];
    let openedRemoteUrl: string | null = null;
    const tailscaleCli = await runUiCli(['--tailscale'], {
      cwd: dir,
      env: {},
      stdout: (msg) => printed.push(msg),
      openBrowser: (u) => {
        openedRemoteUrl = u;
      },
    });
    expect(openedRemoteUrl).toBeNull();
    expect(tailscaleCli).not.toBeNull();
    expect(printed[0]).toBe(`https://${allowedHost}/?ticket=${encodeURIComponent(tailscaleCli!.ticket)}`);

    // Exchanging the Tailscale CLI ticket via proxied HTTPS request yields Secure session cookie
    const remoteTicketExchange = await sendRawRequest(port, '/v2/auth/session', allowedHost, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `https://${allowedHost}`,
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ ticket: tailscaleCli!.ticket }),
    });
    expect(remoteTicketExchange.status).toBe(200);
    const ticketCookie = Array.isArray(remoteTicketExchange.headers['set-cookie'])
      ? remoteTicketExchange.headers['set-cookie'][0]!
      : (remoteTicketExchange.headers['set-cookie'] ?? '');
    expect(ticketCookie).toContain('Secure');

    // --remote with explicit --host overrides ALLOWED_HOSTS
    const printedOverride: string[] = [];
    const overrideCli = await runUiCli(['--remote', '--host', explicitPortHost], {
      cwd: dir,
      env: {},
      stdout: (msg) => printedOverride.push(msg),
    });
    expect(printedOverride[0]).toBe(
      `https://${explicitPortHost}/?ticket=${encodeURIComponent(overrideCli!.ticket)}`,
    );

    // Missing ALLOWED_HOSTS and --host fails with clear guidance
    const emptyDir = makeTempDir();
    await expect(
      runUiCli(['--tailscale', '--port', String(port), '--token', 'phase3-hosting-token-9988'], {
        cwd: emptyDir,
        env: {},
      }),
    ).rejects.toThrow(/ALLOWED_HOSTS/);
  });
});
