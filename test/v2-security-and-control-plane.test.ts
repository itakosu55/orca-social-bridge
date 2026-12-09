import { request as httpRequest } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthLifecycleManager,
  createBridgeServer,
  loadBridgeConfig,
  SseBroadcastHub,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';
import { FileSecretVault } from '@orca-social-bridge/infra-sqlite';

function sendRawHostRequest(port: number, path: string, hostHeader: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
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
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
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
  const dir = mkdtempSync(join(tmpdir(), 'osb-v2-sec-'));
  tempDirs.push(dir);
  return dir;
}

function makeTestConfig(dir: string, overrides: Partial<BridgeDaemonConfig> = {}): BridgeDaemonConfig {
  return {
    ...loadBridgeConfig(
      {
        PORT: '0',
        BRIDGE_TOKEN: 'test-bridge-token-xyz-1234',
        DRY_RUN: 'true',
        DB_FILE: join(dir, 'bridge.sqlite'),
        SECRETS_FILE: join(dir, 'secrets.json'),
        ALLOWED_EXTENSION_IDS: 'abcdefghijklmnopabcdefghijklmnop',
      },
      { envFile: '__nonexistent__.env', cwd: dir },
    ),
    ...overrides,
  };
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.stop();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Local Web Security Middleware & Secret Masking', () => {
  it('blocks DNS rebinding via Host header allowlist and CSRF via Origin/Sec-Fetch-Site', async () => {
    const dir = makeTempDir();
    const handle = createBridgeServer({ config: makeTestConfig(dir) });
    handles.push(handle);
    const { port, url } = await handle.start();

    // 1. Host header allowlist (raw node:http so Host is not stripped by Fetch spec):
    // reject non-loopback or wrong-port Host (403)
    const evilHostRes = await sendRawHostRequest(port, '/v2/auth/status', `evil.example.com:${port}`);
    expect(evilHostRes.status).toBe(403);
    expect(evilHostRes.body).toMatchObject({ ok: false, error: 'forbidden_host' });

    const lookalikeHostRes = await sendRawHostRequest(port, '/v2/auth/status', `127.0.0.1.evil.com:${port}`);
    expect(lookalikeHostRes.status).toBe(403);

    const wrongPortHostRes = await sendRawHostRequest(port, '/v2/auth/status', `127.0.0.1:${port + 1}`);
    expect(wrongPortHostRes.status).toBe(403);

    // Localhost Host works
    const localhostRes = await sendRawHostRequest(port, '/v2/auth/status', `localhost:${port}`);
    expect(localhostRes.status).toBe(200);
    expect(localhostRes.body).toEqual({
      ok: true,
      authenticated: false,
      method: 'none',
      passkeySupportedHost: true,
      rpId: 'localhost',
      passkeyAvailable: false,
      passkeyCountForHost: 0,
    });

    // 127.0.0.1 Host returns passkeySupportedHost: false + suggestedLocalUrl
    const ipRes = await sendRawHostRequest(port, '/v2/auth/status', `127.0.0.1:${port}`);
    expect(ipRes.status).toBe(200);
    expect(ipRes.body).toEqual({
      ok: true,
      authenticated: false,
      method: 'none',
      passkeySupportedHost: false,
      rpId: null,
      passkeyAvailable: false,
      passkeyCountForHost: 0,
      suggestedLocalUrl: `http://localhost:${port}`,
    });

    // 2. Authenticate with Bearer token -> create cookie session (HttpOnly; SameSite=Strict)
    const loginRes = await fetch(`${url}/v2/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'test-bridge-token-xyz-1234' }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('osb_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(loginRes.headers.get('access-control-allow-origin')).toBeNull();
    const cookiePair = setCookie.split(';')[0]!;

    // Cookie session GET works
    const statusRes = await fetch(`${url}/v2/auth/status`, {
      headers: { cookie: cookiePair },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ ok: true, authenticated: true, method: 'session' });

    // 3. CSRF: Cookie-authenticated mutating request without Origin -> 403
    const noOriginMutate = await fetch(`${url}/v2/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ patch: { 'general.tz': 'UTC' }, summary: 'No origin' }),
    });
    expect(noOriginMutate.status).toBe(403);

    // Cookie-authenticated mutating request with evil Origin -> 403
    const evilOriginMutate = await fetch(`${url}/v2/config`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ patch: { 'general.tz': 'UTC' }, summary: 'Evil origin' }),
    });
    expect(evilOriginMutate.status).toBe(403);

    // Cookie-authenticated mutating request with Sec-Fetch-Site: cross-site -> 403
    const crossSiteMutate = await fetch(`${url}/v2/config`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ patch: { 'general.tz': 'UTC' }, summary: 'Cross site' }),
    });
    expect(crossSiteMutate.status).toBe(403);

    // Cookie-authenticated mutating request with matching local Origin -> 200
    const validCookieMutate = await fetch(`${url}/v2/config`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ patch: { 'general.tz': 'UTC' }, summary: 'Valid local origin' }),
    });
    expect(validCookieMutate.status).toBe(200);

    // Allowed chrome-extension:// origin also works with cookie session
    const extOriginMutate = await fetch(`${url}/v2/config`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      },
      body: JSON.stringify({ patch: { 'general.tz': 'Asia/Tokyo' }, summary: 'Allowed extension origin' }),
    });
    expect(extOriginMutate.status).toBe(200);

    // Bearer client works without Origin
    const bearerMutate = await fetch(`${url}/v2/config`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-bridge-token-xyz-1234',
      },
      body: JSON.stringify({ patch: { 'general.lang': 'en' }, summary: 'Bearer update' }),
    });
    expect(bearerMutate.status).toBe(200);

    // Logout invalidates cookie
    const logoutRes = await fetch(`${url}/v2/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: cookiePair,
        origin: `http://127.0.0.1:${port}`,
      },
    });
    expect(logoutRes.status).toBe(200);
    const afterLogoutStatus = await fetch(`${url}/v2/auth/status`, {
      headers: { cookie: cookiePair },
    });
    expect(await afterLogoutStatus.json()).toEqual({
      ok: true,
      authenticated: false,
      method: 'none',
      passkeySupportedHost: false,
      rpId: null,
      passkeyAvailable: false,
      passkeyCountForHost: 0,
      suggestedLocalUrl: `http://localhost:${port}`,
    });
  });

  it('supports one-time CLI auth tickets and enforces strict secret masking across all /v2/* GET endpoints', async () => {
    const dir = makeTempDir();
    const handle = createBridgeServer({ config: makeTestConfig(dir) });
    handles.push(handle);
    const { url } = await handle.start();

    // 1. One-time ticket authentication
    const { ticket } = handle.v2.issueAuthTicket(60_000);
    const ticketLogin = await fetch(`${url}/v2/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    expect(ticketLogin.status).toBe(200);
    expect(await ticketLogin.json()).toMatchObject({ ok: true, authenticated: true, method: 'ticket' });

    // Reusing same one-time ticket fails
    const replayTicket = await fetch(`${url}/v2/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    expect(replayTicket.status).toBe(401);

    // 2. Store webhook URL and signing secret via API
    const webhookUrlPlain = 'https://hooks.example.com/services/secret-path-998877';
    const webhookSecretPlain = 'whsec_c3VwZXJzZWNyZXRzaWduaW5na2V5MTIzNDU=';
    const apiKeyPlain = 'sk-secret-api-value-abcdef987654';

    const putWh = await fetch(`${url}/v2/webhooks/inbox-router`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-bridge-token-xyz-1234',
      },
      body: JSON.stringify({ url: webhookUrlPlain, signingSecret: webhookSecretPlain }),
    });
    expect(putWh.status).toBe(200);

    const putSec = await fetch(`${url}/v2/secrets/custom.api_key`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-bridge-token-xyz-1234',
      },
      body: JSON.stringify({ value: apiKeyPlain }),
    });
    expect(putSec.status).toBe(200);

    // Verify all GET /v2/* endpoints never leak plaintext secrets
    const endpoints = [
      '/v2/secrets',
      '/v2/webhooks',
      '/v2/config',
      '/v2/config/revisions',
      '/v2/config/export',
      '/v2/topology',
    ];

    for (const ep of endpoints) {
      const res = await fetch(`${url}${ep}`, {
        headers: { authorization: 'Bearer test-bridge-token-xyz-1234' },
      });
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(bodyText).not.toContain('secret-path-998877');
      expect(bodyText).not.toContain('c3VwZXJzZWNyZXRzaWduaW5na2V5MTIzNDU');
      expect(bodyText).not.toContain('sk-secret-api-value-abcdef987654');
    }
  });

  it('persists 7-day SHA-256 session hashes in 0600 auth-state.json across daemon restarts and isolates from SQLite', async () => {
    const dir = makeTempDir();
    const authStatePath = join(dir, 'auth-state.json');

    // 1. Ephemeral AuthLifecycleManager without authStatePath remains purely in-memory
    const sse = new SseBroadcastHub(60_000);
    const ephemeralMgr = new AuthLifecycleManager({
      config: makeTestConfig(dir),
      secretVault: new FileSecretVault(join(dir, 'ephemeral-secrets.json')),
      sseHub: sse,
    });
    ephemeralMgr.saveSession({
      tokenHash: 'a'.repeat(64),
      createdAt: '2026-12-09T00:00:00.000Z',
      expiresAt: '2026-12-16T00:00:00.000Z',
      lastSeenAt: '2026-12-09T00:00:00.000Z',
      authMethod: 'token',
    });
    expect(existsSync(authStatePath)).toBe(false);
    sse.stop();

    // 2. Start persistent daemon #1, login, inspect auth-state.json (0600, hashed only, absent from SQLite)
    const handle1 = createBridgeServer({ config: makeTestConfig(dir) });
    handles.push(handle1);
    const s1 = await handle1.start();

    const loginRes = await fetch(`http://localhost:${s1.port}/v2/auth/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://localhost:${s1.port}`,
      },
      body: JSON.stringify({ token: 'test-bridge-token-xyz-1234' }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('Max-Age=604800');
    const cookiePair = setCookie.split(';')[0]!;
    const rawSessionCookieVal = cookiePair.split('=')[1]!;

    expect(existsSync(authStatePath)).toBe(true);
    expect(statSync(authStatePath).mode & 0o777).toBe(0o600);
    const rawAuthState = readFileSync(authStatePath, 'utf8');
    expect(rawAuthState).not.toContain(rawSessionCookieVal);
    const parsedAuthState = JSON.parse(rawAuthState) as {
      sessions: Array<{ tokenHash: string; authMethod: string }>;
    };
    expect(parsedAuthState.sessions).toHaveLength(1);
    expect(parsedAuthState.sessions[0]!.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(parsedAuthState.sessions[0]!.authMethod).toBe('token');

    // SQLite never contains auth-state session hashes or passkeys
    const sqliteTables = handle1.v2.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    expect(
      sqliteTables.some(
        (t) =>
          t.name.includes('passkey') ||
          t.name.includes('auth_state') ||
          t.name.includes('v2_session'),
      ),
    ).toBe(false);
    const rawSqlite = readFileSync(join(dir, 'bridge.sqlite'), 'latin1');
    expect(rawSqlite).not.toContain(parsedAuthState.sessions[0]!.tokenHash);
    expect(rawSqlite).not.toContain(rawSessionCookieVal);

    // Stop daemon #1 cleanly and remove from handles
    await handle1.stop();
    handles.pop();

    // 3. Start daemon #2 on the same data directory -> existing cookie remains authenticated
    const handle2 = createBridgeServer({ config: makeTestConfig(dir) });
    handles.push(handle2);
    const s2 = await handle2.start();

    const statusAfterRestart = await fetch(`http://localhost:${s2.port}/v2/auth/status`, {
      headers: { cookie: cookiePair },
    });
    expect(statusAfterRestart.status).toBe(200);
    expect(await statusAfterRestart.json()).toMatchObject({
      ok: true,
      authenticated: true,
      method: 'session',
      authMethod: 'token',
      passkeySupportedHost: true,
      rpId: 'localhost',
    });

    // 4. Logout deletes persisted tokenHash immediately and survives restart
    const logoutRes = await fetch(`http://localhost:${s2.port}/v2/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: cookiePair,
        origin: `http://localhost:${s2.port}`,
      },
    });
    expect(logoutRes.status).toBe(200);
    const afterLogoutState = JSON.parse(readFileSync(authStatePath, 'utf8')) as {
      sessions: Array<{ tokenHash: string }>;
    };
    expect(afterLogoutState.sessions).toHaveLength(0);

    const statusAfterLogout = await fetch(`http://localhost:${s2.port}/v2/auth/status`, {
      headers: { cookie: cookiePair },
    });
    expect(await statusAfterLogout.json()).toMatchObject({
      ok: true,
      authenticated: false,
      method: 'none',
    });
  });

  it('enforces passkey API security boundaries, ALLOWED_HOSTS HTTPS RP ID resolution, challenge single-use, and login rate limit (429)', async () => {
    const dir = makeTempDir();
    let nowMs = Date.parse('2026-12-09T12:00:00.000Z');
    const handle = createBridgeServer({
      config: makeTestConfig(dir, {
        allowedHosts: ['my-host.example.ts.net'],
      }),
      clock: {
        now: () => nowMs,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
    });
    handles.push(handle);
    const { port } = await handle.start();

    // 1. Unauthenticated passkey management & localhost-ticket routes reject with 401
    expect((await fetch(`http://localhost:${port}/v2/auth/passkeys`)).status).toBe(401);
    expect(
      (
        await fetch(`http://localhost:${port}/v2/auth/passkey/register/options`, {
          method: 'POST',
          headers: { origin: `http://localhost:${port}` },
          body: '{}',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`http://localhost:${port}/v2/auth/passkey/register/verify`, {
          method: 'POST',
          headers: { origin: `http://localhost:${port}` },
          body: '{}',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`http://localhost:${port}/v2/auth/passkeys/pk_missing`, {
          method: 'DELETE',
          headers: { origin: `http://localhost:${port}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`http://localhost:${port}/v2/auth/localhost-ticket`, {
          method: 'POST',
          headers: { origin: `http://localhost:${port}` },
          body: '{}',
        })
      ).status,
    ).toBe(401);

    // 2. 127.0.0.1 rejects passkey register/login options with 400 & issues 1-click localhost ticket when authenticated
    const ipLogin = await fetch(`http://127.0.0.1:${port}/v2/auth/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ token: 'test-bridge-token-xyz-1234' }),
    });
    const ipCookie = (ipLogin.headers.get('set-cookie') ?? '').split(';')[0]!;

    const ipRegOpts = await fetch(`http://127.0.0.1:${port}/v2/auth/passkey/register/options`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: ipCookie,
        origin: `http://127.0.0.1:${port}`,
      },
      body: '{}',
    });
    expect(ipRegOpts.status).toBe(400);
    expect(await ipRegOpts.json()).toMatchObject({ ok: false, error: 'passkey_unsupported_host' });

    const hopRes = await fetch(`http://127.0.0.1:${port}/v2/auth/localhost-ticket`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: ipCookie,
        origin: `http://127.0.0.1:${port}`,
      },
      body: '{}',
    });
    expect(hopRes.status).toBe(200);
    const hopJson = (await hopRes.json()) as { ok: boolean; url: string; ticket: string };
    expect(hopJson.url).toBe(`http://localhost:${port}/?ticket=${encodeURIComponent(hopJson.ticket)}`);

    // 3. Evil Origin rejected on passkey login/options & localhost registration
    const evilOriginLoginOpts = await fetch(`http://localhost:${port}/v2/auth/passkey/login/options`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
      },
      body: '{}',
    });
    expect(evilOriginLoginOpts.status).toBe(403);

    // 4. ALLOWED_HOSTS with X-Forwarded-Proto: https resolves rpId, while non-HTTPS rejects passkeys
    const remoteHttpsStatus = await new Promise<{ status: number; body: Record<string, unknown> }>(
      (resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/v2/auth/status',
            method: 'GET',
            headers: {
              Host: 'my-host.example.ts.net',
              'X-Forwarded-Proto': 'https',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () =>
              resolveReq({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
              }),
            );
          },
        );
        req.on('error', rejectReq);
        req.end();
      },
    );
    expect(remoteHttpsStatus.status).toBe(200);
    expect(remoteHttpsStatus.body).toMatchObject({
      passkeySupportedHost: true,
      rpId: 'my-host.example.ts.net',
      passkeyAvailable: false,
    });

    const remoteHttpStatus = await sendRawHostRequest(port, '/v2/auth/status', 'my-host.example.ts.net');
    expect(remoteHttpStatus.status).toBe(200);
    expect(remoteHttpStatus.body).toMatchObject({
      passkeySupportedHost: false,
      rpId: null,
      passkeyAvailable: false,
    });

    // 5. Registration options on localhost succeed and single-use challenge cannot be replayed
    const regOptsRes = await fetch(`http://localhost:${port}/v2/auth/passkey/register/options`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-bridge-token-xyz-1234',
        origin: `http://localhost:${port}`,
      },
      body: JSON.stringify({ label: 'Test Device' }),
    });
    expect(regOptsRes.status).toBe(200);
    const regOptsJson = (await regOptsRes.json()) as {
      challengeId: string;
      options: { rp: { id: string } };
    };
    expect(regOptsJson.options.rp.id).toBe('localhost');

    // First verify attempt consumes the challenge even on invalid assertion
    const firstRegVerify = await fetch(`http://localhost:${port}/v2/auth/passkey/register/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-bridge-token-xyz-1234',
        origin: `http://localhost:${port}`,
      },
      body: JSON.stringify({ challengeId: regOptsJson.challengeId, response: {} }),
    });
    expect(firstRegVerify.status).toBe(400);

    // Replay of same challengeId is rejected as invalid_or_expired_challenge
    const replayRegVerify = await fetch(`http://localhost:${port}/v2/auth/passkey/register/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-bridge-token-xyz-1234',
        origin: `http://localhost:${port}`,
      },
      body: JSON.stringify({ challengeId: regOptsJson.challengeId, response: {} }),
    });
    expect(replayRegVerify.status).toBe(400);
    expect(await replayRegVerify.json()).toMatchObject({
      ok: false,
      error: 'invalid_or_expired_challenge',
    });

    // 6. Rate-limit passkey login verify after 10 failed attempts in 60s -> HTTP 429
    for (let i = 0; i < 10; i++) {
      const failRes = await fetch(`http://localhost:${port}/v2/auth/passkey/login/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: `http://localhost:${port}`,
        },
        body: JSON.stringify({
          challengeId: 'pka_nonexistent',
          response: { id: 'cred-1' },
        }),
      });
      expect(failRes.status).toBe(401);
    }
    const rateLimitedRes = await fetch(`http://localhost:${port}/v2/auth/passkey/login/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://localhost:${port}`,
      },
      body: JSON.stringify({
        challengeId: 'pka_nonexistent',
        response: { id: 'cred-1' },
      }),
    });
    expect(rateLimitedRes.status).toBe(429);

    // Advancing clock beyond 60s window resets rate limit
    nowMs += 61_000;
    const postWindowRes = await fetch(`http://localhost:${port}/v2/auth/passkey/login/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://localhost:${port}`,
      },
      body: JSON.stringify({
        challengeId: 'pka_nonexistent',
        response: { id: 'cred-1' },
      }),
    });
    expect(postWindowRes.status).toBe(401);
  });
});
