import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteHistoryStore } from '@orca-social-bridge/core';
import { ManageConfigUseCase } from '@orca-social-bridge/application';
import {
  ensureWebhookBotOptInMigrated,
  FileSecretVault,
  LegacyConfigMigrator,
  migrateV2ControlPlaneSchema,
  openControlPlaneDatabase,
  runStorageMaintenance,
  SqliteCommunicationRepository,
  SqliteConfigRepository,
  SqliteOutboxRepository,
  SqlitePollerCursorRepository,
  SqliteStoragePolicyRepository,
  SqliteTelemetryRepository,
} from '@orca-social-bridge/infra-sqlite';
import { WEBHOOK_BOTS_CONFIG_KEY, type CanonicalEnvelope } from '@orca-social-bridge/domain';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v2-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeEnvelope(itemKey: string, occurredAt: string, source = 'discord'): CanonicalEnvelope {
  return {
    source,
    itemKey,
    conversationKey: `${source}:room:r-1`,
    scope: 'room',
    containers: [{ kind: 'channel', id: 'r-1', name: 'general' }],
    sender: { id: 'u-1', displayName: 'Alice', kind: 'human' },
    tags: [],
    signals: ['direct_mention'],
    content: {
      rawText: `Text for ${itemKey}`,
      normalizedText: `Text for ${itemKey}`,
      attachments: [],
    },
    traits: {},
    timestamps: {
      occurredAt,
      capturedAt: occurredAt,
    },
  };
}

