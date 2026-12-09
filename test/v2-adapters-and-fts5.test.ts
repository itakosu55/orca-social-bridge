import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CounterIdGenerator,
  InMemoryDomainEventBus,
  IngestEnvelopeUseCase,
  ManageConfigUseCase,
  PollingScheduler,
  RunScheduledPollUseCase,
  type ClockPort,
  type SourceSyncRequestedEvent,
} from '@orca-social-bridge/application';
import { SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  migrateV2ControlPlaneSchema,
  SqliteConfigRepository,
  SqliteOutboxRepository,
  SqlitePollerCursorRepository,
  SqliteStoragePolicyRepository,
  SqliteTelemetryRepository,
  UnifiedSqliteCommunicationRepository,
} from '@orca-social-bridge/infra-sqlite';
import {
  CleV2Adapter,
  createBridgeServer,
  DiscordV2Adapter,
  ExtensionHeartbeatTracker,
  GmailV2Adapter,
  GoogleChatV2Adapter,
  loadBridgeConfig,
  MAX_EMAIL_FTS_CHARS,
  normalizeEmailBodyForIndex,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
  type GoogleChatTokenProvider,
} from '@orca-social-bridge/bridge-daemon';

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v2-adapt-'));
  tempDirs.push(dir);
  return dir;
}

class MutableClock implements ClockPort {
  constructor(public currentMs: number) {}
  nowMs(): number {
    return this.currentMs;
  }
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Email normalization, 16KB FTS5 cap & Unified multi-source FTS5 indexing', () => {
  it('strips HTML/scripts/styles, strips trailing quoted reply chains, and caps at 16,384 chars', () => {
    const htmlEmail = [
      '<html><head><style>.hidden{display:none}</style></head><body>',
      '<script>alert("xss")</script>',
      '<p>Please review the quarterly budget report at &lt;https://portal.example.com/q4&gt;.</p>',
      '<div>Best regards,<br/>Alice</div>',
      '<p>On Mon, Dec 9, 2026 at 10:00 AM Bob &lt;bob@example.com&gt; wrote:</p>',
      '<blockquote>&gt; Previous thread message that should be stripped</blockquote>',
      '</body></html>',
    ].join('');

    const cleaned = normalizeEmailBodyForIndex(htmlEmail);
    expect(cleaned).toContain('Please review the quarterly budget report');
    expect(cleaned).toContain('Best regards,');
    expect(cleaned).not.toContain('alert("xss")');
    expect(cleaned).not.toContain('.hidden');
    expect(cleaned).not.toContain('Previous thread message');
    expect(cleaned).not.toContain('On Mon, Dec 9, 2026');

    const plainWithQuotes = [
      'Meeting moved to Room 204.',
      'See link: <https://calendar.example.com/ev/1>',
      '',
      '> Earlier quoted text line 1',
      '> Earlier quoted text line 2',
    ].join('\n');
    const cleanedPlain = normalizeEmailBodyForIndex(plainWithQuotes);
    expect(cleanedPlain).toBe('Meeting moved to Room 204.\nSee link: <https://calendar.example.com/ev/1>');

    const huge = 'X'.repeat(25_000);
    const capped = normalizeEmailBodyForIndex(huge);
    expect(capped.length).toBe(MAX_EMAIL_FTS_CHARS);
  });

