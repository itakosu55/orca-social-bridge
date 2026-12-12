import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SCHEMA_VERSION,
  SqliteHistoryStore,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';
import {
  createSqliteDataProvider,
  DEFAULT_MCP_SERVER_ICONS,
  DEFAULT_SUPPORTED_PROTOCOL_VERSIONS,
  McpHistoryServer,
  READ_ONLY_MCP_TOOL_NAMES,
  READ_ONLY_MCP_TOOLS,
  type McpDataProvider,
  type McpServerInfo,
} from '@orca-social-bridge/orca-sink';
import {
  CloudflareAccessJwtVerifier,
  ConfigError,
  createBridgeServer,
  createRemoteMcpServer,
  loadBridgeConfig,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
  type CloudflareAccessJwk,
  type RemoteMcpServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const tempDirs: string[] = [];
const bridgeHandles: BridgeServerHandle[] = [];
const remoteHandles: RemoteMcpServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-remote-mcp-'));
  tempDirs.push(dir);
  return dir;
}

function sendRawHttp(opts: {
  port: number;
  path: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function createRsaSigner(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const exported = publicKey.export({ format: 'jwk' }) as JsonWebKey;
  const jwk: CloudflareAccessJwk = {
    ...exported,
    kty: 'RSA',
    kid,
    alg: 'RS256',
    use: 'sig',
  };
  return { kid, jwk, publicKey, privateKey };
}

function signJwt(
  privateKey: KeyObject,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  alg: 'RS256' | 'none' = 'RS256',
): string {
  const headerB64 = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  if (alg === 'none') {
    return `${signingInput}.sig`;
  }
  const sig = sign('RSA-SHA256', Buffer.from(signingInput, 'ascii'), privateKey);
  return `${signingInput}.${sig.toString('base64url')}`;
}

function makeMessageEvent(
  id: string,
  content: string,
  ts: string,
  opts: {
    platform?: string;
    conversationKey?: string;
    scope?: NormalizedMessageEvent['scope'];
    guild?: { id: string; name: string | null } | null;
    channel?: { id: string; name: string | null; parentId?: string | null };
    localPath?: string | null;
  } = {},
): NormalizedMessageEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: opts.platform ?? 'discord',
    source: opts.platform ? `v2-${opts.platform}` : 'browser-cdp',
    eventType: 'message_create',
    deliveryMode: 'realtime',
    conversationKey: opts.conversationKey ?? 'discord:channel:ch-1',
    scope: opts.scope ?? 'guild',
    guild: opts.guild !== undefined ? opts.guild : { id: 'g-1', name: 'GeneralGuild' },
    channel: opts.channel ?? { id: 'ch-1', name: 'general', parentId: null },
    message: {
      id,
      authorId: 'u-1',
      authorName: 'Alice',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: true,
      mentionedUserIds: [],
      repliedToUserId: null,
      content,
      forwards: [],
      attachments: opts.localPath
        ? [
            {
              id: `att-${id}`,
              filename: 'notes.pdf',
              contentType: 'application/pdf',
              size: 1024,
              width: null,
              height: null,
              description: null,
              localPath: opts.localPath,
              downloadStatus: 'downloaded',
            },
          ]
        : [],
      embedCount: 0,
      timestamp: ts,
      capturedAt: ts,
      jumpUrl: `https://discord.com/channels/g-1/ch-1/${id}`,
    },
  };
}