describe('packages/infra-sqlite: Schema coexistence, metrics, maintenance, and FileSecretVault', () => {
  it('coexists cleanly on top of an existing SqliteHistoryStore database without data loss', () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'bridge.sqlite');

    // 1. Seed a v1 database using SqliteHistoryStore
    const v1Store = new SqliteHistoryStore({ dbPath });
    v1Store.ingestBatch({
      events: [
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:channel:ch-v1',
          scope: 'dm',
          guild: null,
          channel: { id: 'ch-v1', name: 'DM', parentId: null },
          message: {
            id: 'v1-msg-1',
            authorId: 'u-v1',
            authorName: 'Alice',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: false,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'Legacy v1 searchable message',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-09T01:00:00.000Z',
            capturedAt: '2026-12-09T01:00:01.000Z',
            jumpUrl: null,
          },
        },
      ],
    });
    v1Store.close();

    // 2. Apply v2 control-plane migration on the exact same file
    const db = openControlPlaneDatabase(dbPath);
    // Run a second time to verify idempotency
    migrateV2ControlPlaneSchema(db);

    const commRepo = new SqliteCommunicationRepository(db);
    expect(commRepo.saveEnvelope(makeEnvelope('v2-m1', '2026-12-09T02:00:00.000Z'))).toEqual({
      inserted: true,
    });
    expect(commRepo.saveEnvelope(makeEnvelope('v2-m1', '2026-12-09T02:00:00.000Z'))).toEqual({
      inserted: false,
    });

    // 3. Atomic metrics_hourly increments
    const telemetry = new SqliteTelemetryRepository(db);
    telemetry.incrementMetric({
      bucketHour: '2026-12-09T02:00:00Z',
      pipeline: 'discord',
      metric: 'delivered',
      targetBotId: 'inbox-router',
      countDelta: 1,
      sumLatencyMsDelta: 25,
    });
    telemetry.incrementMetric({
      bucketHour: '2026-12-09T02:00:00Z',
      pipeline: 'discord',
      metric: 'delivered',
      targetBotId: 'inbox-router',
      countDelta: 2,
      sumLatencyMsDelta: 55,
    });
    const metrics = telemetry.queryMetrics({ pipeline: 'discord', metric: 'delivered' });
    expect(metrics).toEqual([
      {
        bucketHour: '2026-12-09T02:00:00Z',
        pipeline: 'discord',
        metric: 'delivered',
        targetBotId: 'inbox-router',
        count: 3,
        sumLatencyMs: 80,
      },
    ]);

    // 4. Storage policies & maintenance (including FTS5 optimize on v1 messages_fts and WAL checkpoint)
    const policies = new SqliteStoragePolicyRepository(db);
    policies.upsertPolicy('discord', { mode: 'windowed', retentionDays: 7 });
    policies.upsertPolicy('gmail', { mode: 'metadata_only' });
    commRepo.saveEnvelope(makeEnvelope('old-d1', '2026-11-01T00:00:00.000Z', 'discord'));
    commRepo.saveEnvelope(makeEnvelope('gm-1', '2026-12-09T02:00:00.000Z', 'gmail'));

    const maint = runStorageMaintenance(db, {
      nowMs: Date.parse('2026-12-09T03:00:00.000Z'),
    });
    expect(maint.purgedEnvelopes).toBe(1);
    expect(maint.redactedMetadataOnlyEnvelopes).toBe(1);
    expect(maint.ftsOptimized).toBe(true);
    expect(maint.walCheckpointed).toBe(true);

    const redactedGmail = commRepo.getEnvelopeByItemKey('gmail', 'gm-1');
    expect(redactedGmail?.content.rawText).toBe('');
    db.close();

    // 5. Re-open v1 SqliteHistoryStore and verify v1 data & FTS5 search remain intact
    const v1Reopened = new SqliteHistoryStore({ dbPath });
    const search = v1Reopened.searchMessages({ query: 'Legacy v1 searchable' });
    expect(search.results).toHaveLength(1);
    expect(search.results[0]?.message.id).toBe('v1-msg-1');
    v1Reopened.close();
  });

  it('persists revisioned config updates, rollbacks, and Safe JSON export/import in SQLite', async () => {
    const db = new DatabaseSync(':memory:');
    migrateV2ControlPlaneSchema(db);
    const configRepo = new SqliteConfigRepository(db);
    const manage = new ManageConfigUseCase({ configRepo });

    await manage.updateConfig({
      expectedRevision: 0,
      patch: { 'general.timezone': 'UTC', 'routing.table': { version: 1, defaultAction: { type: 'store_only' }, rules: [] } },
      summary: 'Initial',
    });
    await manage.updateConfig({
      expectedRevision: 1,
      patch: { 'general.timezone': 'Asia/Tokyo' },
      summary: 'Updated timezone',
    });

    const revisions = await manage.listRevisions();
    expect(revisions.map((r) => r.revisionId)).toEqual([2, 1]);

    const rolled = await manage.rollbackToRevision({ targetRevisionId: 1 });
    expect(rolled.revisionId).toBe(3);
    expect(configRepo.getEntry('general.timezone')).toBe('UTC');

    const safeExport = await manage.exportSafeJson();
    expect(safeExport.entries['general.timezone']).toBe('UTC');
    db.close();
  });

  it('enforces 0600 permissions and secret masking in FileSecretVault', () => {
    const dir = createTempDir();
    const vaultPath = join(dir, 'secrets.json');
    const vault = new FileSecretVault(vaultPath);

    const meta1 = vault.setSecret('webhook.inbox-router.url', 'https://127.0.0.1:48000/hook/abc');
    const meta2 = vault.setSecret('webhook.inbox-router.secret', 'whsec_1234567890abcdef');

    expect(meta1.configured).toBe(true);
    expect(meta2.maskedValue).toBe('whsec_****cdef');

    // File must have 0600 permissions
    expect(statSync(vaultPath).mode & 0o777).toBe(0o600);

    // listMetadata never exposes plaintext
    const list = vault.listMetadata();
    expect(JSON.stringify(list)).not.toContain('1234567890abcdef');
    expect(JSON.stringify(list)).not.toContain('https://127.0.0.1:48000/hook/abc');

    // Even if external tool widened permissions to 0644, reading repairs to 0600
    chmodSync(vaultPath, 0o644);
    expect(vault.resolveWebhookTarget('inbox-router')).toEqual({
      url: 'https://127.0.0.1:48000/hook/abc',
      signingSecret: 'whsec_1234567890abcdef',
    });
    expect(statSync(vaultPath).mode & 0o777).toBe(0o600);
  });

  it('migrates legacy config and state files idempotently while leaving originals untouched', () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'bridge.sqlite');
    const vaultPath = join(dir, 'secrets.json');

    const envFile = join(dir, '.env');
    const filtersFile = join(dir, 'filters.local.json');
    const gmailFilterConfigFile = join(dir, 'gmail-filter-config.json');
    const cleConfigFile = join(dir, 'cle-config.json');
    const pendingFile = join(dir, 'pending.json');
    const gchatStateFile = join(dir, 'google-chat-poller-state.json');

    const envRaw = [
      'HOST=127.0.0.1',
      'PORT=48731',
      'BRIDGE_TOKEN=legacy-bridge-token-9999',
      'ORCA_WEBHOOK_URL=https://127.0.0.1:48001/webhook',
      'ORCA_WEBHOOK_SECRET=whsec_bGVnYWN5c2VjcmV0',
      'DRY_RUN=false',
    ].join('\n');
    writeFileSync(envFile, envRaw, 'utf8');
    writeFileSync(filtersFile, JSON.stringify({ version: 1, dm: { enabled: true } }), 'utf8');
    writeFileSync(gmailFilterConfigFile, JSON.stringify({ version: 1, allowedLabels: ['Orca/Inbox'] }), 'utf8');
    writeFileSync(cleConfigFile, JSON.stringify({ termIds: ['2026-fall'], courseIds: ['CS101'] }), 'utf8');
    writeFileSync(gchatStateFile, JSON.stringify({ seenIds: ['spaces/1/messages/10'] }), 'utf8');
    writeFileSync(
      pendingFile,
      JSON.stringify({
        version: 2,
        pending: [
          {
            conversationKey: 'discord:channel:ch-55',
            source: 'discord',
            scope: 'dm',
            reason: 'dm',
            delayMs: 1800000,
            messages: [
              {
                platform: 'discord',
                scope: 'dm',
                message: {
                  id: 'msg-55',
                  authorId: 'u-55',
                  authorName: 'Alice',
                  authorIsBot: false,
                  isSelf: false,
                  content: 'Pending legacy message',
                  timestamp: '2026-12-09T03:00:00.000Z',
                  capturedAt: '2026-12-09T03:00:01.000Z',
                },
              },
            ],
          },
        ],
        sending: [],
      }),
      'utf8',
    );

    const db = openControlPlaneDatabase(dbPath);
    const secretVault = new FileSecretVault(vaultPath);
    const migrator = new LegacyConfigMigrator({
      db,
      secretVault,
      paths: {
        envFile,
        filtersFile,
        gmailFilterConfigFile,
        cleConfigFile,
        pendingFile,
        googleChatPollerStateFile: gchatStateFile,
      },
      nowMs: () => Date.parse('2026-12-09T04:00:00.000Z'),
    });

    const firstRun = migrator.migrate();
    expect(firstRun.alreadyMigrated).toBe(false);
    expect(firstRun.revisionId).toBe(1);
    expect(firstRun.importedSecrets).toContain('bridge.token');
    expect(firstRun.importedSecrets).toContain('webhook.default.url');
    expect(firstRun.importedSecrets).toContain('webhook.default.secret');
    expect(firstRun.importedConfigKeys).toEqual(
      expect.arrayContaining(['daemon.env_settings', 'discord.filters', 'gmail.filters', 'cle.config']),
    );
    expect(firstRun.importedPollerCursors).toEqual(['google_chat']);
    expect(firstRun.importedPendingBatches).toBe(1);

    // Verify secrets went to FileSecretVault and NOT into SQLite config
    const configRepo = new SqliteConfigRepository(db);
    const snapshotJson = JSON.stringify(configRepo.getSnapshot());
    expect(snapshotJson).not.toContain('legacy-bridge-token-9999');
    expect(snapshotJson).not.toContain('whsec_bGVnYWN5c2VjcmV0');
    expect(secretVault.getSecret('bridge.token')).toBe('legacy-bridge-token-9999');

    const cursorRepo = new SqlitePollerCursorRepository(db);
    expect(cursorRepo.getCursor('google_chat')?.cursor).toEqual({ seenIds: ['spaces/1/messages/10'] });

    const outboxRepo = new SqliteOutboxRepository(db);
    expect(outboxRepo.listBatchesByStatus('pending')).toHaveLength(1);

    // Original files remain completely untouched on disk
    expect(readFileSync(envFile, 'utf8')).toBe(envRaw);

    // Second run is strictly idempotent no-op
    const secondRun = migrator.migrate();
    expect(secondRun.alreadyMigrated).toBe(true);
    expect(secondRun.revisionId).toBeNull();
    expect(configRepo.listRevisions()).toHaveLength(1);

    db.close();
  });

  it('normalizes ORCA_GMAIL_WEBHOOK_URL, ORCA_CLE_WEBHOOK_URL, handled/lastSyncAt cursors, and seeds routing.table', () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'bridge.sqlite');
    const vaultPath = join(dir, 'secrets.json');
    const envFile = join(dir, '.env');
    const gchatStateFile = join(dir, 'google-chat-poller-state.json');
    const cleStateFile = join(dir, 'cle-poller-state.json');

    writeFileSync(
      envFile,
      [
        'BRIDGE_TOKEN=prod-tok-123',
        'ORCA_WEBHOOK_URL=https://orca.local/hooks/wh_dc',
        'ORCA_WEBHOOK_SECRET=whsec_ZGlzY29yZHNlY3JldDEyMzQ1Njc4',
        'GOOGLE_CHAT_ORCA_WEBHOOK_URL=https://orca.local/hooks/wh_gc',
        'ORCA_GMAIL_WEBHOOK_URL=https://orca.local/hooks/wh_gm',
        'ORCA_CLE_WEBHOOK_URL=https://orca.local/hooks/wh_cle',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(gchatStateFile, JSON.stringify({ version: 1, handled: { 'spaces/1/messages/99': 1_800_000_000_000 } }), 'utf8');
    writeFileSync(cleStateFile, JSON.stringify({ version: 1, lastSyncAt: '2026-12-08T18:45:00.000Z' }), 'utf8');

    const db = openControlPlaneDatabase(dbPath);
    const secretVault = new FileSecretVault(vaultPath);
    const migrator = new LegacyConfigMigrator({
      db,
      secretVault,
      paths: {
        envFile,
        googleChatPollerStateFile: gchatStateFile,
        clePollerStateFile: cleStateFile,
      },
      targetBotMapping: {
        discord: 'Router Alpha',
        google_chat: 'Router Alpha',
        gmail: 'Router Alpha',
        cle: 'Course Bot',
      },
      nowMs: () => Date.parse('2026-12-09T04:00:00.000Z'),
    });

    const res = migrator.migrate();
    expect(res.importedSecrets).toEqual(
      expect.arrayContaining(['webhook.default.url', 'webhook.google_chat.url', 'webhook.gmail.url', 'webhook.cle.url']),
    );
    expect(res.importedConfigKeys).toContain('routing.table');

    const cursorRepo = new SqlitePollerCursorRepository(db);
    expect(cursorRepo.getCursor('google_chat')?.cursor).toMatchObject({
      seenIds: { 'spaces/1/messages/99': 1_800_000_000_000 },
    });
    expect(cursorRepo.getCursor('cle')?.cursor).toMatchObject({
      lastSeenIso: '2026-12-08T18:45:00.000Z',
    });

    const configRepo = new SqliteConfigRepository(db);
    const table = configRepo.getEntry<{ rules: Array<{ action: { targetBotId: string; webhookRef: string } }> }>('routing.table');
    expect(table?.rules).toHaveLength(4);
    expect(table?.rules.find((r) => r.action.webhookRef === 'cle')?.action.targetBotId).toBe('Course Bot');
    expect(table?.rules.find((r) => r.action.webhookRef === 'gmail')?.action.targetBotId).toBe('Router Alpha');
    expect(configRepo.getEntry(WEBHOOK_BOTS_CONFIG_KEY)).toEqual({
      version: 1,
      optInBotIds: ['Course Bot', 'Router Alpha'],
    });

    db.close();
  });

  it('auto-inherits orca.webhook_bots idempotently for pre-existing v2 SQLite databases without overwriting explicit empty configs', async () => {
    const dir = createTempDir();
    const db = openControlPlaneDatabase(join(dir, 'bridge.sqlite'));
    const vault = new FileSecretVault(join(dir, 'secrets.json'));
    const configRepo = new SqliteConfigRepository(db);
    const manage = new ManageConfigUseCase({ configRepo });

    vault.setSecret('webhook.default.url', 'https://127.0.0.1:48001/hooks/wh_1');
    vault.setSecret('webhook.Ops Bot.url', 'https://127.0.0.1:48001/hooks/wh_2');
    await manage.updateConfig({
      expectedRevision: 0,
      patch: {
        'routing.table': {
          version: 1,
          defaultAction: { type: 'store_only' },
          rules: [
            {
              id: 'r1',
              name: 'Discord Rule',
              priority: 10,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'discord' },
              action: { type: 'deliver', targetBotId: 'Alpha Bot', webhookRef: 'default' },
            },
          ],
        },
      },
      summary: 'Pre-existing v2 routing without opt-in key',
    });

    // First migration run auto-inherits Alpha Bot (mapped from default) and Ops Bot (Vault)
    const first = ensureWebhookBotOptInMigrated({ db, secretVault: vault });
    expect(first).toEqual({ applied: true, optInBotIds: ['Alpha Bot', 'Ops Bot'] });
    expect(configRepo.getEntry(WEBHOOK_BOTS_CONFIG_KEY)).toEqual({
      version: 1,
      optInBotIds: ['Alpha Bot', 'Ops Bot'],
    });

    // User explicitly opts out all bots -> empty array saved
    const snap = configRepo.getSnapshot();
    await manage.updateConfig({
      expectedRevision: snap.revisionId,
      patch: { [WEBHOOK_BOTS_CONFIG_KEY]: { version: 1, optInBotIds: [] } },
      summary: 'Explicitly disable all webhook bots',
    });

    // Subsequent startup migration is strictly idempotent and preserves explicit empty array
    const second = ensureWebhookBotOptInMigrated({ db, secretVault: vault });
    expect(second.applied).toBe(false);
    expect(configRepo.getEntry(WEBHOOK_BOTS_CONFIG_KEY)).toEqual({
      version: 1,
      optInBotIds: [],
    });

    db.close();
  });

  it('treats duplicate v2_delivery_events.event_id inserts idempotently without losing the original row', () => {
    const db = new DatabaseSync(':memory:');
    migrateV2ControlPlaneSchema(db);
    const telemetry = new SqliteTelemetryRepository(db);

    telemetry.recordEvent({
      eventId: 'evt_dup_1',
      batchId: null,
      source: 'google_chat',
      conversationKey: 'gchat:space:s1',
      targetBotId: null,
      eventType: 'poll_success',
      status: 'ok',
      latencyMs: 15,
      detail: { marker: 'first' },
      createdAt: '2026-12-09T10:00:00.000Z',
    });

    // Re-recording the exact same eventId must not throw UNIQUE constraint failed
    expect(() =>
      telemetry.recordEvent({
        eventId: 'evt_dup_1',
        batchId: null,
        source: 'google_chat',
        conversationKey: 'gchat:space:s1',
        targetBotId: null,
        eventType: 'poll_error',
        status: 'error',
        latencyMs: 99,
        detail: { marker: 'second' },
        createdAt: '2026-12-09T10:05:00.000Z',
      }),
    ).not.toThrow();

    const events = telemetry.listEvents({ source: 'google_chat' });
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe('poll_success');
    expect(events[0]?.detail).toEqual({ marker: 'first' });

    db.close();
  });
});