  it('indexes Discord, Google Chat, Gmail, and CLE into unified FTS5 while respecting metadata_only policy', () => {
    const dir = makeTempDir();
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    const db = store.getDatabase();
    migrateV2ControlPlaneSchema(db);

    const policyRepo = new SqliteStoragePolicyRepository(db);
    const commRepo = new UnifiedSqliteCommunicationRepository({ db, historyStore: store, policyRepo });

    // Save envelopes across all 4 sources with a common search keyword
    commRepo.saveEnvelope({
      source: 'discord',
      itemKey: 'dc-1',
      conversationKey: 'discord:channel:ch-1',
      scope: 'room',
      containers: [
        { kind: 'workspace', id: 'g-1', name: 'Engineering' },
        { kind: 'channel', id: 'ch-1', name: 'general' },
      ],
      sender: { id: 'u-1', displayName: 'Alice', kind: 'human' },
      tags: [],
      signals: ['direct_mention'],
      content: { rawText: 'AlphaProject sync on Discord', normalizedText: 'AlphaProject sync on Discord', attachments: [] },
      traits: { isBot: false },
      timestamps: { occurredAt: '2026-12-09T01:00:00.000Z', capturedAt: '2026-12-09T01:00:01.000Z' },
    });

    commRepo.saveEnvelope({
      source: 'google_chat',
      itemKey: 'spaces/s1/messages/m1',
      conversationKey: 'google_chat:spaces_s1:t1',
      scope: 'room',
      containers: [{ kind: 'space', id: 's1', name: 'Ops Room' }],
      sender: { id: 'users/2', displayName: 'Bob', domain: 'example.com', kind: 'human' },
      tags: ['space'],
      signals: ['direct_mention'],
      content: { rawText: 'AlphaProject update in Google Chat', normalizedText: 'AlphaProject update in Google Chat', attachments: [] },
      traits: { spaceType: 'SPACE', mentionAll: false },
      timestamps: { occurredAt: '2026-12-09T02:00:00.000Z', capturedAt: '2026-12-09T02:00:01.000Z' },
    });

    commRepo.saveEnvelope({
      source: 'gmail',
      itemKey: 'gm-msg-1',
      conversationKey: 'gmail:thread:t-100',
      scope: 'direct',
      containers: [{ kind: 'mailbox', id: 'user@example.com' }],
      sender: { id: 'carol@example.com', displayName: 'Carol', address: 'carol@example.com', domain: 'example.com', kind: 'human' },
      tags: ['INBOX'],
      signals: ['direct_message'],
      content: { rawText: 'AlphaProject contract draft attached', normalizedText: 'AlphaProject contract draft attached', attachments: [] },
      traits: { category: 'primary', isArchived: false, threadId: 't-100' },
      timestamps: { occurredAt: '2026-12-09T03:00:00.000Z', capturedAt: '2026-12-09T03:00:01.000Z' },
    });

    commRepo.saveEnvelope({
      source: 'cle',
      itemKey: 'cle-ann-1',
      conversationKey: 'cle:course:CS101',
      scope: 'assignment',
      containers: [
        { kind: 'term', id: '2026-fall', name: '2026 Fall' },
        { kind: 'course', id: 'CS101', name: 'Software Engineering' },
      ],
      sender: { id: 'cle-system', displayName: 'Instructor', kind: 'system' },
      tags: ['assignment'],
      signals: ['deadline_updated'],
      content: { rawText: 'AlphaProject milestone deadline updated', normalizedText: 'AlphaProject milestone deadline updated', attachments: [] },
      traits: { contentKind: 'assignment', submissionStatus: 'unsubmitted' },
      timestamps: { occurredAt: '2026-12-09T04:00:00.000Z', capturedAt: '2026-12-09T04:00:01.000Z' },
    });

    // Cross-platform FTS5 search finds all 4 sources
    const allHits = store.searchMessages({ query: 'AlphaProject', limit: 20 });
    expect(allHits.results.map((r) => r.platform).sort()).toEqual(['cle', 'discord', 'google_chat', 'gmail'].sort());

    // list_active_conversations & get_recent_messages work across platforms
    const active = store.listActiveConversations({ after: '2026-12-09T00:00:00.000Z' });
    expect(active.conversations.length).toBe(4);
    const recentGchat = store.getRecentMessages('google_chat:spaces_s1:t1', 10);
    expect(recentGchat).toHaveLength(1);
    expect(recentGchat[0]?.message.content).toContain('AlphaProject update in Google Chat');

    // Enforce metadata_only policy on gmail: body text is omitted from both v2_envelopes and FTS5
    policyRepo.upsertPolicy('gmail', { mode: 'metadata_only' });
    commRepo.saveEnvelope({
      source: 'gmail',
      itemKey: 'gm-secret-body',
      conversationKey: 'gmail:thread:t-200',
      scope: 'direct',
      containers: [{ kind: 'mailbox', id: 'user@example.com' }],
      sender: { id: 'dave@example.com', displayName: 'Dave', kind: 'human' },
      tags: ['INBOX'],
      signals: ['direct_message'],
      content: { rawText: 'ConfidentialSecretPhrase999', normalizedText: 'ConfidentialSecretPhrase999', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-09T05:00:00.000Z', capturedAt: '2026-12-09T05:00:01.000Z' },
    });

    const storedMetaOnly = commRepo.getEnvelopeByItemKey('gmail', 'gm-secret-body');
    expect(storedMetaOnly?.content.rawText).toBe('');
    expect(storedMetaOnly?.content.normalizedText).toBe('');

    const secretHits = store.searchMessages({ query: 'ConfidentialSecretPhrase999' });
    expect(secretHits.results).toHaveLength(0);

    store.close();
  });
});