afterEach(async () => {
  while (remoteHandles.length > 0) {
    await remoteHandles.pop()!.stop();
  }
  while (bridgeHandles.length > 0) {
    await bridgeHandles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('McpHistoryServer Read-Only allowlist, localPath stripping, size cap & protocol negotiation', () => {
  it('excludes sync_cle_now in READ_ONLY_MCP_TOOLS, strips localPath recursively, negotiates protocolVersion, and caps response bytes', async () => {
    expect(READ_ONLY_MCP_TOOLS.map((t) => t.name)).not.toContain('sync_cle_now');
    expect(READ_ONLY_MCP_TOOLS).toHaveLength(10);
    expect(READ_ONLY_MCP_TOOL_NAMES.has('sync_cle_now')).toBe(false);

    const syncSpy = vi.fn(async () => ({ ok: true, executed: true }));
    const dir = makeTempDir();
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });

    const mediumBody = 'BodyText '.repeat(80);
    const events: NormalizedMessageEvent[] = [];
    for (let i = 0; i < 8; i += 1) {
      events.push(
        makeMessageEvent(
          `m-${i}`,
          `msg-${i} ${mediumBody}`,
          `2026-12-10T10:0${i}:00.000Z`,
          { localPath: `/home/itako/secret/data/attachments/file-${i}.pdf` },
        ),
      );
    }
    store.ingestBatch({ events });

    const baseProvider = createSqliteDataProvider(store);
    const providerWithSync: McpDataProvider = {
      ...baseProvider,
      syncCleNow: syncSpy,
      async listCleAssignments() {
        return [
          {
            courseId: '_1_1',
            courseCode: 'CS101',
            courseName: 'Intro CS',
            termId: '_t_1',
            termName: 'Fall',
            contentId: 'c1',
            columnId: 'col1',
            title: 'Homework 1',
            description: 'Solve exercises',
            contentHandler: 'resource/x-bb-assignment',
            dueDate: '2026-12-20T23:59:00.000Z',
            submissionStatus: 'unsubmitted',
            submittedAt: null,
            score: null,
            possiblePoints: null,
            cleUrl: 'https://www.cle.osaka-u.ac.jp/',
            modifiedAt: '2026-12-10T10:00:00.000Z',
            updatedAt: '2026-12-10T10:00:00.000Z',
            attachments: [
              {
                attachmentKey: 'k1',
                filename: 'spec.pdf',
                mimeType: 'application/pdf',
                size: 2048,
                localPath: '/home/itako/secret/data/attachments/spec.pdf',
                downloadStatus: 'downloaded',
                purgedAt: null,
              },
            ],
          },
        ];
      },
    };

    const roServer = new McpHistoryServer(providerWithSync, {
      allowedTools: READ_ONLY_MCP_TOOL_NAMES,
      stripLocalPaths: true,
      maxResponseBytes: 4096,
      supportedProtocolVersions: DEFAULT_SUPPORTED_PROTOCOL_VERSIONS,
    });

    // 1. Protocol version negotiation & serverInfo metadata (title, websiteUrl, icons)
    const initKnown = await roServer.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    const initResult = initKnown?.result as {
      protocolVersion: string;
      serverInfo: McpServerInfo;
    };
    expect(initResult.protocolVersion).toBe('2025-06-18');
    expect(initResult.serverInfo).toMatchObject({
      name: 'orca-social-bridge-mcp',
      version: '0.2.0',
      title: 'Orca Social Bridge',
      websiteUrl: 'https://github.com/itakosu55/orca-social-bridge',
    });
    expect(initResult.serverInfo.icons).toHaveLength(2);

    const pngIcon = initResult.serverInfo.icons!.find((i) => i.mimeType === 'image/png');
    const svgIcon = initResult.serverInfo.icons!.find((i) => i.mimeType === 'image/svg+xml');
    expect(pngIcon).toBeDefined();
    expect(pngIcon!.sizes).toEqual(['128x128']);
    expect(pngIcon!.src.startsWith('data:image/png;base64,')).toBe(true);
    const decodedPng = Buffer.from(
      pngIcon!.src.slice('data:image/png;base64,'.length),
      'base64',
    );
    expect([...decodedPng.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(
      decodedPng.equals(readFileSync(resolve('apps/browser-extension/icons/icon-128.png'))),
    ).toBe(true);

    expect(svgIcon).toBeDefined();
    expect(svgIcon!.sizes).toEqual(['any']);
    expect(svgIcon!.src.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const decodedSvg = Buffer.from(
      svgIcon!.src.slice('data:image/svg+xml;base64,'.length),
      'base64',
    );
    expect(decodedSvg.toString('utf8')).toContain('<svg');
    expect(decodedSvg.toString('utf8')).toContain('</svg>');
    expect(decodedSvg.equals(readFileSync(resolve('assets/brand/logo-compact.svg')))).toBe(true);

    // Custom serverInfo & icons overrides
    const customServer = new McpHistoryServer(providerWithSync, {
      serverInfo: {
        name: 'custom-bridge',
        title: 'Custom Bridge',
        websiteUrl: 'https://mcp.itakosu55.com',
      },
      icons: [DEFAULT_MCP_SERVER_ICONS[1]!],
    });
    const customInit = await customServer.handleMessage({
      jsonrpc: '2.0',
      id: 100,
      method: 'initialize',
    });
    expect((customInit?.result as { serverInfo: McpServerInfo }).serverInfo).toMatchObject({
      name: 'custom-bridge',
      title: 'Custom Bridge',
      websiteUrl: 'https://mcp.itakosu55.com',
      icons: [{ mimeType: 'image/svg+xml', sizes: ['any'] }],
    });

    const noIconServer = new McpHistoryServer(providerWithSync, { icons: [] });
    const noIconInit = await noIconServer.handleMessage({
      jsonrpc: '2.0',
      id: 101,
      method: 'initialize',
    });
    expect((noIconInit?.result as { serverInfo: McpServerInfo }).serverInfo.icons).toBeUndefined();

    const initUnknown = await roServer.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2099-01-01' },
    });
    expect((initUnknown?.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');

    // 2. tools/list omits sync_cle_now
    const listRes = await roServer.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const listedTools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(listedTools).toHaveLength(10);
    expect(listedTools.some((t) => t.name === 'sync_cle_now')).toBe(false);

    // 3. tools/call rejects sync_cle_now with -32601 without calling syncSpy
    const syncCallRes = await roServer.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'sync_cle_now', arguments: {} },
    });
    expect(syncCallRes?.error?.code).toBe(-32601);
    expect(syncSpy).not.toHaveBeenCalled();

    // 4. stripLocalPaths removes localPath on CLE assignments while preserving metadata
    const asnRes = await roServer.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_cle_assignments', arguments: {} },
    });
    const asnText = (asnRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(asnText).not.toContain('/home/itako/secret');
    const asnParsed = JSON.parse(asnText) as {
      note: string;
      assignments: Array<{ attachments: Array<Record<string, unknown>> }>;
    };
    expect(asnParsed.note).toContain('自動送信は禁止');
    expect(asnParsed.assignments[0]?.attachments[0]).toMatchObject({
      filename: 'spec.pdf',
      mimeType: 'application/pdf',
      size: 2048,
      downloadStatus: 'downloaded',
    });
    expect(asnParsed.assignments[0]?.attachments[0]).not.toHaveProperty('localPath');

    // 5. maxResponseBytes truncates get_recent_messages keeping newest tail, preserves UNTRUSTED_DATA_NOTE, and stays valid JSON <= cap
    const recentRes = await roServer.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_recent_messages', arguments: { conversationKey: 'discord:channel:ch-1', limit: 10 } },
    });
    expect(Buffer.byteLength(JSON.stringify(recentRes), 'utf8')).toBeLessThanOrEqual(4096);
    const recentText = (recentRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(recentText).not.toContain('/home/itako/secret');
    const recentParsed = JSON.parse(recentText) as {
      note: string;
      truncated?: boolean;
      omittedCount?: number;
      messages: Array<{ message: { id: string } }>;
    };
    expect(recentParsed.note).toContain('自動送信は禁止');
    expect(recentParsed.truncated).toBe(true);
    expect(recentParsed.omittedCount).toBeGreaterThan(0);
    expect(recentParsed.messages.length).toBeGreaterThan(0);
    expect(recentParsed.messages.at(-1)?.message.id).toBe('m-7');
    expect(recentParsed.messages.some((m) => m.message.id === 'm-0')).toBe(false);

    // 6. get_messages_in_range keeps oldest head and recalculates nextAfterMessageId & hasMore
    const rangeRes = await roServer.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'get_messages_in_range',
        arguments: {
          conversationKey: 'discord:channel:ch-1',
          after: '2026-12-10T09:00:00.000Z',
          limit: 10,
        },
      },
    });
    expect(Buffer.byteLength(JSON.stringify(rangeRes), 'utf8')).toBeLessThanOrEqual(4096);
    const rangeText = (rangeRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
    const rangeParsed = JSON.parse(rangeText) as {
      truncated?: boolean;
      omittedCount?: number;
      hasMore: boolean;
      nextAfterMessageId: string | null;
      messages: Array<{ message: { id: string } }>;
    };
    expect(rangeParsed.truncated).toBe(true);
    expect(rangeParsed.hasMore).toBe(true);
    expect(rangeParsed.messages[0]?.message.id).toBe('m-0');
    expect(rangeParsed.nextAfterMessageId).toBe(rangeParsed.messages.at(-1)?.message.id);

    // 7. get_messages_in_range returns isError when maxResponseBytes cannot fit even 1 message
    const tinyServer = new McpHistoryServer(providerWithSync, {
      allowedTools: READ_ONLY_MCP_TOOL_NAMES,
      maxResponseBytes: 900,
    });
    const tinyRangeRes = await tinyServer.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'get_messages_in_range',
        arguments: {
          conversationKey: 'discord:channel:ch-1',
          after: '2026-12-10T09:00:00.000Z',
          limit: 10,
        },
      },
    });
    expect((tinyRangeRes?.result as { isError?: boolean }).isError).toBe(true);

    // 8. Long message ID (> 60 chars) is preserved intact in nextAfterMessageId even when single-item strings are truncated
    const longId = `cle:change:_100_1:assignment_updated:${'x'.repeat(50)}`;
    const longIdProvider: McpDataProvider = {
      ...providerWithSync,
      async getMessagesInRange(opts) {
        const res = await providerWithSync.getMessagesInRange(opts);
        return {
          ...res,
          hasMore: false,
          nextAfterMessageId: null,
          messages: [
            makeMessageEvent(longId, 'HeavyBody '.repeat(400), '2026-12-10T10:00:00.000Z'),
            makeMessageEvent(`${longId}:2`, 'HeavyBody '.repeat(400), '2026-12-10T10:01:00.000Z'),
          ],
        };
      },
    };
    const longIdServer = new McpHistoryServer(longIdProvider, {
      allowedTools: READ_ONLY_MCP_TOOL_NAMES,
      maxResponseBytes: 4200,
    });
    const longIdRangeRes = await longIdServer.handleMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'get_messages_in_range',
        arguments: { conversationKey: 'discord:channel:ch-1', after: '2026-12-10T09:00:00.000Z' },
      },
    });
    const longIdParsed = JSON.parse(
      (longIdRangeRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { hasMore: boolean; nextAfterMessageId: string | null };
    expect(longIdParsed.hasMore).toBe(true);
    expect(longIdParsed.nextAfterMessageId).toBe(longId);

    store.close(false);
  });
});

