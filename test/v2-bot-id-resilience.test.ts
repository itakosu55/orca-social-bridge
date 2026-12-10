import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOT_DIRECTORY_CONFIG_KEY,
  WEBHOOK_BOTS_CONFIG_KEY,
  WEBHOOK_TARGETS_CONFIG_KEY,
  resolveBotDisplayName,
  resolveCanonicalBotId,
  type BotDirectoryConfig,
} from '@orca-social-bridge/domain';
import {
  BOT_ID_CANONICAL_MIGRATION_NAME,
  FileSecretVault,
  SqliteConfigRepository,
  migrateToCanonicalBotIds,
  migrateV2ControlPlaneSchema,
  openControlPlaneDatabase,
  webhookSigningSecretKey,
  webhookUrlSecretKey,
} from '@orca-social-bridge/infra-sqlite';
import {
  OrcaTopologyInspector,
  createBridgeServer,
  loadBridgeConfig,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const BOT_INBOX_UUID = 'a27d28ce-5c37-4869-af48-d4c45de0f80d';
const BOT_GDG_UUID = '362cad72-ac57-42d3-bd53-d01a9f174e80';
const BOT_OSAKA_UUID = '88013dff-a4ab-47d6-868a-5f48c540d483';
const BOT_RETIRED_UUID = '99999999-1111-4222-8333-444444444444';

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];
const extraServers: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-bot-id-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'bot-resilience-token-12345',
      DRY_RUN: 'false',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
      WEBHOOK_MAX_ATTEMPTS: '2',
    },
    { envFile: '__nonexistent__.env', cwd: dir },
  );
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (extraServers.length > 0) {
    await extraServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 1 Bot ID Resilience & WebhookRef Architecture', () => {
  it('runs idempotent bot_id_canonical_v1 migration via wh_... reverse lookup, merges metrics, and defers if Orca CLI is unavailable', () => {
    const dir = makeTempDir();
    const db = openControlPlaneDatabase(join(dir, 'bridge.sqlite'));
    const vault = new FileSecretVault(join(dir, 'secrets.json'));

    try {
      // Seed legacy secrets using mutable Bot display names and custom refs
      vault.setSecret(
        webhookUrlSecretKey('GDGoC Osaka'),
        'http://127.0.0.1:18789/hooks/wh_gdgoc_01/orcawh_tok_a',
      );
      vault.setSecret(webhookSigningSecretKey('GDGoC Osaka'), 'whsec_gdg_secret');
      vault.setSecret(
        webhookUrlSecretKey('Inbox Router'),
        'http://127.0.0.1:18789/hooks/wh_inbox_dc/orcawh_tok_b',
      );
      vault.setSecret(
        webhookUrlSecretKey('google_chat'),
        'http://127.0.0.1:18789/hooks/wh_inbox_gchat/orcawh_tok_c',
      );

      const configRepo = new SqliteConfigRepository(db);
      configRepo.commitSnapshot({
        entries: {
          'routing.table': {
            version: 1,
            defaultAction: { type: 'store_only', reason: 'default' },
            rules: [
              {
                id: 'r-gdg',
                name: 'GDG Rule',
                priority: 100,
                enabled: true,
                when: { op: 'eq', field: 'source', value: 'discord' },
                action: { type: 'deliver', targetBotId: 'GDGoC Osaka', webhookRef: 'GDGoC Osaka' },
              },
              {
                id: 'r-inbox-gchat',
                name: 'Inbox GChat',
                priority: 90,
                enabled: true,
                when: { op: 'eq', field: 'source', value: 'google_chat' },
                action: { type: 'deliver', targetBotId: 'Inbox Router', webhookRef: 'google_chat' },
              },
            ],
          },
          [WEBHOOK_BOTS_CONFIG_KEY]: {
            version: 1,
            optInBotIds: ['GDGoC Osaka', 'Inbox Router'],
          },
        },
        summary: 'legacy config seed',
        changedAt: '2026-12-10T00:00:00.000Z',
      });

      // Seed legacy outbox batch, delivery event, and colliding v2_metrics_hourly buckets
      db.prepare(
        `INSERT INTO v2_outbox_batches (
          batch_id, source, conversation_key, target_bot_id, webhook_ref, status, handling_status,
          window_state_json, first_seen_at, due_at, max_wait_at, attempts, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'batch-legacy-1',
        'discord',
        'discord:channel:123',
        'GDGoC Osaka',
        'GDGoC Osaka',
        'pending',
        'unreplied',
        JSON.stringify({
          batchId: 'batch-legacy-1',
          targetBotId: 'GDGoC Osaka',
          webhookRef: 'GDGoC Osaka',
        }),
        '2026-12-10T00:00:00.000Z',
        '2026-12-10T00:05:00.000Z',
        '2026-12-10T00:30:00.000Z',
        0,
        '2026-12-10T00:00:00.000Z',
      );

      db.prepare(
        `INSERT INTO v2_delivery_events (
          event_id, batch_id, source, conversation_key, target_bot_id, event_type, status,
          latency_ms, detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'ev-legacy-1',
        'batch-legacy-1',
        'discord',
        'discord:channel:123',
        'GDGoC Osaka',
        'delivery_succeeded',
        'succeeded',
        42,
        JSON.stringify({ targetBotId: 'GDGoC Osaka', webhookRef: 'GDGoC Osaka', httpStatus: 200 }),
        '2026-12-10T00:01:00.000Z',
      );

      db.prepare(
        `INSERT INTO v2_metrics_hourly (bucket_hour, pipeline, metric, target_bot_id, count, sum_latency_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('2026-12-10T00', 'delivery', 'delivery_succeeded', 'GDGoC Osaka', 3, 150);
      db.prepare(
        `INSERT INTO v2_metrics_hourly (bucket_hour, pipeline, metric, target_bot_id, count, sum_latency_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('2026-12-10T00', 'delivery', 'delivery_succeeded', BOT_GDG_UUID, 2, 50);

      // 1. Orca CLI unavailable -> must defer WITHOUT marking bot_id_canonical_v1 applied
      const deferred = migrateToCanonicalBotIds({
        db,
        secretVault: vault,
        discoveredBots: [],
        orcaCliAvailable: false,
        nowMs: () => 1_765_000_010_000,
      });
      expect(deferred.applied).toBe(false);
      expect(deferred.deferredReason).toBe('orca_cli_unavailable_with_unresolved_refs');
      expect(deferred.unresolvedRefs).toEqual(expect.arrayContaining(['GDGoC Osaka', 'Inbox Router']));
      expect(
        db.prepare('SELECT 1 FROM v2_migrations WHERE name = ?').get(BOT_ID_CANONICAL_MIGRATION_NAME),
      ).toBeUndefined();

      // 2. Now run with discovered Orca Bots (renamed GDGoC Osaka -> Google Developer Groups, matched via wh_gdgoc_01)
      const applied = migrateToCanonicalBotIds({
        db,
        secretVault: vault,
        orcaCliAvailable: true,
        nowMs: () => 1_765_000_020_000,
        discoveredBots: [
          {
            id: BOT_GDG_UUID,
            name: 'Google Developer Groups',
            status: 'active',
            folderSlug: 'gdgoc-osaka',
            hooks: [{ hookId: 'wh_gdgoc_01', automationId: 'auto-gdg', automationName: 'Discord Intake' }],
          },
          {
            id: BOT_INBOX_UUID,
            name: 'Inbox Router',
            status: 'active',
            folderSlug: 'inbox-router',
            hooks: [
              { hookId: 'wh_inbox_dc', automationId: 'auto-dc' },
              { hookId: 'wh_inbox_gchat', automationId: 'auto-gchat' },
            ],
          },
        ],
      });

      expect(applied.applied).toBe(true);
      expect(applied.alreadyMigrated).toBe(false);
      expect(applied.unresolvedRefs).toEqual([]);
      expect(applied.migratedBotMappings['GDGoC Osaka']).toBe(BOT_GDG_UUID);
      expect(applied.migratedWebhookRefs['GDGoC Osaka']).toBe('wh_gdgoc_01');
      expect(applied.migratedWebhookRefs['Inbox Router']).toBe('wh_inbox_dc');
      expect(applied.migratedWebhookRefs['google_chat']).toBe('wh_inbox_gchat');
      expect(applied.updatedOutboxBatches).toBe(1);
      expect(applied.updatedDeliveryEvents).toBe(1);
      expect(applied.mergedMetricRows).toBe(1);

      // Verify Vault keys migrated cleanly & legacy keys cleaned up
      expect(vault.getSecret(webhookUrlSecretKey('wh_gdgoc_01'))).toContain('wh_gdgoc_01');
      expect(vault.getSecret(webhookSigningSecretKey('wh_gdgoc_01'))).toBe('whsec_gdg_secret');
      expect(vault.getSecret(webhookUrlSecretKey('wh_inbox_dc'))).toContain('wh_inbox_dc');
      expect(vault.getSecret(webhookUrlSecretKey('wh_inbox_gchat'))).toContain('wh_inbox_gchat');
      expect(vault.getSecret(webhookUrlSecretKey('GDGoC Osaka'))).toBeNull();
      expect(vault.getSecret(webhookUrlSecretKey('Inbox Router'))).toBeNull();
      expect(vault.getSecret(webhookUrlSecretKey('google_chat'))).toBeNull();

      // Verify routing.table, orca.webhook_bots, orca.bot_directory, orca.webhook_targets
      const routing = configRepo.getEntry<{
        rules: Array<{ id: string; action: { targetBotId: string; webhookRef: string } }>;
      }>('routing.table')!;
      expect(routing.rules.find((r) => r.id === 'r-gdg')?.action).toMatchObject({
        targetBotId: BOT_GDG_UUID,
        webhookRef: 'wh_gdgoc_01',
      });
      expect(routing.rules.find((r) => r.id === 'r-inbox-gchat')?.action).toMatchObject({
        targetBotId: BOT_INBOX_UUID,
        webhookRef: 'wh_inbox_gchat',
      });

      const optIn = configRepo.getEntry<{ optInBotIds: string[] }>(WEBHOOK_BOTS_CONFIG_KEY)!;
      expect(optIn.optInBotIds).toEqual([BOT_GDG_UUID, BOT_INBOX_UUID]);

      const dir = configRepo.getEntry<BotDirectoryConfig>(BOT_DIRECTORY_CONFIG_KEY)!;
      expect(dir.bots[BOT_GDG_UUID]?.currentName).toBe('Google Developer Groups');
      expect(dir.bots[BOT_GDG_UUID]?.aliases).toContain('GDGoC Osaka');

      const targets = configRepo.getEntry<{ targets: Record<string, { botId: string; hookId?: string }> }>(
        WEBHOOK_TARGETS_CONFIG_KEY,
      )!;
      expect(targets.targets['wh_inbox_dc']?.botId).toBe(BOT_INBOX_UUID);
      expect(targets.targets['wh_inbox_gchat']?.botId).toBe(BOT_INBOX_UUID);

      // Verify SQLite outbox, delivery_events, and merged v2_metrics_hourly
      const outboxRow = db
        .prepare('SELECT target_bot_id, webhook_ref, window_state_json FROM v2_outbox_batches WHERE batch_id = ?')
        .get('batch-legacy-1') as { target_bot_id: string; webhook_ref: string; window_state_json: string };
      expect(outboxRow.target_bot_id).toBe(BOT_GDG_UUID);
      expect(outboxRow.webhook_ref).toBe('wh_gdgoc_01');
      expect(JSON.parse(outboxRow.window_state_json)).toMatchObject({
        targetBotId: BOT_GDG_UUID,
        webhookRef: 'wh_gdgoc_01',
      });

      const eventRow = db
        .prepare('SELECT target_bot_id, detail_json FROM v2_delivery_events WHERE event_id = ?')
        .get('ev-legacy-1') as { target_bot_id: string; detail_json: string };
      expect(eventRow.target_bot_id).toBe(BOT_GDG_UUID);
      expect(JSON.parse(eventRow.detail_json)).toMatchObject({
        targetBotId: BOT_GDG_UUID,
        webhookRef: 'wh_gdgoc_01',
      });

      const metricRows = db
        .prepare('SELECT target_bot_id, count, sum_latency_ms FROM v2_metrics_hourly WHERE metric = ?')
        .all('delivery_succeeded') as Array<{ target_bot_id: string; count: number; sum_latency_ms: number }>;
      expect(metricRows).toEqual([{ target_bot_id: BOT_GDG_UUID, count: 5, sum_latency_ms: 200 }]);

      // 3. Re-running is strictly idempotent
      const second = migrateToCanonicalBotIds({
        db,
        secretVault: vault,
        discoveredBots: [],
        orcaCliAvailable: true,
      });
      expect(second.alreadyMigrated).toBe(true);
      expect(second.applied).toBe(false);
    } finally {
      db.close();
    }
  });

  it('survives Bot renames with zero config edits, supports 1 Bot : N Webhooks, handles non-ASCII names, and normalizes MCP telemetry', async () => {
    const dir = makeTempDir();
    const orcaBotsDir = join(dir, 'orca-bots');
    mkdirSync(join(orcaBotsDir, 'osaka-univ'), { recursive: true });
    writeFileSync(
      join(orcaBotsDir, 'osaka-univ', 'bot.json'),
      JSON.stringify({ id: BOT_OSAKA_UUID, name: '大阪大学', folderSlug: 'osaka-univ' }),
      'utf8',
    );

    const receivedCalls: Array<{ path: string; targetBotId?: string; targetBotName?: string }> = [];
    const mockReceiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          targetBotId?: string;
          targetBotName?: string;
        };
        receivedCalls.push({
          path: req.url ?? '',
          targetBotId: body.targetBotId,
          targetBotName: body.targetBotName,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => mockReceiver.listen(0, '127.0.0.1', resolve));
    const port = (mockReceiver.address() as { port: number }).port;
    extraServers.push({ close: () => new Promise<void>((resolve) => mockReceiver.close(() => resolve())) });

    // Mutable simulated Orca bot registry that renames midway
    let gdgName = 'GDGoC Osaka';
    let osakaName = '大阪大学';
    let includeRetiredBot = false;

    const handle = createBridgeServer({
      config: makeConfig(dir),
      outboxFlushIntervalMs: 60_000,
      topologyInspectorOptions: {
        cacheTtlMs: 0,
        orcaBotsDir,
        execRunner: async (_file, args) => {
          const cmd = args.join(' ');
          if (cmd.startsWith('bot list')) {
            const bots = [
              { id: BOT_INBOX_UUID, name: 'Inbox Router', status: 'active' },
              { id: BOT_GDG_UUID, name: gdgName, status: 'active' },
              { id: BOT_OSAKA_UUID, name: osakaName, status: 'active' },
            ];
            if (includeRetiredBot) {
              bots.push({ id: BOT_RETIRED_UUID, name: 'Retired Bot', status: 'active' });
            }
            return { exitCode: 0, stderr: '', stdout: JSON.stringify(bots) };
          }
          if (cmd.startsWith('automations list')) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify([
                { id: 'auto-inb-dc', botId: BOT_INBOX_UUID, bot: 'Inbox Router', enabled: true, triggerType: 'webhook' },
                { id: 'auto-inb-gc', botId: BOT_INBOX_UUID, bot: 'Inbox Router', enabled: true, triggerType: 'webhook' },
                { id: 'auto-gdg', botId: BOT_GDG_UUID, bot: gdgName, enabled: true, triggerType: 'webhook' },
                { id: 'auto-osaka', botId: BOT_OSAKA_UUID, bot: osakaName, enabled: true, triggerType: 'webhook' },
              ]),
            };
          }
          if (cmd.startsWith('webhooks list')) {
            if (cmd.includes(BOT_INBOX_UUID)) {
              return {
                exitCode: 0,
                stderr: '',
                stdout: JSON.stringify([
                  { id: 'wh_inbox_dc', automationId: 'auto-inb-dc', name: 'Discord Webhook' },
                  { id: 'wh_inbox_gc', automationId: 'auto-inb-gc', name: 'GChat Webhook' },
                ]),
              };
            }
            if (cmd.includes(BOT_GDG_UUID)) {
              return {
                exitCode: 0,
                stderr: '',
                stdout: JSON.stringify([{ id: 'wh_gdg', automationId: 'auto-gdg', name: 'GDG Hook' }]),
              };
            }
            if (cmd.includes(BOT_OSAKA_UUID)) {
              return {
                exitCode: 0,
                stderr: '',
                stdout: JSON.stringify([{ id: 'wh_osaka', automationId: 'auto-osaka', name: 'Osaka Hook' }]),
              };
            }
            return { exitCode: 0, stderr: '', stdout: '[]' };
          }
          if (cmd.startsWith('bot tools')) {
            return { exitCode: 0, stderr: '', stdout: JSON.stringify({ own: ['orca-social-bridge'], inherited: [], problems: [] }) };
          }
          return { exitCode: 1, stderr: '', stdout: '' };
        },
      },
    });
    handles.push(handle);
    const { url } = await handle.start();
    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer bot-resilience-token-12345',
    };

    // Configure 1 Bot : 2 Webhooks for Inbox Router + GDG + Osaka Univ
    for (const [ref, botId] of [
      ['wh_inbox_dc', BOT_INBOX_UUID],
      ['wh_inbox_gc', BOT_INBOX_UUID],
      ['wh_gdg', BOT_GDG_UUID],
      ['wh_osaka', BOT_OSAKA_UUID],
    ] as const) {
      const res = await fetch(`${url}/v2/webhooks/${ref}`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          botId,
          label: ref,
          url: `http://127.0.0.1:${port}/hooks/${ref}/orcawh_sec_${ref}`,
        }),
      });
      expect(res.status).toBe(200);
    }

    // Opt-in using canonical UUIDs + non-ASCII fallback verification
    for (const botId of [BOT_INBOX_UUID, BOT_GDG_UUID, BOT_OSAKA_UUID]) {
      const optInRes = await fetch(`${url}/v2/webhooks/${botId}/opt-in`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ optedIn: true }),
      });
      expect(optInRes.status).toBe(200);
    }

    // Save routing rules targeting canonical UUIDs & separate webhookRefs for 1 Bot : N Webhooks
    const rulesRes = await fetch(`${url}/v2/routing/rules`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        routingTable: {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'default' },
          rules: [
            {
              id: 'r-inb-dc',
              name: 'Inbox Discord',
              priority: 100,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'discord' },
              action: {
                type: 'deliver',
                targetBotId: BOT_INBOX_UUID,
                webhookRef: 'wh_inbox_dc',
                debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0 },
              },
            },
            {
              id: 'r-inb-gc',
              name: 'Inbox GChat',
              priority: 90,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'google_chat' },
              action: {
                type: 'deliver',
                targetBotId: BOT_INBOX_UUID,
                webhookRef: 'wh_inbox_gc',
                debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0 },
              },
            },
            {
              id: 'r-osaka',
              name: 'Osaka CLE',
              priority: 80,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'cle' },
              action: {
                type: 'deliver',
                targetBotId: BOT_OSAKA_UUID,
                webhookRef: 'wh_osaka',
                debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0 },
              },
            },
          ],
        },
      }),
    });
    expect(rulesRes.status).toBe(200);

    // Initial topology check populates orca.bot_directory with initial names
    const topoBefore = (await (await fetch(`${url}/v2/topology`, { headers: authHeaders })).json()) as {
      warnings: Array<{ code: string }>;
      botDirectory?: BotDirectoryConfig['bots'];
    };
    expect(topoBefore.warnings).toEqual([]);
    expect(topoBefore.botDirectory?.[BOT_GDG_UUID]?.currentName).toBe('GDGoC Osaka');
    expect(topoBefore.botDirectory?.[BOT_OSAKA_UUID]?.currentName).toBe('大阪大学');

    // Rename BOTH Bots in Orca without touching any bridge config or rules!
    gdgName = 'Google Developer Groups';
    osakaName = 'Osaka Univ';

    const topoAfter = (await (await fetch(`${url}/v2/topology`, { headers: authHeaders })).json()) as {
      warnings: Array<{ code: string }>;
      botDirectory?: BotDirectoryConfig['bots'];
      nodes: Array<{ id: string; label: string; meta: Record<string, unknown> }>;
    };
    expect(topoAfter.warnings).toEqual([]);
    expect(topoAfter.botDirectory?.[BOT_GDG_UUID]).toMatchObject({
      botId: BOT_GDG_UUID,
      currentName: 'Google Developer Groups',
      lastKnownName: 'Google Developer Groups',
      aliases: ['GDGoC Osaka'],
    });
    expect(topoAfter.botDirectory?.[BOT_OSAKA_UUID]).toMatchObject({
      botId: BOT_OSAKA_UUID,
      currentName: 'Osaka Univ',
      aliases: ['大阪大学'],
    });
    expect(topoAfter.nodes.find((n) => n.id === `bot:${BOT_GDG_UUID}`)?.label).toBe(
      'Google Developer Groups',
    );

    // Deliver 1 Bot : 2 Webhooks + renamed non-ASCII bot seamlessly
    for (const [source, conv] of [
      ['discord', 'discord:channel:d1'],
      ['google_chat', 'google_chat:space:g1'],
      ['cle', 'cle:course:c1'],
    ] as const) {
      await handle.v2.ingestUseCase.execute({
        source,
        itemKey: `msg-${source}-1`,
        conversationKey: conv,
        scope: 'direct',
        containers: [],
        sender: { id: 'u1', displayName: 'Tester', kind: 'human' },
        tags: [],
        signals: ['direct_message'],
        content: { rawText: 'Hello', normalizedText: 'Hello', attachments: [] },
        traits: {},
        timestamps: { occurredAt: new Date().toISOString(), capturedAt: new Date().toISOString() },
      });
    }
    const flushRes = await handle.v2.flushOutboxUseCase.execute();
    expect(flushRes.deliveredCount).toBe(3);

    expect(receivedCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: '/hooks/wh_inbox_dc/orcawh_sec_wh_inbox_dc',
          targetBotId: BOT_INBOX_UUID,
          targetBotName: 'Inbox Router',
        }),
        expect.objectContaining({
          path: '/hooks/wh_inbox_gc/orcawh_sec_wh_inbox_gc',
          targetBotId: BOT_INBOX_UUID,
          targetBotName: 'Inbox Router',
        }),
        expect.objectContaining({
          path: '/hooks/wh_osaka/orcawh_sec_wh_osaka',
          targetBotId: BOT_OSAKA_UUID,
          targetBotName: 'Osaka Univ',
        }),
      ]),
    );

    // MCP telemetry using historical alias ('GDGoC Osaka'), non-ASCII ('大阪大学'), and UUID all resolve to canonical UUID
    for (const botParam of [encodeURIComponent('GDGoC Osaka'), encodeURIComponent('大阪大学'), BOT_GDG_UUID]) {
      const mcpRes = await fetch(`${url}/mcp?bot=${botParam}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_conversations', arguments: {} },
        }),
      });
      expect(mcpRes.status).toBe(200);
    }

    const clientsRes = await fetch(`${url}/v2/mcp/clients`, { headers: authHeaders });
    const clientsJson = (await clientsRes.json()) as {
      clients: Array<{ botId: string; totalCalls: number; botDisplayName?: string }>;
    };
    const gdgMcp = clientsJson.clients.find((c) => c.botId === BOT_GDG_UUID);
    expect(gdgMcp?.totalCalls).toBe(2);
    expect(gdgMcp?.botDisplayName).toBe('Google Developer Groups');
    const osakaMcp = clientsJson.clients.find((c) => c.botId === BOT_OSAKA_UUID);
    expect(osakaMcp?.totalCalls).toBe(1);
    expect(osakaMcp?.botDisplayName).toBe('Osaka Univ');

    // Verify deleted/missing Bot reports lastKnownName & missing_in_orca without duplicate ghost nodes
    const missingInspector = new OrcaTopologyInspector({
      orcaBotsDir: join(dir, 'missing-bots-dir'),
      agentMcpConfigPath: join(dir, 'missing-mcp.json'),
      agentPluginsDir: join(dir, 'missing-plugins'),
      getWebhookBotOptIn: () => ({ version: 1, optInBotIds: [BOT_RETIRED_UUID] }),
      getBotDirectory: () => ({
        version: 1,
        bots: {
          [BOT_RETIRED_UUID]: {
            botId: BOT_RETIRED_UUID,
            currentName: 'Retired Community Bot',
            lastKnownName: 'Retired Community Bot',
            aliases: ['Old Community Bot'],
            status: 'active',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        },
      }),
      execRunner: async (_f, args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return { exitCode: 0, stderr: '', stdout: JSON.stringify([{ id: BOT_INBOX_UUID, name: 'Inbox Router', status: 'active' }]) };
        }
        return { exitCode: 0, stderr: '', stdout: '[]' };
      },
    });
    const missingSnap = await missingInspector.inspect();
    const missingNodes = missingSnap.nodes.filter((n) => n.id === `bot:${BOT_RETIRED_UUID}`);
    expect(missingNodes).toHaveLength(1);
    expect(missingNodes[0]?.label).toBe('Retired Community Bot');
    expect(missingSnap.botDirectory?.[BOT_RETIRED_UUID]?.status).toBe('missing_in_orca');
    expect(
      missingSnap.warnings.some(
        (w) =>
          w.code === 'opted_in_bot_missing_in_orca' &&
          w.entityId === BOT_RETIRED_UUID &&
          w.message.includes('Retired Community Bot'),
      ),
    ).toBe(true);
    expect(includeRetiredBot).toBe(false);
    expect(resolveBotDisplayName(BOT_RETIRED_UUID, missingSnap.botDirectory)).toBe('Retired Community Bot');
    expect(resolveCanonicalBotId('Old Community Bot', missingSnap.botDirectory)).toBe(BOT_RETIRED_UUID);

    // Verify lastTestResult stays isolated per webhookRef (never shared across two refs of the same Bot)
    const testDcRes = await fetch(`${url}/v2/webhooks/wh_inbox_dc/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(testDcRes.status).toBe(200);
    const listAfterTestRes = await fetch(`${url}/v2/webhooks`, { headers: authHeaders });
    const listAfterTestJson = (await listAfterTestRes.json()) as {
      webhooks: Array<{ webhookRef: string; lastTestResult: unknown }>;
    };
    const dcHook = listAfterTestJson.webhooks.find((w) => w.webhookRef === 'wh_inbox_dc');
    const gcHook = listAfterTestJson.webhooks.find((w) => w.webhookRef === 'wh_inbox_gc');
    expect(dcHook?.lastTestResult).not.toBeNull();
    expect(gcHook?.lastTestResult).toBeNull();
  });

  it('defers bot_id_canonical_v1 when partialDiscovery leaves unresolved legacy refs', () => {
    const dir = makeTempDir();
    const db = openControlPlaneDatabase(join(dir, 'partial.sqlite'));
    const vault = new FileSecretVault(join(dir, 'secrets.json'));
    try {
      vault.setSecret(webhookUrlSecretKey('Unknown Ref'), 'http://127.0.0.1:18789/hooks/wh_missing/orcawh_x');
      const partial = migrateToCanonicalBotIds({
        db,
        secretVault: vault,
        discoveredBots: [],
        orcaCliAvailable: true,
        partialDiscovery: true,
        nowMs: () => 1_765_000_000_000,
      });
      expect(partial.applied).toBe(false);
      expect(partial.deferredReason).toBe('orca_cli_partial_discovery_with_unresolved_refs');
      expect(partial.unresolvedRefs).toContain('Unknown Ref');
      expect(
        db.prepare('SELECT 1 FROM v2_migrations WHERE name = ?').get(BOT_ID_CANONICAL_MIGRATION_NAME),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