describe('Domain Event Bus, PollingScheduler & 4 v2 SourceAdapters', () => {
  it('routes Gmail LMS notification -> SourceSyncRequested -> CLE sync without direct coupling, and runs PollingScheduler', async () => {
    const dir = makeTempDir();
    const clock = new MutableClock(Date.parse('2026-12-09T06:00:00.000Z'));
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    const db = store.getDatabase();
    migrateV2ControlPlaneSchema(db);

    const eventBus = new InMemoryDomainEventBus();
    const syncEvents: SourceSyncRequestedEvent[] = [];
    eventBus.subscribeType('source.sync_requested', (ev) => {
      syncEvents.push(ev);
    });

    let cleSyncTriggeredCount = 0;
    const cleAdapter = new CleV2Adapter({
      store,
      eventBus,
      nowMs: () => clock.nowMs(),
      getStatusOverride: () => ({
        enabled: true,
        authState: 'ok',
        lastReauthAt: '2026-12-01T00:00:00.000Z',
      }),
      onSyncTrigger: async () => {
        cleSyncTriggeredCount += 1;
        return {
          ok: true,
          executed: true,
          rateLimited: false,
          retryAfterSec: 0,
          authBlocked: false,
          authState: 'ok',
          coursesSynced: 1,
          assignmentsUpserted: 0,
          messagesUpserted: 0,
          attachmentsDownloaded: 0,
          attachmentsSkipped: 0,
          changesDetected: 0,
          webhooksQueued: 0,
        };
      },
    });
    cleAdapter.startEventSubscriptions();

    // Check CLE MFA remaining days estimate (~21.75 days left in 30-day window)
    const cleHealth = cleAdapter.getHealth();
    expect(cleHealth.status).toBe('healthy');
    expect(cleHealth.detail?.authState).toBe('ok');
    expect(typeof cleHealth.detail?.mfaRemainingDaysEstimate).toBe('number');
    expect(Number(cleHealth.detail?.mfaRemainingDaysEstimate)).toBeGreaterThan(20);
    expect(Number(cleHealth.detail?.mfaRemainingDaysEstimate)).toBeLessThan(23);

    // Mock Gmail OAuth + REST API returning an LMS notification email with Orca/Urgent label
    const mockOAuth: GoogleChatTokenProvider = {
      async getAccessToken() {
        return { accessToken: 'mock-access-token', ownerEmail: 'user@example.com', ownerUserId: null };
      },
    };
    const bodyBase64 = Buffer.from('<p>New assignment posted for CS101!</p><script>bad()</script>', 'utf8').toString('base64url');

    const gmailAdapter = new GmailV2Adapter({
      oauthClient: mockOAuth,
      eventBus,
      ownerEmail: 'user@example.com',
      cleNotificationSenders: ['lms-notify@example.edu'],
      immediateLabels: ['Orca/Urgent'],
      nowMs: () => clock.nowMs(),
      fetch: async (input) => {
        const u = String(input);
        if (u.endsWith('/users/me/profile')) {
          return new Response(JSON.stringify({ emailAddress: 'user@example.com', historyId: '500' }), { status: 200 });
        }
        if (u.endsWith('/users/me/labels')) {
          return new Response(JSON.stringify({ labels: [{ id: 'LBL_URGENT', name: 'Orca/Urgent' }, { id: 'INBOX', name: 'INBOX' }] }), { status: 200 });
        }
        if (u.includes('/users/me/history')) {
          return new Response(JSON.stringify({
            historyId: '501',
            history: [{ id: '501', messagesAdded: [{ message: { id: 'gm-10', threadId: 'th-10' } }] }],
          }), { status: 200 });
        }
        if (u.includes('/users/me/messages/gm-10')) {
          return new Response(JSON.stringify({
            id: 'gm-10',
            threadId: 'th-10',
            labelIds: ['INBOX', 'LBL_URGENT'],
            internalDate: String(clock.nowMs()),
            payload: {
              mimeType: 'text/html',
              headers: [
                { name: 'From', value: 'LMS Notifier <lms-notify@example.edu>' },
                { name: 'To', value: 'user@example.com' },
                { name: 'Subject', value: '[CS101] Assignment Update' },
              ],
              body: { data: bodyBase64 },
            },
          }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const commRepo = new UnifiedSqliteCommunicationRepository({ db, historyStore: store });
    const outboxRepo = new SqliteOutboxRepository(db);
    const configRepo = new SqliteConfigRepository(db);
    const cursorRepo = new SqlitePollerCursorRepository(db);
    const telemetryRepo = new SqliteTelemetryRepository(db);
    const idGen = new CounterIdGenerator('p');

    // Seed initial gmail cursor so poll fetches history delta
    cursorRepo.saveCursor({
      source: 'gmail',
      cursor: { historyId: '499' },
      lastPolledAt: null,
      lastSuccessAt: null,
      lastError: null,
      consecutiveFailures: 0,
      updatedAt: new Date(clock.nowMs()).toISOString(),
    });

    const ingestUseCase = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: idGen,
      clock,
      eventBus,
    });
    const manageConfig = new ManageConfigUseCase({ configRepo, clock, eventBus });
    const pollUseCase = new RunScheduledPollUseCase({
      cursorRepo,
      ingestUseCase,
      telemetryRepo,
      idGenerator: idGen,
      clock,
      eventBus,
    });

    const scheduler = new PollingScheduler({
      pollUseCase,
      cursorRepo,
      configRepo,
      eventBus,
      clock,
    });
    scheduler.registerAdapter(gmailAdapter, { enabled: true, intervalMs: 120_000 });
    scheduler.registerAdapter(cleAdapter, { enabled: true, intervalMs: 86_400_000 });
    await scheduler.start();

    const pollRes = await scheduler.triggerPollNow('gmail', { force: true });
    expect(pollRes).toMatchObject({ status: 'succeeded', source: 'gmail', ingestedCount: 1 });

    // Gmail emitted SourceSyncRequested -> CleV2Adapter triggered rate-limited sync
    expect(syncEvents).toHaveLength(1);
    expect(syncEvents[0]?.targetSource).toBe('cle');
    expect(syncEvents[0]?.reason).toBe('email_notification');
    expect(cleSyncTriggeredCount).toBe(1);

    // Gmail envelope mapped Orca/Urgent -> signals: ['urgent', ...] and stripped <script>
    const storedGmail = commRepo.getEnvelopeByItemKey('gmail', 'gm-10');
    expect(storedGmail?.signals).toContain('urgent');
    expect(storedGmail?.content.normalizedText).not.toContain('<script>');
    expect(storedGmail?.content.normalizedText).toContain('New assignment posted');

    // Hot-reload interval via ManageConfigUseCase
    await manageConfig.updateConfig({
      patch: { 'pollers.gmail.intervalMs': 60_000, 'pollers.gmail.enabled': false },
      summary: 'Hot reload gmail poller',
    });
    const [gmailState] = await scheduler.getStatus('gmail');
    expect(gmailState?.intervalMs).toBe(60_000);
    expect(gmailState?.enabled).toBe(false);

    await scheduler.stop();
    cleAdapter.stopEventSubscriptions();
    store.close();
  });

  it('tracks 4-stage Chrome extension heartbeat status and GoogleChatV2Adapter polling', async () => {
    const clock = new MutableClock(Date.parse('2026-12-09T07:00:00.000Z'));
    const dir = makeTempDir();
    const cfg: BridgeDaemonConfig = loadBridgeConfig(
      {
        PORT: '0',
        BRIDGE_TOKEN: 'heartbeat-token-123',
        DRY_RUN: 'true',
        DB_FILE: join(dir, 'bridge.sqlite'),
        SECRETS_FILE: join(dir, 'secrets.json'),
        EXTENSION_HEARTBEAT_STALENESS_MS: '45000',
      },
      { envFile: '__nonexistent__.env', cwd: dir },
    );

    const handle = createBridgeServer({
      config: cfg,
      clock: {
        now: () => clock.nowMs(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
    });
    handles.push(handle);
    const { url } = await handle.start();

    // Stage 1: disconnected (before any heartbeat)
    let stRes = await fetch(`${url}/v2/extension/status`, {
      headers: { authorization: 'Bearer heartbeat-token-123' },
    });
    expect((await stRes.json()).status.stage).toBe('disconnected');

    // Stage 2: no_target_tab
    let hbRes = await fetch(`${url}/v1/extension/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer heartbeat-token-123' },
      body: JSON.stringify({ extensionVersion: '0.3.0', autoAttachEnabled: true, tabs: [], decodeErrors: 0, queueDepth: 0 }),
    });
    expect(hbRes.status).toBe(200);
    expect((await hbRes.json()).status.stage).toBe('no_target_tab');

    // Stage 3: cdp_detached
    hbRes = await fetch(`${url}/v2/extension/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer heartbeat-token-123' },
      body: JSON.stringify({
        extensionVersion: '0.3.0',
        autoAttachEnabled: true,
        tabs: [{ tabId: 101, url: 'https://discord.com/channels/@me', cdpAttached: false, gatewayReady: false, guildCount: 0 }],
        decodeErrors: 0,
        queueDepth: 1,
      }),
    });
    expect((await hbRes.json()).status.stage).toBe('cdp_detached');

    // Stage 4: gateway_ready
    hbRes = await fetch(`${url}/v1/extension/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer heartbeat-token-123' },
      body: JSON.stringify({
        extensionVersion: '0.3.0',
        autoAttachEnabled: true,
        tabs: [{ tabId: 101, url: 'https://discord.com/channels/@me', cdpAttached: true, gatewayReady: true, guildCount: 3 }],
        decodeErrors: 0,
        queueDepth: 0,
      }),
    });
    expect((await hbRes.json()).status.stage).toBe('gateway_ready');

    // Advance clock past 45s staleness threshold -> disconnected
    clock.currentMs += 46_000;
    stRes = await fetch(`${url}/v2/extension/status`, {
      headers: { authorization: 'Bearer heartbeat-token-123' },
    });
    expect((await stRes.json()).status.stage).toBe('disconnected');

    // GoogleChatV2Adapter polls spaces & messages into CanonicalEnvelope
    const gcAdapter = new GoogleChatV2Adapter({
      oauthClient: {
        async getAccessToken() {
          return { accessToken: 'gc-tok', ownerEmail: 'owner@example.com', ownerUserId: null };
        },
      },
      ownerEmail: 'owner@example.com',
      nowMs: () => clock.nowMs(),
      fetch: async (input) => {
        const u = String(input);
        if (u.includes('/spaces?')) {
          return new Response(JSON.stringify({
            spaces: [{ name: 'spaces/AAA111', displayName: 'Team Alpha', spaceType: 'SPACE' }],
          }), { status: 200 });
        }
        if (u.includes('/spaces/AAA111/messages')) {
          return new Response(JSON.stringify({
            messages: [{
              name: 'spaces/AAA111/messages/m1',
              createTime: new Date(clock.nowMs() - 1000).toISOString(),
              text: '@all Check schedule',
              sender: { name: 'users/99', displayName: 'Dana', email: 'dana@example.com', type: 'HUMAN' },
              thread: { name: 'spaces/AAA111/threads/t1' },
              annotations: [{ type: 'USER_MENTION', userMention: { type: 'MENTION_ALL' } }],
            }],
          }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const gcPoll = await gcAdapter.poll({});
    expect(gcPoll.envelopes).toHaveLength(1);
    expect(gcPoll.envelopes[0]?.signals).toContain('group_mention');
    expect(gcPoll.envelopes[0]?.traits.mentionAll).toBe(true);

    // DiscordV2Adapter manifest & ExtensionHeartbeatTracker standalone check
    const tracker = new ExtensionHeartbeatTracker();
    const dcAdapter = new DiscordV2Adapter({ heartbeatTracker: tracker });
    expect(dcAdapter.manifest.containerKinds).toEqual(['workspace', 'channel', 'thread']);
  });
});