describe('CloudflareAccessJwtVerifier (RS256 real crypto)', () => {
  const TEAM_DOMAIN = 'myteam.cloudflareaccess.com';
  const ISSUER = 'https://myteam.cloudflareaccess.com';
  const AUD = 'cf-aud-123456';
  const ALLOWED_EMAIL = 'ita.kosu55@gmail.com';

  it('verifies valid RS256 JWT, rejects tampered/expired/wrong alg/aud/iss/email, and supports rate-limited kid rotation', async () => {
    const key1 = createRsaSigner('kid-1');
    const key2 = createRsaSigner('kid-2');
    const key3 = createRsaSigner('kid-3');

    let nowSec = 1_700_000_000;
    let activeKeys = [key1.jwk];
    let jwksCalls = 0;

    const verifier = new CloudflareAccessJwtVerifier({
      teamDomain: TEAM_DOMAIN,
      audience: AUD,
      allowedEmails: [ALLOWED_EMAIL],
      jwksCacheTtlMs: 600_000,
      unknownKidRefreshCooldownMs: 30_000,
      clockSkewSec: 60,
      nowMs: () => nowSec * 1000,
      jwksProvider: async () => {
        jwksCalls += 1;
        return { keys: activeKeys };
      },
    });

    const baseClaims = {
      iss: ISSUER,
      aud: [AUD],
      sub: 'user-1',
      email: 'ITA.KOSU55@gmail.com',
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
    };

    // Valid token
    const validJwt = signJwt(key1.privateKey, { alg: 'RS256', kid: 'kid-1', typ: 'JWT' }, baseClaims);
    const validRes = await verifier.verifyToken(validJwt);
    expect(validRes).toMatchObject({
      ok: true,
      claims: { email: ALLOWED_EMAIL, iss: ISSUER },
    });
    expect(jwksCalls).toBe(1);

    // Tampered payload fails signature check
    const parts = validJwt.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...baseClaims, sub: 'attacker' }),
      'utf8',
    ).toString('base64url');
    const tamperedJwt = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
    expect(await verifier.verifyToken(tamperedJwt)).toEqual({
      ok: false,
      error: 'invalid_jwt_signature',
    });

    // Expired beyond 60s clock skew
    const expiredJwt = signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid-1' },
      { ...baseClaims, exp: nowSec - 61 },
    );
    expect(await verifier.verifyToken(expiredJwt)).toEqual({ ok: false, error: 'jwt_expired' });

    // Not yet valid beyond 60s clock skew
    const futureJwt = signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid-1' },
      { ...baseClaims, nbf: nowSec + 61 },
    );
    expect(await verifier.verifyToken(futureJwt)).toEqual({ ok: false, error: 'jwt_not_yet_valid' });

    // Unsupported alg=none / HS256
    const algNoneJwt = signJwt(key1.privateKey, { alg: 'none', kid: 'kid-1' }, baseClaims, 'none');
    expect(await verifier.verifyToken(algNoneJwt)).toEqual({
      ok: false,
      error: 'unsupported_jwt_alg',
    });

    // Audience mismatch
    const wrongAudJwt = signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid-1' },
      { ...baseClaims, aud: 'other-aud' },
    );
    expect(await verifier.verifyToken(wrongAudJwt)).toEqual({
      ok: false,
      error: 'invalid_jwt_audience',
    });

    // Issuer mismatch
    const wrongIssJwt = signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid-1' },
      { ...baseClaims, iss: 'https://evil.cloudflareaccess.com' },
    );
    expect(await verifier.verifyToken(wrongIssJwt)).toEqual({
      ok: false,
      error: 'invalid_jwt_issuer',
    });

    // Unauthorized email
    const wrongEmailJwt = signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid-1' },
      { ...baseClaims, email: 'stranger@example.com' },
    );
    expect(await verifier.verifyToken(wrongEmailJwt)).toEqual({
      ok: false,
      error: 'forbidden_email',
    });

    // Key rotation: kid-2 triggers 1 rate-limited JWKS refresh and succeeds
    activeKeys = [key1.jwk, key2.jwk];
    const rotatedJwt = signJwt(key2.privateKey, { alg: 'RS256', kid: 'kid-2' }, baseClaims);
    const rotatedRes = await verifier.verifyToken(rotatedJwt);
    expect(rotatedRes.ok).toBe(true);
    expect(jwksCalls).toBe(2);

    // Rapid unknown kid-3 within cooldown is rate-limited (no extra JWKS fetch)
    activeKeys = [key1.jwk, key2.jwk, key3.jwk];
    const throttledJwt = signJwt(key3.privateKey, { alg: 'RS256', kid: 'kid-3' }, baseClaims);
    expect(await verifier.verifyToken(throttledJwt)).toEqual({
      ok: false,
      error: 'unknown_jwt_kid',
    });
    expect(jwksCalls).toBe(2);

    // After cooldown elapses, kid-3 refreshes and succeeds
    nowSec += 31;
    expect((await verifier.verifyToken(throttledJwt)).ok).toBe(true);
    expect(jwksCalls).toBe(3);
  });

  it('fails closed when JWKS endpoint fails', async () => {
    const key1 = createRsaSigner('kid-1');
    const nowSec = 1_700_000_000;
    const verifier = new CloudflareAccessJwtVerifier({
      teamDomain: TEAM_DOMAIN,
      audience: AUD,
      allowedEmails: [ALLOWED_EMAIL],
      nowMs: () => nowSec * 1000,
      fetch: async () => new Response('upstream error', { status: 503 }),
    });

    const jwt = signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid-1' },
      {
        iss: ISSUER,
        aud: AUD,
        email: ALLOWED_EMAIL,
        exp: nowSec + 300,
      },
    );
    expect(await verifier.verifyToken(jwt)).toEqual({
      ok: false,
      error: 'jwks_fetch_failed',
    });
  });
});

