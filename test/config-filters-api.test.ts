import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SCHEMA_VERSION,
  type FiltersFileSchema,
  type NormalizedMessageEvent,
  type OrcaWebhookPayload,
} from '@orca-social-bridge/core';
import {
  BridgeClient,
  type BridgeClientSettings,
} from '@orca-social-bridge/extension-core';
import {
  createBridgeServer,
  loadBridgeConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

function makeEvent(overrides: Partial<Omit<NormalizedMessageEvent, 'message'>> & {
  message?: Partial<NormalizedMessageEvent['message']>;
} = {}): NormalizedMessageEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: 'discord',
    source: 'browser-cdp',
    eventType: overrides.eventType ?? 'message_create',
    deliveryMode: overrides.deliveryMode ?? 'realtime',
    conversationKey: overrides.conversationKey ?? 'discord:channel:ch-1',
    scope: overrides.scope ?? 'guild',
    guild: overrides.guild !== undefined ? overrides.guild : { id: 'g-hot', name: 'ホットリロードサーバー' },
    channel: overrides.channel ?? { id: 'ch-1', name: 'general', parentId: null },
    message: {
      id: '1310000000000001001',
      authorId: 'u-alice',
      authorName: 'Alice',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content: '確認お願いします',
      forwards: [],
      attachments: [],
      embedCount: 0,
      timestamp: '2026-11-24T12:00:00.000Z',
      capturedAt: '2026-11-24T12:00:00.100Z',
      jumpUrl: 'https://discord.com/channels/g-hot/ch-1/1310000000000001001',
      ...overrides.message,
    },
  };
}

