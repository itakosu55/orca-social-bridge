import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBridgeServer, loadBridgeConfig, type BridgeDaemonConfig, type BridgeServerHandle } from '@orca-social-bridge/bridge-daemon';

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
    expect(localhostRes.body).toEqual({ ok: true, authenticated: false, method: 'none' });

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
    expect(await afterLogoutStatus.json()).toEqual({ ok: true, authenticated: false, method: 'none' });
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
});