describe('config.ts Remote MCP validation (port conflicts & fail-closed auth)', () => {
  it('allows PORT=48733 when Remote MCP is disabled, and rejects port conflicts/non-loopback/missing auth when enabled', () => {
    const dir = makeTempDir();

    // Disabled Remote MCP does not reserve default port 48733
    const legacyPortCfg = loadBridgeConfig(
      { PORT: '48733' },
      { envFile: '__nonexistent__.env', cwd: dir },
    );
    expect(legacyPortCfg.port).toBe(48733);
    expect(legacyPortCfg.remoteMcp?.enabled).toBe(false);

    expect(() =>
      loadBridgeConfig(
        {
          PORT: '48731',
          REMOTE_MCP_ENABLED: 'true',
          REMOTE_MCP_PORT: '48731',
          REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
          REMOTE_MCP_CF_ACCESS_AUD: 'aud-1',
          REMOTE_MCP_ALLOWED_EMAILS: 'ita.kosu55@gmail.com',
        },
        { envFile: '__nonexistent__.env', cwd: dir },
      ),
    ).toThrow(ConfigError);

    expect(() =>
      loadBridgeConfig(
        {
          PORT: '48731',
          GOOGLE_CHAT_WEBHOOK_ENABLED: 'true',
          GOOGLE_CHAT_WEBHOOK_PATH_SECRET: 'gchat-secret-0123456789abcdef',
          GOOGLE_CHAT_WEBHOOK_PORT: '48732',
          REMOTE_MCP_ENABLED: 'true',
          REMOTE_MCP_PORT: '48732',
          REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
          REMOTE_MCP_CF_ACCESS_AUD: 'aud-1',
          REMOTE_MCP_ALLOWED_EMAILS: 'ita.kosu55@gmail.com',
        },
        { envFile: '__nonexistent__.env', cwd: dir },
      ),
    ).toThrow(ConfigError);

    expect(() =>
      loadBridgeConfig(
        { REMOTE_MCP_HOST: '0.0.0.0' },
        { envFile: '__nonexistent__.env', cwd: dir },
      ),
    ).toThrow(ConfigError);

    expect(() =>
      loadBridgeConfig(
        {
          REMOTE_MCP_ENABLED: 'true',
          REMOTE_MCP_AUTH_MODE: 'cloudflare_access',
          REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN: '',
          REMOTE_MCP_CF_ACCESS_AUD: 'aud-1',
          REMOTE_MCP_ALLOWED_EMAILS: 'ita.kosu55@gmail.com',
        },
        { envFile: '__nonexistent__.env', cwd: dir },
      ),
    ).toThrow(ConfigError);

    expect(() =>
      loadBridgeConfig(
        {
          REMOTE_MCP_ENABLED: 'true',
          REMOTE_MCP_AUTH_MODE: 'cloudflare_access',
          REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
          REMOTE_MCP_CF_ACCESS_AUD: 'aud-1',
          REMOTE_MCP_ALLOWED_EMAILS: '',
        },
        { envFile: '__nonexistent__.env', cwd: dir },
      ),
    ).toThrow(ConfigError);

    expect(() =>
      loadBridgeConfig(
        {
          REMOTE_MCP_ENABLED: 'true',
          REMOTE_MCP_AUTH_MODE: 'gateway_token',
          BRIDGE_TOKEN: 'same-long-token-value-123456',
          REMOTE_MCP_GATEWAY_TOKEN: 'same-long-token-value-123456',
        },
        { envFile: '__nonexistent__.env', cwd: dir },
      ),
    ).toThrow(ConfigError);

    const disabledCfg = loadBridgeConfig({}, { envFile: '__nonexistent__.env', cwd: dir });
    expect(disabledCfg.remoteMcp?.enabled).toBe(false);
    expect(disabledCfg.remoteMcp?.port).toBe(48733);
  });
});