describe('bridge-daemon: /v1/config/filters 認証・原子的保存・ホットリロード・env 上書き・シークレット非露出', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('Bearer 認証を強制し、未作成時の初期値取得・{ id, label } 保持保存・バリデーション 400 を正しく扱うこと', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-cfg-api-'));
    tempDirs.push(dir);
    const token = 'cfg-api-secret-token-001';
    const webhookSecret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const webhookUrl = 'http://127.0.0.1:19999/hooks/super-secret-path';

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        ORCA_WEBHOOK_URL: webhookUrl,
        ORCA_WEBHOOK_SECRET: webhookSecret,
        DRY_RUN: '1',
        DB_FILE: ':memory:',
        PENDING_FILE: '',
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    const bridge = createBridgeServer({ config });
    handles.push(bridge);
    const { url } = await bridge.start();

    // 未認証は 401
    expect((await fetch(`${url}/v1/config/filters`)).status).toBe(401);
    expect(
      (
        await fetch(`${url}/v1/config/filters`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', Authorization: 'Bearer wrong-token' },
          body: JSON.stringify({ version: 1 }),
        })
      ).status,
    ).toBe(401);

    // 未作成時の GET
    const getInit = await fetch(`${url}/v1/config/filters`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getInit.status).toBe(200);
    const initJson = (await getInit.json()) as {
      ok: boolean;
      exists: boolean;
      filtersFilePath: string;
      raw: FiltersFileSchema;
      overriddenByEnv: string[];
    };
    expect(initJson.ok).toBe(true);
    expect(initJson.exists).toBe(false);
    expect(initJson.filtersFilePath).toBe(join(dir, 'filters.local.json'));
    expect(initJson.raw.version).toBe(1);
    expect(initJson.raw.dm?.enabled).toBe(true);
    expect(initJson.overriddenByEnv).toEqual([]);

    // バリデーションエラーは 400 + 日本語エラーメッセージ
    const badRes = await fetch(`${url}/v1/config/filters`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        version: 1,
        mentions: { guildMode: 'invalid_mode' },
      }),
    });
    expect(badRes.status).toBe(400);
    const badText = await badRes.text();
    const badJson = JSON.parse(badText) as { ok: boolean; error: string };
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toContain('mentions.guildMode');
    expect(badText).not.toContain(token);
    expect(badText).not.toContain(webhookUrl);
    expect(badText).not.toContain(webhookSecret);

    // { id, label } 保持で保存（{ config: ... } 形式も許容、余計な未知キーは除去）
    const putBody: FiltersFileSchema = {
      version: 1,
      dm: { enabled: true, includeGroupDms: false, excludeChannelIds: [{ id: 'dm-mute', label: 'DMミュート' }] },
      mentions: {
        enabled: true,
        guildMode: 'allowlist',
        includeReplies: true,
        includeEveryone: false,
        allowedGuilds: [{ id: 'g-1', label: '開発サーバー' }],
        roles: {
          enabled: true,
          peerCancelEnabled: true,
          excludeRoleIds: [{ id: 'r-ex', label: '@noisy' }],
          noPeerCancelRoleIds: [{ id: 'r-np', label: '@critical' }],
        },
      },
      allowedChannels: [{ id: 'ch-vip', label: '#vip' }],
      timing: {
        unrepliedDelayMs: 600_000,
        maxWaitMs: 0,
        pendingMaxAgeMs: 86_400_000,
        startupGraceMs: 15_000,
        reactionCancelScope: 'message_only',
      },
    };

    const putRes = await fetch(`${url}/v1/config/filters`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ config: putBody }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(token);
    expect(putText).not.toContain(webhookUrl);
    expect(putText).not.toContain(webhookSecret);
    expect(putText).not.toContain('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');

    const putJson = JSON.parse(putText) as { exists: boolean; raw: FiltersFileSchema };
    expect(putJson.exists).toBe(true);
    expect(putJson.raw.mentions?.allowedGuilds).toEqual([{ id: 'g-1', label: '開発サーバー' }]);
    expect(putJson.raw.allowedChannels).toEqual([{ id: 'ch-vip', label: '#vip' }]);

    // ファイルが原子的書き出しされ、.tmp が残っていないこと
    const savedPath = join(dir, 'filters.local.json');
    expect(existsSync(savedPath)).toBe(true);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const savedOnDisk = JSON.parse(readFileSync(savedPath, 'utf8')) as FiltersFileSchema;
    expect(savedOnDisk.mentions?.allowedGuilds).toEqual([{ id: 'g-1', label: '開発サーバー' }]);
  });

  it('PUT /v1/config/filters 直後に再起動なしでフィルタ・タイミング・/v1/health・/v1/spaces・/v1/roles へ即時ホットリロードされること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-cfg-hot-'));
    tempDirs.push(dir);
    const token = 'hot-reload-token-002';
    const delivered: OrcaWebhookPayload[] = [];
    const guildHotId = '1310000000000009901';
    const roleHotId = '1310000000000009902';

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        DRY_RUN: '1',
        DB_FILE: ':memory:',
        PENDING_FILE: '',
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    const bridge = createBridgeServer({
      config,
      onWebhookPayload: (p) => delivered.push(p),
    });
    handles.push(bridge);
    const { url } = await bridge.start();

    // 事前にスペースとロールを登録
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        directory: {
          platform: 'discord',
          source: 'browser-cdp',
          spaces: [{ id: guildHotId, name: 'ホットリロードサーバー' }],
          channels: [{ id: 'ch-1', guildId: guildHotId, scope: 'guild', name: 'general', parentId: null }],
          roles: [{ id: roleHotId, guildId: guildHotId, name: 'ops' }],
        },
      }),
    });

    // 更新前: guildHotId 宛てメンションはオプトイン外なので保留されない
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(
        makeEvent({
          guild: { id: guildHotId, name: 'ホットリロードサーバー' },
          message: { id: '1310000000000001001', mentionsSelf: true, content: '<@me> 更新前は通知しない' },
        }),
      ),
    });
    expect(bridge.tracker.pendingCount()).toBe(0);

    // PUT /v1/config/filters で guildHotId を許可 & 待機時間を 80ms に短縮 & excludeRoleIds に roleHotId を設定
    const putRes = await fetch(`${url}/v1/config/filters`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        version: 1,
        mentions: {
          enabled: true,
          guildMode: 'allowlist',
          allowedGuilds: [{ id: guildHotId, label: 'ホットリロードサーバー' }],
          roles: { enabled: true, peerCancelEnabled: true, excludeRoleIds: [roleHotId] },
        },
        timing: {
          unrepliedDelayMs: 80,
          maxWaitMs: 150,
          reactionCancelScope: 'conversation',
        },
      }),
    });
    expect(putRes.status).toBe(200);

    // /v1/health, /v1/spaces, /v1/roles が即座に最新設定を反映
    const healthJson = (await (
      await fetch(`${url}/v1/health`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { stats: { filterSummary: { allowedGuildCount: number; unrepliedDelayMs: number; reactionCancelScope: string } } };
    expect(healthJson.stats.filterSummary.allowedGuildCount).toBe(1);
    expect(healthJson.stats.filterSummary.unrepliedDelayMs).toBe(80);
    expect(healthJson.stats.filterSummary.reactionCancelScope).toBe('conversation');

    const spacesJson = (await (
      await fetch(`${url}/v1/spaces`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { spaces: Array<{ spaceId: string; mentionOptedIn: boolean }> };
    expect(spacesJson.spaces.find((s) => s.spaceId === guildHotId)?.mentionOptedIn).toBe(true);

    const rolesJson = (await (
      await fetch(`${url}/v1/roles?guildId=${guildHotId}`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { roles: Array<{ id: string; excluded: boolean }> };
    expect(rolesJson.roles.find((r) => r.id === roleHotId)?.excluded).toBe(true);

    // 更新後: guildHotId メンションが即座に 80ms 待機で発火すること
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(
        makeEvent({
          guild: { id: guildHotId, name: 'ホットリロードサーバー' },
          message: { id: '1310000000000001002', mentionsSelf: true, content: '<@me> 更新後は即発火する' },
        }),
      ),
    });
    await new Promise((r) => setTimeout(r, 200));
    await bridge.tracker.whenIdle();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.messages.map((m) => m.id)).toEqual(['1310000000000001002']);
    expect(delivered[0]?.timing?.delayMs).toBe(80);
  });

  it('.env / 環境変数による上書き項目を overriddenByEnv で返し、PUT 更新後も優先順位を維持すること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-cfg-env-'));
    tempDirs.push(dir);
    const token = 'env-override-token-003';
    const filtersPath = join(dir, 'filters.local.json');
    writeFileSync(filtersPath, JSON.stringify({ version: 1, dm: { enabled: true } }), 'utf8');

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        ALLOWED_GUILD_IDS: 'g-env-locked',
        INCLUDE_DMS: '0',
        UNREPLIED_DELAY_MS: '45000',
        DRY_RUN: '1',
        DB_FILE: ':memory:',
        PENDING_FILE: '',
      },
      { cwd: dir, envFile: '__nonexistent__.env', filtersFile: filtersPath },
    );
    const bridge = createBridgeServer({ config });
    handles.push(bridge);
    const { url } = await bridge.start();

    const getRes = await fetch(`${url}/v1/config/filters`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const getJson = (await getRes.json()) as {
      overriddenByEnv: string[];
      effective: { filter: { includeDms: boolean; allowedGuildIds: string[] }; timing: { unrepliedDelayMs: number } };
    };
    expect(getJson.overriddenByEnv).toEqual(
      expect.arrayContaining(['dm.enabled', 'mentions.allowedGuilds', 'timing.unrepliedDelayMs']),
    );
    expect(getJson.effective.filter.includeDms).toBe(false);
    expect(getJson.effective.filter.allowedGuildIds).toEqual(['g-env-locked']);
    expect(getJson.effective.timing.unrepliedDelayMs).toBe(45_000);

    // PUT で異なる値を送っても、.env 上書き項目は effective へ優先適用され続けること
    const putRes = await fetch(`${url}/v1/config/filters`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        version: 1,
        dm: { enabled: true },
        mentions: { allowedGuilds: ['g-from-file'] },
        allowedChannels: ['ch-from-file'],
        timing: { unrepliedDelayMs: 999_000 },
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      raw: FiltersFileSchema;
      effective: {
        filter: { includeDms: boolean; allowedGuildIds: string[]; allowedChannelIds: string[] };
        timing: { unrepliedDelayMs: number };
      };
      overriddenByEnv: string[];
    };
    expect(putJson.raw.mentions?.allowedGuilds).toEqual(['g-from-file']);
    expect(putJson.effective.filter.includeDms).toBe(false);
    expect(putJson.effective.filter.allowedGuildIds).toEqual(['g-env-locked']);
    expect(putJson.effective.timing.unrepliedDelayMs).toBe(45_000);
    // 上書きされていない項目はファイル値が反映されること
    expect(putJson.effective.filter.allowedChannelIds).toEqual(['ch-from-file']);
  });
});

