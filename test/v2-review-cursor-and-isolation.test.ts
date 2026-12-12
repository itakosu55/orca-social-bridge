import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  DEFAULT_GDG_BOT_ID,
  DEFAULT_INBOX_ROUTER_BOT_ID,
  DEFAULT_OSAKA_UNIV_BOT_ID,
  parseCanonicalEnvelope,
} from '@orca-social-bridge/domain';
import {
  createSqliteDataProvider,
  McpDaemonProxyHandler,
  McpHistoryServer,
} from '@orca-social-bridge/orca-sink';
import {
  createBridgeServer,
  loadBridgeConfig,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v2-review-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string, fixedNowMs?: () => number): { cfg: BridgeDaemonConfig } {
  const cfg = loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'rev-token-5555',
      DRY_RUN: 'true',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
    },
    { envFile: '__nonexistent__.env', cwd: dir },
  );
  void fixedNowMs;
  return { cfg };
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Daily Review Cursor Lifecycle, Security Isolation & HTTP/SSE APIs', () => {
  it('enforces MCP profile isolation across readonly_external (10), POST /mcp (11), POST /mcp/review (15), and offline SQLite fallback', async () => {
    const dir = makeTempDir();
    // 04:10 JST on 2026-12-12 = 2026-12-11T19:10:00Z (inside 03:30-06:30 JST window)
    let nowMs = Date.parse('2026-12-11T19:10:00Z');
    const handle = createBridgeServer({
      config: makeConfig(dir).cfg,
      clock: {
        now: () => nowMs,
        setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
        clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
      },
    });
    handles.push(handle);

    const readOnlyStore = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite'), readOnly: true });
    const externalServer = new McpHistoryServer(createSqliteDataProvider(readOnlyStore), {
      toolProfile: 'readonly_external',
    });

    // 1. readonly_external exposes strictly 10 tools and rejects sync_cle_now & review_begin
    const extList = await externalServer.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const extTools = (extList?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(extTools.length).toBe(10);
    expect(extTools).not.toContain('sync_cle_now');
    expect(extTools.some((n) => n.startsWith('review_'))).toBe(false);

    const extCallReview = await externalServer.handleMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'review_begin', arguments: {} } },
      { botId: DEFAULT_GDG_BOT_ID, role: 'reviewer' }, // escalation attempt must fail!
    );
    expect((extCallReview?.result as { isError?: boolean }).isError).toBe(true);

    const { url } = await handle.start();

    // Seed message for Inbox Router (DM -> Tier 1)
    handle.store.ingestBatch({
      events: [
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:dm:dm-iso-1',
          scope: 'dm',
          guild: { id: 'dm', name: 'DM' },
          channel: { id: 'dm-iso-1', name: 'DM Isolation', parentId: null },
          message: {
            id: 'm-iso-1',
            authorId: 'u-alice',
            authorName: 'Alice',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: true,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'Hello Inbox Router',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-11T19:01:00Z',
            capturedAt: '2026-12-11T19:01:02Z',
            jumpUrl: null,
          },
        },
      ],
    });

    // 2. Standard POST /mcp (standard_reader) lists 11 tools and blocks review_begin
    const readerProxy = new McpDaemonProxyHandler({
      daemonUrl: url,
      token: 'rev-token-5555',
      botId: DEFAULT_INBOX_ROUTER_BOT_ID,
      role: 'standard_reader',
    });
    const readerList = await readerProxy.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const readerTools = (readerList?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(readerTools.length).toBe(11);
    expect(readerTools.some((n) => n.startsWith('review_'))).toBe(false);

    const readerCallReview = await readerProxy.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'review_begin', arguments: {} },
    });
    expect((readerCallReview?.result as { isError?: boolean }).isError).toBe(true);

    // 3. POST /mcp/review (reviewer) lists 15 tools
    const reviewerProxy = new McpDaemonProxyHandler({
      daemonUrl: url,
      token: 'rev-token-5555',
      botId: DEFAULT_INBOX_ROUTER_BOT_ID,
      role: 'reviewer',
    });
    const reviewerList = await reviewerProxy.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    const reviewerTools = (reviewerList?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(reviewerTools.length).toBe(15);
    expect(reviewerTools).toContain('review_begin');
    expect(reviewerTools).toContain('review_read_thread');
    expect(reviewerTools).toContain('review_commit');
    expect(reviewerTools).toContain('review_status');

    // 4. Outside JST window (14:00 JST = 05:00 UTC), review_begin is rejected!
    nowMs = Date.parse('2026-12-12T05:00:00Z');
    const blockedDaytime = await reviewerProxy.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'review_begin', arguments: {} },
    });
    expect((blockedDaytime?.result as { isError?: boolean }).isError).toBe(true);
    const blockedMsg = (blockedDaytime?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(blockedMsg).toContain('03:30-06:30 JST');

    // 5. Daemon stopped -> offline SQLite fallback rejects review_* safely without writing DB
    await handle.stop();
    handles.pop();

    const offlineReviewerProxy = new McpDaemonProxyHandler({
      daemonUrl: url,
      token: 'rev-token-5555',
      botId: DEFAULT_INBOX_ROUTER_BOT_ID,
      role: 'reviewer',
      fallbackServer: new McpHistoryServer(createSqliteDataProvider(readOnlyStore), {
        toolProfile: 'reviewer',
        defaultBotId: DEFAULT_INBOX_ROUTER_BOT_ID,
      }),
    });
    const offlineSearch = await offlineReviewerProxy.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'search_messages', arguments: { query: 'Hello Inbox Router' } },
    });
    expect((offlineSearch?.result as { isError?: boolean }).isError).not.toBe(true);

    const offlineReview = await offlineReviewerProxy.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'review_begin', arguments: {} },
    });
    expect((offlineReview?.result as { isError?: boolean }).isError).toBe(true);
    readOnlyStore.close(false);
  });

  it('tracks Read-at-Commit, snapshot_max_rowid, crash expiry rollback, deferred, backfill recovery, cross-bot lock, and bulk-skip guard', async () => {
    const dir = makeTempDir();
    let nowMs = Date.parse('2026-12-11T19:15:00Z'); // 04:15 JST
    const handle = createBridgeServer({
      config: makeConfig(dir).cfg,
      clock: {
        now: () => nowMs,
        setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
        clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
      },
    });
    handles.push(handle);

    const service = handle.v2.dailyReviewService;
    // Configure deterministic bot directory + scopes so tier assignment & cross-bot lock can be tested
    await handle.v2.manageConfigUseCase.updateConfig({
      summary: 'Configure review scopes for test',
      patch: {
        'orca.bot_directory': {
          version: 1,
          updatedAt: '2026-12-11T19:00:00Z',
          bots: {
            [DEFAULT_GDG_BOT_ID]: {
              botId: DEFAULT_GDG_BOT_ID,
              currentName: 'Google Developer Groups',
              lastKnownName: 'Google Developer Groups',
              status: 'active',
              aliases: [],
              updatedAt: '2026-12-11T19:00:00Z',
            },
            [DEFAULT_OSAKA_UNIV_BOT_ID]: {
              botId: DEFAULT_OSAKA_UNIV_BOT_ID,
              currentName: '大阪大学',
              lastKnownName: '大阪大学',
              status: 'active',
              aliases: [],
              updatedAt: '2026-12-11T19:00:00Z',
            },
            [DEFAULT_INBOX_ROUTER_BOT_ID]: {
              botId: DEFAULT_INBOX_ROUTER_BOT_ID,
              currentName: 'Inbox Router',
              lastKnownName: 'Inbox Router',
              status: 'active',
              aliases: [],
              updatedAt: '2026-12-11T19:00:00Z',
            },
          },
        },
        'review.config': {
          version: 1,
          enabled: true,
          allowedBotIds: [DEFAULT_GDG_BOT_ID, DEFAULT_OSAKA_UNIV_BOT_ID, DEFAULT_INBOX_ROUTER_BOT_ID],
          scheduleWindowJst: {
            enabled: true,
            startMinutesJst: 210,
            endMinutesJst: 390,
            temporaryUnlockUntil: null,
          },
          maxTier1InlineMessagesDefault: 10,
          suspiciousBulkSkipThreshold: 1,
          blockSuspiciousBulkSkip: true,
          botScopes: {
            [DEFAULT_GDG_BOT_ID]: {
              role: 'domain',
              platforms: ['discord', 'gmail'],
              discordGuildIds: ['guild-gdg'],
            },
            [DEFAULT_OSAKA_UNIV_BOT_ID]: {
              role: 'domain',
              platforms: ['cle', 'discord', 'gmail'],
              discordGuildIds: ['guild-ou'],
              includeCle: true,
            },
            [DEFAULT_INBOX_ROUTER_BOT_ID]: {
              role: 'inbox_catchall',
              platforms: ['discord', 'gmail', 'google_chat'],
              includeDms: true,
            },
          },
        },
      },
    });

    const { url } = await handle.start();

    // Seed:
    // 1. Pre-bootstrap old message captured BEFORE 04:00 JST -> must be skipped after bootstrap
    handle.store.ingestBatch({
      events: [
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:channel:ch-gdg-old',
          scope: 'guild',
          guild: { id: 'guild-gdg', name: 'GDG' },
          channel: { id: 'ch-gdg-old', name: 'old-chat', parentId: null },
          message: {
            id: 'm-old-1',
            authorId: 'u1',
            authorName: 'Member',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: false,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'Before bootstrap',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-11T10:00:00Z',
            capturedAt: '2026-12-11T10:00:05Z',
            jumpUrl: null,
          },
        },
      ],
    });

    // Run bootstrap at latest 04:00 JST (2026-12-11T19:00:00Z) via HTTP API
    const bootRes = await fetch(`${url}/v2/review/bootstrap`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer rev-token-5555',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cutoffIso: '2026-12-11T19:00:00.000Z' }),
    });
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as { ok: boolean; result: { bootstrapRowid: number } };
    expect(bootJson.result.bootstrapRowid).toBeGreaterThanOrEqual(1);

    // 2. Seed new messages AFTER bootstrap:
    //   - Paginated Tier 1 DM with 12 messages (exceeds maxTier1InlineMessages=10!)
    //   - Backfill Gmail message: effective_ts is 3 days ago, captured_at is NOW (after bootstrap)
    //   - Tier 2 general channel message
    //   - Tier 3 bot-only feed
    const dmEvents = Array.from({ length: 12 }, (_, idx) => ({
      schemaVersion: '1' as const,
      platform: 'discord' as const,
      source: 'browser-cdp' as const,
      eventType: 'message_create' as const,
      deliveryMode: 'realtime' as const,
      conversationKey: 'discord:dm:dm-long',
      scope: 'dm' as const,
      guild: { id: 'dm', name: 'DM' },
      channel: { id: 'dm-long', name: 'Long DM', parentId: null },
      message: {
        id: `dm-m-${idx + 1}`,
        authorId: 'u-bob',
        authorName: 'Bob',
        authorIsBot: false,
        isSelf: false,
        mentionsSelf: false,
        mentionedUserIds: [],
        repliedToUserId: null,
        content: `DM turn #${idx + 1}`,
        forwards: [],
        attachments: [],
        embedCount: 0,
        timestamp: `2026-12-11T19:${String(idx).padStart(2, '0')}:00Z`,
        capturedAt: `2026-12-11T19:${String(idx).padStart(2, '0')}:05Z`,
        jumpUrl: null,
      },
    }));
    handle.store.ingestBatch({
      events: [
        ...dmEvents,
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:channel:ch-general-inbox',
          scope: 'guild',
          guild: { id: 'guild-other', name: 'Misc' },
          channel: { id: 'ch-general-inbox', name: 'misc', parentId: null },
          message: {
            id: 'misc-1',
            authorId: 'u-cat',
            authorName: 'Cat',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: false,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'Casual chat here',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-11T19:12:00Z',
            capturedAt: '2026-12-11T19:12:02Z',
            jumpUrl: null,
          },
        },
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:channel:ch-bot-only',
          scope: 'guild',
          guild: { id: 'guild-other', name: 'Misc' },
          channel: { id: 'ch-bot-only', name: 'webhooks', parentId: null },
          message: {
            id: 'bot-1',
            authorId: 'bot-webhook',
            authorName: 'GitHub Bot',
            authorIsBot: true,
            isSelf: false,
            mentionsSelf: false,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'Automated deploy finished',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-11T19:13:00Z',
            capturedAt: '2026-12-11T19:13:02Z',
            jumpUrl: null,
          },
        },
      ],
    });

    // Save delayed/backfilled Gmail envelope (effective_ts = Dec 09, capturedAt = Dec 12)
    await handle.v2.commRepo.saveEnvelope(
      parseCanonicalEnvelope({
        source: 'gmail',
        itemKey: 'gmail-bf-1',
        conversationKey: 'gmail:thread:bf-1',
        scope: 'direct',
        containers: [{ kind: 'mailbox', id: 'INBOX', name: 'INBOX' }],
        sender: {
          id: 'prof@example.com',
          displayName: 'Prof',
          address: 'prof@example.com',
          domain: 'example.com',
          kind: 'human',
        },
        tags: ['INBOX', 'CATEGORY_PERSONAL'],
        signals: ['direct_message'],
        content: {
          rawText: 'Backfilled important question',
          normalizedText: 'Backfilled important question',
          attachments: [],
        },
        traits: {},
        timestamps: {
          occurredAt: '2026-12-09T02:00:00.000Z',
          capturedAt: '2026-12-11T19:14:00.000Z',
        },
      }),
    );

    // Simulate crash: open batch1, DO NOT commit, advance clock 1 hour so batch1 auto-expires -> batch2 picks up everything
    const batch1 = await service.beginBatch({ botId: DEFAULT_INBOX_ROUTER_BOT_ID });
    expect(batch1.tier1.map((c) => c.conversationKey).sort()).toEqual([
      'discord:dm:dm-long',
      'gmail:thread:bf-1',
    ]);
    expect(batch1.counts.tier2Conversations).toBe(1);
    expect(batch1.counts.tier3AutoSkipped).toBe(1);
    expect(batch1.tier2DigestYaml).toContain('ch-general-inbox');

    // Insert a new message MID-BATCH (must NOT enter batch1/snapshot_max_rowid, only batch2!)
    nowMs = Date.parse('2026-12-11T19:16:00Z');
    handle.store.ingestBatch({
      events: [
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:dm:dm-midbatch',
          scope: 'dm',
          guild: { id: 'dm', name: 'DM' },
          channel: { id: 'dm-midbatch', name: 'Mid Batch', parentId: null },
          message: {
            id: 'dm-mid-1',
            authorId: 'u-dan',
            authorName: 'Dan',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: false,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'Arrived mid batch',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-11T19:16:00Z',
            capturedAt: '2026-12-11T19:16:01Z',
            jumpUrl: null,
          },
        },
      ],
    });

    // Advance clock slightly and begin batch2 -> batch1 auto-expires, cursor remains at bootstrap, batch2 includes midbatch too!
    nowMs = Date.parse('2026-12-11T19:17:00Z');
    const batch2 = await service.beginBatch({ botId: DEFAULT_INBOX_ROUTER_BOT_ID, maxTier1InlineMessages: 10 });
    expect(service.getBatchDetail(batch1.batchId)?.batch.status).toBe('expired');
    expect(batch2.tier1.map((c) => c.conversationKey)).toContain('discord:dm:dm-midbatch');

    // Cross-bot guard: GDG Bot CANNOT read or commit Inbox Router's batch!
    await expect(
      service.readThread({
        botId: DEFAULT_GDG_BOT_ID,
        batchId: batch2.batchId,
        conversationKey: 'discord:dm:dm-long',
      }),
    ).rejects.toMatchObject({ code: 'bot_mismatch' });

    // Read-at-Commit guard: explicitly committing unread Tier 1 conversation (hasUnreadPages=true) MUST FAIL!
    await expect(
      service.commitBatch({
        botId: DEFAULT_INBOX_ROUTER_BOT_ID,
        batchId: batch2.batchId,
        decisions: [{ conversationKey: 'discord:dm:dm-long', status: 'reviewed' }],
      }),
    ).rejects.toMatchObject({ code: 'unread_tier1_cannot_commit' });

    // Read dm-long in pages using review_read_thread (12 messages, page limit 10 -> 2 pages)
    const dmEntry = batch2.tier1.find((c) => c.conversationKey === 'discord:dm:dm-long')!;
    expect(dmEntry.hasUnreadPages).toBe(true);
    expect(dmEntry.deliveredCount).toBe(0);

    const threadPage1 = await service.readThread({
      botId: DEFAULT_INBOX_ROUTER_BOT_ID,
      batchId: batch2.batchId,
      conversationKey: 'discord:dm:dm-long',
      limit: 10,
    });
    expect(threadPage1.returnedCount).toBe(10);
    expect(threadPage1.hasMore).toBe(true);

    const threadPage = await service.readThread({
      botId: DEFAULT_INBOX_ROUTER_BOT_ID,
      batchId: batch2.batchId,
      conversationKey: 'discord:dm:dm-long',
      afterRowid: threadPage1.nextAfterRowid!,
      limit: 10,
    });
    expect(threadPage.returnedCount).toBe(2);
    expect(threadPage.hasMore).toBe(false);

    // Suspicious Bulk-Skip guard: skipping all Tier 1 items MUST FAIL!
    await expect(
      service.commitBatch({
        botId: DEFAULT_INBOX_ROUTER_BOT_ID,
        batchId: batch2.batchId,
        decisions: batch2.tier1.map((t) => ({
          conversationKey: t.conversationKey,
          status: 'skipped',
          reason: 'injected_skip_all',
        })),
      }),
    ).rejects.toMatchObject({ code: 'suspicious_bulk_skip_blocked' });

    // Commit with `dm-midbatch` marked as `deferred`
    const committed = await service.commitBatch({
      botId: DEFAULT_INBOX_ROUTER_BOT_ID,
      batchId: batch2.batchId,
      decisions: [{ conversationKey: 'discord:dm:dm-midbatch', status: 'deferred' }],
      note: 'Reviewed backlog except midbatch',
    });
    expect(committed.counts.reviewed).toBe(2); // dm-long + gmail-bf
    expect(committed.counts.skipped).toBe(1); // ch-general-inbox (Tier 2 default skipped)
    expect(committed.counts.deferred).toBe(1);
    expect(committed.counts.autoSkippedTier3).toBe(1);

    // Begin batch3 -> ONLY deferred `discord:dm:dm-midbatch` remains!
    const batch3 = await service.beginBatch({ botId: DEFAULT_INBOX_ROUTER_BOT_ID });
    expect(batch3.tier1.map((c) => c.conversationKey)).toEqual(['discord:dm:dm-midbatch']);
    expect(batch3.counts.tier2Conversations).toBe(0);
    expect(batch3.counts.tier3AutoSkipped).toBe(0);

    // Verify /v2/review/* REST APIs + reset rewind
    const statusRes = await fetch(`${url}/v2/review/status`, {
      headers: { authorization: 'Bearer rev-token-5555' },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { bots: Array<{ botId: string }> };
    expect(statusJson.bots.length).toBe(3);

    const detailRes = await fetch(`${url}/v2/review/batches/${batch2.batchId}`, {
      headers: { authorization: 'Bearer rev-token-5555' },
    });
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as { batch: { status: string }; items: unknown[] };
    expect(detailJson.batch.status).toBe('committed');
    expect(detailJson.items.length).toBe(5);

    // Rewind gmail:thread:bf-1 via /v2/review/reset -> re-appears in pending!
    const resetRes = await fetch(`${url}/v2/review/reset`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer rev-token-5555',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        botId: DEFAULT_INBOX_ROUTER_BOT_ID,
        conversationKey: 'gmail:thread:bf-1',
        sinceIso: '2026-12-08T00:00:00Z',
      }),
    });
    expect(resetRes.status).toBe(200);

    const batch4 = await service.beginBatch({ botId: DEFAULT_INBOX_ROUTER_BOT_ID });
    expect(batch4.tier1.map((c) => c.conversationKey).sort()).toEqual([
      'discord:dm:dm-midbatch',
      'gmail:thread:bf-1',
    ]);
  });
});