describe('createBridgeServer + Remote Read-Only MCP HTTP integration', () => {
  it('isolates :48733 from :48731, enforces CF Access JWT, serves 10 read-only tools across all 4 sources, blocks GET/sync_cle_now/BRIDGE_TOKEN, and records telemetry', async () => {
    const dir = makeTempDir();
    const key1 = createRsaSigner('kid-integ-1');
    const nowSec = Math.floor(Date.now() / 1000);
    const TEAM_DOMAIN = 'testteam.cloudflareaccess.com';
    const ISSUER = `https://${TEAM_DOMAIN}`;
    const AUD = 'aud-integ-xyz';
    const ALLOWED_EMAIL = 'ita.kosu55@gmail.com';

    const config: BridgeDaemonConfig = loadBridgeConfig(
      {
        PORT: '0',
        BRIDGE_TOKEN: 'local-bridge-token-9999',
        DRY_RUN: 'true',
        DB_FILE: join(dir, 'bridge.sqlite'),
        SECRETS_FILE: join(dir, 'secrets.json'),
        REMOTE_MCP_ENABLED: 'true',
        REMOTE_MCP_PORT: '0',
        REMOTE_MCP_AUTH_MODE: 'cloudflare_access',
        REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
        REMOTE_MCP_CF_ACCESS_AUD: AUD,
        REMOTE_MCP_ALLOWED_EMAILS: ALLOWED_EMAIL,
        REMOTE_MCP_ALLOWED_HOSTS: 'mcp.itakosu55.com',
        REMOTE_MCP_RATE_LIMIT_PER_MIN: '30',
      },
      { envFile: '__nonexistent__.env', cwd: dir },
    );

    const handle = createBridgeServer({
      config,
      remoteMcpJwksProvider: async () => ({ keys: [key1.jwk] }),
    });
    bridgeHandles.push(handle);

    const mainInfo = await handle.start();
    expect(handle.remoteMcp).not.toBeNull();
    const remoteStats = handle.remoteMcp!.getStats();
    expect(remoteStats.enabled).toBe(true);
    expect(remoteStats.port).not.toBe(mainInfo.port);
    const remoteUrl = `http://127.0.0.1:${remoteStats.port}/mcp`;

    // Seed all 4 platforms into shared SQLite store
    handle.store.ingestBatch({
      events: [
        makeMessageEvent('disc-1', 'DiscordSearchNeedle hello', '2026-12-10T09:00:00.000Z', {
          platform: 'discord',
          conversationKey: 'discord:channel:ch-1',
          localPath: '/home/itako/local-secret/discord.png',
        }),
        makeMessageEvent('gchat-1', 'GoogleChatNeedle ping', '2026-12-10T09:05:00.000Z', {
          platform: 'google_chat',
          conversationKey: 'google_chat:spaces/AAA:thread/t1',
          scope: 'guild',
          guild: { id: 'AAA', name: 'WorkSpace' },
          channel: { id: 't1', name: 'Standup', parentId: 'AAA' },
        }),
        makeMessageEvent('gmail-1', 'GmailNeedle invoice', '2026-12-10T09:10:00.000Z', {
          platform: 'gmail',
          conversationKey: 'gmail:thread:th-99',
          scope: 'dm',
          guild: null,
          channel: { id: 'primary', name: 'primary', parentId: null },
        }),
        makeMessageEvent('cle-1', 'CleNeedle syllabus', '2026-12-10T09:15:00.000Z', {
          platform: 'cle',
          conversationKey: 'cle:course:_100_1',
          scope: 'guild',
          guild: { id: '_t1', name: '2026 Fall' },
          channel: { id: '_100_1', name: 'Distributed Systems', parentId: '_t1' },
        }),
      ],
    });
    handle.store.upsertCleCourse({
      courseId: '_100_1',
      courseCode: 'CS-401',
      courseName: 'Distributed Systems',
      termId: '_t1',
      termName: '2026 Fall',
      termStartDate: null,
      termEndDate: null,
      ultraStatus: 'ultra',
      isAvailable: true,
      isClosed: false,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/',
      lastSyncedAt: '2026-12-10T09:15:00.000Z',
      updatedAt: '2026-12-10T09:15:00.000Z',
    });
    handle.store.upsertCleAssignment({
      courseId: '_100_1',
      contentId: 'asn-1',
      columnId: 'col-1',
      title: 'Project Report',
      description: 'Submit PDF',
      contentHandler: 'resource/x-bb-assignment',
      dueDate: '2026-12-25T23:59:00.000Z',
      submissionStatus: 'unsubmitted',
      submittedAt: null,
      score: null,
      possiblePoints: 100,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/',
      modifiedAt: '2026-12-10T09:15:00.000Z',
      updatedAt: '2026-12-10T09:15:00.000Z',
    });
    handle.store.upsertCleAttachmentSync({
      attachmentKey: 'att-cle-1',
      courseId: '_100_1',
      contentId: 'asn-1',
      filename: 'project-guideline.pdf',
      mimeType: 'application/pdf',
      sourcePath: '/bbcswebdav/courses/_100_1/project-guideline.pdf',
      modifiedKey: '2026-12-10T09:15:00.000Z',
      fileSize: 4096,
      localPath: '/home/itako/local-secret/cle/project-guideline.pdf',
      sha256: 'deadbeef',
      downloadStatus: 'downloaded',
      downloadedAt: '2026-12-10T09:15:00.000Z',
      purgedAt: null,
      updatedAt: '2026-12-10T09:15:00.000Z',
    });

    const makeValidJwt = (email = ALLOWED_EMAIL) =>
      signJwt(
        key1.privateKey,
        { alg: 'RS256', kid: 'kid-integ-1' },
        {
          iss: ISSUER,
          aud: AUD,
          email,
          exp: nowSec + 600,
        },
      );

    // 1. Existing :48731 still works with BRIDGE_TOKEN
    const mainHealth = await fetch(`${mainInfo.url}/v1/health`, {
      headers: { authorization: 'Bearer local-bridge-token-9999' },
    });
    expect(mainHealth.status).toBe(200);
    expect(existsSync(join(dir, 'bridge.sqlite'))).toBe(true);

    // 2. Non-/mcp paths on :48733 return 404
    for (const badPath of ['/', '/v1/health', '/v2/secrets', '/mcp/extra']) {
      const res = await fetch(`http://127.0.0.1:${remoteStats.port}${badPath}`, {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': makeValidJwt(), 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(404);
    }

    // 3. GET / DELETE / OPTIONS on /mcp return 405 Allow: POST (prevents SSE reconnect loops)
    for (const m of ['GET', 'DELETE', 'PUT']) {
      const res = await fetch(remoteUrl, { method: m });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }

    // 4. Forbidden Host header -> 403 (via node:http since fetch ignores forbidden Host header)
    const evilHostRes = await sendRawHttp({
      port: remoteStats.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        host: 'evil.example.com',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(evilHostRes.status).toBe(403);

    // Allowed Host header (mcp.itakosu55.com) and localhost:<port> -> 200
    const allowedHostRes = await sendRawHttp({
      port: remoteStats.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        host: 'mcp.itakosu55.com',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(allowedHostRes.status).toBe(200);

    const localhostHostRes = await sendRawHttp({
      port: remoteStats.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        host: `localhost:${remoteStats.port}`,
        'content-type': 'application/json',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(localhostHostRes.status).toBe(200);

    // JSON-RPC 2.0 batch request (MCP 2025-03-26 compatibility) -> returns response array excluding notifications
    const batchRes = await fetch(remoteUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 'batch-1', method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ]),
    });
    expect(batchRes.status).toBe(200);
    expect(await batchRes.json()).toEqual([{ jsonrpc: '2.0', id: 'batch-1', result: {} }]);

    // 5. Missing JWT or BRIDGE_TOKEN on :48733 -> 401
    const noJwtRes = await fetch(remoteUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(noJwtRes.status).toBe(401);

    const bridgeTokenRes = await fetch(remoteUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer local-bridge-token-9999',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(bridgeTokenRes.status).toBe(401);

    // 6. Origin header from cloud web app is NOT falsely rejected, no CORS headers emitted
    const originRes = await fetch(remoteUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        origin: 'https://claude.ai',
        'user-agent': 'Claude-User/1.0',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Claude', version: '1.0' } },
      }),
    });
    expect(originRes.status).toBe(200);
    expect(originRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(originRes.headers.get('set-cookie')).toBeNull();
    const originJson = (await originRes.json()) as {
      result: { serverInfo: McpServerInfo };
    };
    expect(originJson.result.serverInfo).toMatchObject({
      name: 'orca-social-bridge-mcp',
      title: 'Orca Social Bridge',
      websiteUrl: 'https://github.com/itakosu55/orca-social-bridge',
    });
    expect(originJson.result.serverInfo.icons).toHaveLength(2);

    // notifications/initialized -> 202
    const notifRes = await fetch(remoteUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // 7. Unsupported Content-Type -> 415
    const ctRes = await fetch(remoteUrl, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: '{}',
    });
    expect(ctRes.status).toBe(415);

    // 8. Body > 64 KiB -> 413
    const hugeBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'search_messages', arguments: { query: 'a'.repeat(70 * 1024) } },
    });
    const bigRes = await fetch(remoteUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-access-jwt-assertion': makeValidJwt(),
      },
      body: hugeBody,
    });
    expect(bigRes.status).toBe(413);

    // 9. Call all 10 Read-Only tools & verify sync_cle_now rejected
    const callTool = async (
      name: string,
      args: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) => {
      const r = await fetch(remoteUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-access-jwt-assertion': makeValidJwt(),
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: name,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };

    const listConvs = await callTool('list_conversations', {}, { 'user-agent': 'Claude-User' });
    expect(listConvs.status).toBe(200);
    const listConvsText = (
      (listConvs.json.result as { content: Array<{ text: string }> }).content[0]!.text
    );
    expect(listConvsText).toContain('discord:channel:ch-1');
    expect(listConvsText).toContain('google_chat:spaces/AAA:thread/t1');
    expect(listConvsText).toContain('gmail:thread:th-99');
    expect(listConvsText).toContain('cle:course:_100_1');

    const recent = await callTool(
      'get_recent_messages',
      { conversationKey: 'discord:channel:ch-1' },
      { 'user-agent': 'ChatGPT-User' },
    );
    const recentText = (recent.json.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(recentText).toContain('DiscordSearchNeedle');
    expect(recentText).not.toContain('/home/itako/local-secret');

    const ctx = await callTool('get_message_context', {
      conversationKey: 'discord:channel:ch-1',
      messageId: 'disc-1',
    });
    expect(ctx.status).toBe(200);

    const search = await callTool(
      'search_messages',
      { query: 'GoogleChatNeedle' },
      { 'user-agent': 'Google-Gemini' },
    );
    expect((search.json.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      'GoogleChatNeedle',
    );

    const cov = await callTool('get_channel_coverage', { conversationKey: 'discord:channel:ch-1' });
    expect(cov.status).toBe(200);

    const spaces = await callTool('list_spaces', {});
    expect(spaces.status).toBe(200);

    const active = await callTool('list_active_conversations', {
      after: '2026-12-10T00:00:00.000Z',
    });
    expect(active.status).toBe(200);

    const range = await callTool('get_messages_in_range', {
      conversationKey: 'gmail:thread:th-99',
      after: '2026-12-10T00:00:00.000Z',
    });
    expect((range.json.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      'GmailNeedle',
    );

    const courses = await callTool('list_cle_courses', {});
    expect((courses.json.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      'Distributed Systems',
    );

    const assignments = await callTool('list_cle_assignments', {}, {
      host: 'mcp.itakosu55.com',
      'x-remote-client-id': 'remote:muse',
    });
    expect(assignments.status).toBe(200);
    const assignmentsText = (
      assignments.json.result as { content: Array<{ text: string }> }
    ).content[0]!.text;
    expect(assignmentsText).toContain('Project Report');
    expect(assignmentsText).toContain('project-guideline.pdf');
    expect(assignmentsText).not.toContain('/home/itako/local-secret');

    const blockedSync = await callTool('sync_cle_now', {}, { 'user-agent': 'Claude-User' });
    expect(blockedSync.status).toBe(200);
    expect((blockedSync.json.error as { code: number }).code).toBe(-32601);

    // 10. Check telemetry recorded in shared v2McpRegistry via :48731/v2/mcp/clients
    const clientsRes = await fetch(`${mainInfo.url}/v2/mcp/clients`, {
      headers: { authorization: 'Bearer local-bridge-token-9999' },
    });
    expect(clientsRes.status).toBe(200);
    const clientsData = (await clientsRes.json()) as {
      clients: Array<{ botId: string; totalCalls: number; totalErrors: number }>;
    };
    const claudeEntry = clientsData.clients.find((c) => c.botId === 'remote:claude');
    expect(claudeEntry).toBeDefined();
    expect(claudeEntry!.totalCalls).toBe(2);
    expect(claudeEntry!.totalErrors).toBe(1);
    expect(clientsData.clients.some((c) => c.botId === 'remote:chatgpt')).toBe(true);
    expect(clientsData.clients.some((c) => c.botId === 'remote:gemini')).toBe(true);
    expect(clientsData.clients.some((c) => c.botId === 'remote:muse')).toBe(true);
  });

  it('supports gateway_token auth mode, isolates failed auth from client quota, survives telemetry write failures, and blocks shared token in direct BridgeDaemonConfig', async () => {
    const dir = makeTempDir();
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    let nowMs = 1_700_000_000_000;

    // Direct BridgeDaemonConfig bypassing loadBridgeConfig must also reject gatewayToken === bridgeToken
    const rawSharedConfig = loadBridgeConfig(
      {
        PORT: '0',
        BRIDGE_TOKEN: 'shared-secret-value-0123456789',
        DRY_RUN: 'true',
        DB_FILE: join(dir, 'shared.sqlite'),
        SECRETS_FILE: join(dir, 'secrets.json'),
      },
      { envFile: '__nonexistent__.env', cwd: dir },
    );
    rawSharedConfig.remoteMcp = {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      authMode: 'gateway_token',
      allowedEmails: [],
      gatewayToken: 'shared-secret-value-0123456789',
      allowedHosts: [],
      maxResponseBytes: 262_144,
      rateLimitPerMin: 120,
      jwksCacheTtlMs: 600_000,
    };
    expect(() => createBridgeServer({ config: rawSharedConfig })).toThrow(ConfigError);

    const failingRegistry = {
      recordRequest: vi.fn(() => {
        throw new Error('REGISTRY_SYNC_FAIL');
      }),
      recordToolCall: vi.fn(async () => {
        throw new Error('SQLITE_BUSY');
      }),
    } as unknown as NonNullable<Parameters<typeof createRemoteMcpServer>[0]['mcpRegistry']>;

    const remote = createRemoteMcpServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'gateway_token',
      gatewayToken: 'gateway-secret-token-0123456789',
      rateLimitMaxRequests: 2,
      preAuthRateLimitMaxRequests: 3,
      rateLimitWindowMs: 60_000,
      dataProvider: createSqliteDataProvider(store),
      mcpRegistry: failingRegistry,
      nowMs: () => nowMs,
    });
    remoteHandles.push(remote);
    const info = await remote.start();

    // Flood failed auth requests until failed-auth bucket hits 429; must NEVER block valid clients!
    const failStatuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const badRes = await fetch(info.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer gateway-secret-token-0123456789',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: `bad-${i}`, method: 'ping' }),
      });
      failStatuses.push(badRes.status);
    }
    expect(failStatuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(failStatuses.slice(3)).toEqual([429, 429]);

    // 1st authenticated request succeeds even though recordToolCall throws
    const okToolRes = await fetch(info.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-remote-mcp-gateway-token': 'gateway-secret-token-0123456789',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'tool-1',
        method: 'tools/call',
        params: { name: 'list_spaces', arguments: {} },
      }),
    });
    expect(okToolRes.status).toBe(200);
    const okToolJson = (await okToolRes.json()) as { result?: { content?: Array<{ text: string }> } };
    expect(okToolJson.result?.content?.[0]?.text).toContain('"spaces"');

    // 2nd authenticated request still succeeds (full 2-req quota available)
    const okRes2 = await fetch(info.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-remote-mcp-gateway-token': 'gateway-secret-token-0123456789',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(okRes2.status).toBe(200);

    // 3rd authenticated request within window hits 429
    const limitedRes = await fetch(info.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-remote-mcp-gateway-token': 'gateway-secret-token-0123456789',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    expect(limitedRes.status).toBe(429);
    expect(Number(limitedRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    // Advancing clock past window allows again
    nowMs += 61_000;
    const recoveredRes = await fetch(info.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-remote-mcp-gateway-token': 'gateway-secret-token-0123456789',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    });
    expect(recoveredRes.status).toBe(200);

    store.close(false);
  });
});