describe('extension-core: BridgeClient 型付き API クライアント', () => {
  it('getHealth / getFiltersConfig / updateFiltersConfig / listSpaces / listConversations / listRoles を扱い、機密を漏洩しないこと', async () => {
    const token = 'ext-client-secret-token-xyz';
    const validSettings: BridgeClientSettings = {
      enabled: true,
      bridgeUrl: 'http://127.0.0.1:48731',
      token,
    };

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth !== `Bearer ${token}`) {
        return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401 });
      }
      if (urlStr.endsWith('/v1/health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: '0.3.0',
            auth: 'ok',
            stats: {
              uptimeSec: 10,
              ingest: { eventsReceived: 5 },
              tracker: { pendingMessages: 0 },
              history: { conversationCount: 2, totalMessages: 12, activeMessages: 12 },
              filterSummary: {},
              storage: { engine: 'sqlite', walMode: true, dbConfigured: true, retentionDays: 0 },
              onlineSessionActive: true,
              webhook: { configured: true, signed: true, dryRun: false, delivered: 3, failed: 0 },
            },
          }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith('/v1/config/filters') && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as FiltersFileSchema;
        if (parsed.mentions?.guildMode === ('bad' as never)) {
          return new Response(JSON.stringify({ ok: false, error: 'mentions.guildMode が不正です' }), { status: 400 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            exists: true,
            filtersFilePath: '/tmp/filters.local.json',
            raw: parsed,
            effective: { filter: {}, timing: {} },
            overriddenByEnv: [],
          }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith('/v1/config/filters')) {
        return new Response(
          JSON.stringify({
            ok: true,
            exists: true,
            filtersFilePath: '/tmp/filters.local.json',
            raw: { version: 1 },
            effective: { filter: {}, timing: {} },
            overriddenByEnv: [],
          }),
          { status: 200 },
        );
      }
      if (urlStr.includes('/v1/spaces')) {
        return new Response(JSON.stringify({ ok: true, count: 1, spaces: [{ spaceId: 'g1', name: 'Guild1' }] }), {
          status: 200,
        });
      }
      if (urlStr.includes('/v1/conversations')) {
        return new Response(
          JSON.stringify({ ok: true, count: 1, conversations: [{ conversationKey: 'discord:channel:c1' }] }),
          { status: 200 },
        );
      }
      if (urlStr.includes('/v1/roles?guildId=g1')) {
        return new Response(
          JSON.stringify({
            ok: true,
            platform: 'discord',
            guildId: 'g1',
            observedSelfRoles: true,
            selfRoleCount: 1,
            selfRoleIds: ['r1'],
            roles: [{ id: 'r1', name: 'dev', isSelfMember: true, excluded: false, noPeerCancel: false, updatedAt: '' }],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const client = new BridgeClient(validSettings, { fetch: mockFetch });

    const health = await client.getHealth();
    expect(health.ok).toBe(true);
    expect(health.stats?.history.totalMessages).toBe(12);
    expect(health.stats?.webhook.signed).toBe(true);

    const cfg = await client.getFiltersConfig();
    expect(cfg.ok).toBe(true);
    if (cfg.ok) expect(cfg.data.filtersFilePath).toBe('/tmp/filters.local.json');

    const badPut = await client.updateFiltersConfig({ mentions: { guildMode: 'bad' as never } });
    expect(badPut.ok).toBe(false);
    if (!badPut.ok) {
      expect(badPut.kind).toBe('validation');
      expect(badPut.error).toContain('mentions.guildMode');
    }

    const spaces = await client.listSpaces({ platform: 'discord' });
    expect(spaces.ok && spaces.data.spaces[0]?.spaceId).toBe('g1');

    const convs = await client.listConversations({ limit: 50 });
    expect(convs.ok && convs.data.conversations[0]?.conversationKey).toBe('discord:channel:c1');

    const roles = await client.listRoles('g1');
    expect(roles.ok && roles.data.roles[0]?.name).toBe('dev');

    // ループバック外拒否・未設定トークン・401・到達不可（トークン漏洩なし）
    const nonLoopback = new BridgeClient({ enabled: true, bridgeUrl: 'https://evil.example.com', token });
    const nonLoopRes = await nonLoopback.getFiltersConfig();
    expect(!nonLoopRes.ok && nonLoopRes.kind === 'invalid_url').toBe(true);

    const noToken = new BridgeClient({ enabled: true, bridgeUrl: 'http://127.0.0.1:48731', token: '' });
    const noTokRes = await noToken.getFiltersConfig();
    expect(!noTokRes.ok && noTokRes.kind === 'missing_token').toBe(true);

    const badToken = new BridgeClient(
      { enabled: true, bridgeUrl: 'http://127.0.0.1:48731', token: 'wrong' },
      { fetch: mockFetch },
    );
    const unauthRes = await badToken.listSpaces();
    expect(!unauthRes.ok && unauthRes.kind === 'unauthorized').toBe(true);

    const crashClient = new BridgeClient(validSettings, {
      fetch: vi.fn(async () => {
        throw new Error(`network error token=${token}`);
      }) as unknown as typeof fetch,
    });
    const crashRes = await crashClient.getFiltersConfig();
    expect(crashRes.ok).toBe(false);
    if (!crashRes.ok) {
      expect(crashRes.kind).toBe('unreachable');
      expect(crashRes.error).not.toContain(token);
    }
  });
});
