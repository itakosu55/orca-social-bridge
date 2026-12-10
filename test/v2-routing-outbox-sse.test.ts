import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CanonicalEnvelope } from '@orca-social-bridge/domain';
import type { PollableSourceAdapterPort } from '@orca-social-bridge/application';
import { verifyStandardWebhookSignature } from '@orca-social-bridge/orca-sink';
import { createBridgeServer, loadBridgeConfig, type BridgeDaemonConfig, type BridgeServerHandle } from '@orca-social-bridge/bridge-daemon';

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];
const extraServers: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v2-route-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'route-token-12345',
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

describe('Smart Router, Multi-Bot Webhook Sink, Outbox DLQ Replay & SSE /v2/stream', () => {
  it('routes envelopes via /v2/routing/rules + dry-run, delivers signed ThinTriggerDigest, replays DLQ, and streams SSE', async () => {
    const dir = makeTempDir();
    const signingSecret = 'whsec_bXVsdGlib3R0ZXN0c2VjcmV0MTIzNDU2Nzg=';

    // Spin up a local mock webhook receiver (initially returns 503, then 200)
    let failNextWebhook = false;
    const receivedWebhooks: Array<{ headers: IncomingMessage['headers']; rawBody: string }> = [];
    const mockReceiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedWebhooks.push({ headers: req.headers, rawBody });
        if (failNextWebhook) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => mockReceiver.listen(0, '127.0.0.1', resolve));
    const receiverPort = (mockReceiver.address() as { port: number }).port;
    const receiverUrl = `http://127.0.0.1:${receiverPort}/hook/community-bot`;
    extraServers.push({
      close: () => new Promise<void>((resolve) => mockReceiver.close(() => resolve())),
    });

    const handle = createBridgeServer({ config: makeConfig(dir), outboxFlushIntervalMs: 60_000 });
    handles.push(handle);
    const { url } = await handle.start();
    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer route-token-12345',
    };

    // 1. Connect SSE /v2/stream
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${url}/v2/stream`, {
      headers: { authorization: 'Bearer route-token-12345' },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const pumpSse = async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted on test cleanup
      }
    };
    const ssePumpPromise = pumpSse();

    // 2. Check GET /v2/manifests
    const manifestsRes = await fetch(`${url}/v2/manifests`, { headers: authHeaders });
    expect(manifestsRes.status).toBe(200);
    const manifestsJson = (await manifestsRes.json()) as { manifests: Array<{ source: string }> };
    expect(manifestsJson.manifests.map((m) => m.source).sort()).toEqual(
      ['cle', 'discord', 'gmail', 'google_chat'].sort(),
    );

    // 3. Configure per-bot webhook & send signed test ping
    const putWh = await fetch(`${url}/v2/webhooks/community-bot`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ url: receiverUrl, signingSecret }),
    });
    expect(putWh.status).toBe(200);

    const testPing = await fetch(`${url}/v2/webhooks/community-bot/test`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(testPing.status).toBe(200);
    expect(receivedWebhooks).toHaveLength(1);
    const pingVerify = verifyStandardWebhookSignature({
      secret: signingSecret,
      headers: receivedWebhooks[0]!.headers,
      rawBody: receivedWebhooks[0]!.rawBody,
    });
    expect(pingVerify.ok).toBe(true);

    // 4. Configure routing rules via PUT /v2/routing/rules
    const putRules = await fetch(`${url}/v2/routing/rules`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        routingTable: {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'unmatched' },
          rules: [
            {
              id: 'route-community',
              name: 'Route Community Mentions',
              priority: 100,
              enabled: true,
              when: {
                op: 'all',
                rules: [
                  { op: 'eq', field: 'source', value: 'discord' },
                  { op: 'in', field: 'signals', value: ['direct_mention'] },
                ],
              },
              action: {
                type: 'deliver',
                targetBotId: 'community-bot',
                webhookRef: 'community-bot',
                debouncePolicy: { slidingWindowMs: 300_000, maxWaitMs: 900_000 },
                deliverHandled: true,
              },
            },
          ],
        },
      }),
    });
    expect(putRules.status).toBe(200);

    // 5. Dry-run simulator via POST /v2/routing/dry-run
    const dryRunRes = await fetch(`${url}/v2/routing/dry-run`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        envelope: {
          source: 'discord',
          itemKey: 'dry-msg-1',
          conversationKey: 'discord:channel:ch-99',
          scope: 'room',
          containers: [
            { kind: 'workspace', id: 'ws-1', name: 'Community Guild' },
            { kind: 'channel', id: 'ch-99', name: 'help-desk' },
          ],
          sender: { id: 'u-10', displayName: 'Alice', kind: 'human' },
          tags: [],
          signals: ['direct_mention'],
          content: { rawText: 'How do I deploy?', normalizedText: 'How do I deploy?', attachments: [] },
          traits: { isBot: false },
          timestamps: { occurredAt: '2026-12-09T08:00:00.000Z', capturedAt: '2026-12-09T08:00:01.000Z' },
        },
      }),
    });
    expect(dryRunRes.status).toBe(200);
    const dryJson = (await dryRunRes.json()) as {
      matchedRule: { id: string } | null;
      targetBotId: string | null;
      previewPayload: { schemaVersion: number; targetBotId: string; digest: string } | null;
      evaluationTrace: unknown[];
    };
    expect(dryJson.matchedRule?.id).toBe('route-community');
    expect(dryJson.targetBotId).toBe('community-bot');
    expect(dryJson.previewPayload?.schemaVersion).toBe(2);
    expect(dryJson.previewPayload?.digest).toContain('How do I deploy?');
    expect(dryJson.evaluationTrace.length).toBe(1);

    // 6. Enqueue a real envelope -> flush fails with 503 -> retry -> dead_letter -> 1-click replay succeeds!
    const ingestRes = await handle.v2.ingestUseCase.execute({
      source: 'discord',
      itemKey: 'live-msg-1',
      conversationKey: 'discord:channel:ch-100',
      scope: 'room',
      containers: [{ kind: 'channel', id: 'ch-100', name: 'support' }],
      sender: { id: 'u-20', displayName: 'Bob', kind: 'human' },
      tags: [],
      signals: ['direct_mention'],
      content: { rawText: 'Need help with setup', normalizedText: 'Need help with setup', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-09T08:05:00.000Z', capturedAt: '2026-12-09T08:05:01.000Z' },
    });
    expect(ingestRes.status).toBe('enqueued');
    if (ingestRes.status !== 'enqueued') throw new Error('expected enqueued');
    const batchId = ingestRes.batchId;

    // Make webhook fail until dead_letter (maxAttempts=2)
    failNextWebhook = true;
    const flush1 = await fetch(`${url}/v2/outbox/${batchId}/flush`, { method: 'POST', headers: authHeaders });
    expect(flush1.status).toBe(200);
    expect((await flush1.json()).result.retryScheduledCount).toBe(1);

    const flush2 = await fetch(`${url}/v2/outbox/${batchId}/flush`, { method: 'POST', headers: authHeaders });
    expect(flush2.status).toBe(200);
    expect((await flush2.json()).result.deadLetteredCount).toBe(1);

    // Verify DLQ state via GET /v2/outbox
    const dlqList = await fetch(`${url}/v2/outbox?status=dead_letter`, { headers: authHeaders });
    const dlqJson = (await dlqList.json()) as { batches: Array<{ batchId: string }>; counts: Record<string, number> };
    expect(dlqJson.counts.dead_letter).toBe(1);
    expect(dlqJson.batches[0]?.batchId).toBe(batchId);

    // Fix upstream receiver and trigger 1-click DLQ replay
    failNextWebhook = false;
    const replayRes = await fetch(`${url}/v2/outbox/${batchId}/replay`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ flushImmediately: true }),
    });
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).status).toBe('delivered');

    // Verify delivered ThinTriggerDigest signature and payload
    const deliveredHook = receivedWebhooks.at(-1)!;
    expect(
      verifyStandardWebhookSignature({
        secret: signingSecret,
        headers: deliveredHook.headers,
        rawBody: deliveredHook.rawBody,
      }).ok,
    ).toBe(true);
    const parsedDelivered = JSON.parse(deliveredHook.rawBody) as {
      schemaVersion: number;
      targetBotId: string;
      digest: string;
    };
    expect(parsedDelivered.schemaVersion).toBe(2);
    expect(parsedDelivered.targetBotId).toBe('community-bot');
    expect(parsedDelivered.digest).toContain('Need help with setup');

    // 7. Test cancel on another batch
    const ingest2 = await handle.v2.ingestUseCase.execute({
      source: 'discord',
      itemKey: 'live-msg-2',
      conversationKey: 'discord:channel:ch-200',
      scope: 'room',
      containers: [{ kind: 'channel', id: 'ch-200', name: 'general' }],
      sender: { id: 'u-21', displayName: 'Eve', kind: 'human' },
      tags: [],
      signals: ['direct_mention'],
      content: { rawText: 'Cancel me', normalizedText: 'Cancel me', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-09T08:10:00.000Z', capturedAt: '2026-12-09T08:10:01.000Z' },
    });
    if (ingest2.status !== 'enqueued') throw new Error('expected enqueued');
    const cancelRes = await fetch(`${url}/v2/outbox/${ingest2.batchId}/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).batch.status).toBe('canceled');

    // 8. Check metrics, audit events, and config export/import/rollback
    const metricsRes = await fetch(`${url}/v2/metrics?hours=24`, { headers: authHeaders });
    expect(metricsRes.status).toBe(200);
    const metricsJson = (await metricsRes.json()) as { metrics: Array<{ metric: string }> };
    expect(metricsJson.metrics.some((m) => m.metric === 'delivered')).toBe(true);

    const auditRes = await fetch(`${url}/v2/audit-events?source=discord&targetBotId=community-bot&eventType=delivered`, {
      headers: authHeaders,
    });
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as { count: number };
    expect(auditJson.count).toBeGreaterThanOrEqual(1);

    const exportRes = await fetch(`${url}/v2/config/export`, { headers: authHeaders });
    const exportedJson = await exportRes.json();
    const importRes = await fetch(`${url}/v2/config/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(exportedJson),
    });
    expect(importRes.status).toBe(200);

    // 9. Verify SSE stream received typed events
    await new Promise((r) => setTimeout(r, 30));
    sseAbort.abort();
    await ssePumpPromise;
    expect(sseBuffer).toContain('event: config');
    expect(sseBuffer).toContain('event: outbox');
  });

  it('auto-migrates .env on persistent boot, avoids duplicate v1 webhooks, and accepts bot names with spaces in /v2/webhooks', async () => {
    const dir = makeTempDir();
    const signingSecret = 'whsec_bXVsdGlib3R0ZXN0c2VjcmV0MTIzNDU2Nzg=';
    const received: Array<{ rawBody: string; path: string }> = [];

    const receiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        received.push({ rawBody: Buffer.concat(chunks).toString('utf8'), path: req.url ?? '/' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const port = (receiver.address() as { port: number }).port;
    extraServers.push({ close: () => new Promise<void>((r) => receiver.close(() => r())) });

    writeFileSync(
      join(dir, '.env'),
      [
        'PORT=0',
        'BRIDGE_TOKEN=auto-mig-token-123',
        'DRY_RUN=0',
        'UNREPLIED_DELAY_MS=0',
        'UNREPLIED_MAX_WAIT_MS=0',
        'STARTUP_GRACE_MS=0',
        `ORCA_WEBHOOK_URL=http://127.0.0.1:${port}/v2hook`,
        `ORCA_WEBHOOK_SECRET=${signingSecret}`,
      ].join('\n'),
      'utf8',
    );

    const cfg = loadBridgeConfig({}, { cwd: dir });
    const handle = createBridgeServer({
      config: cfg,
      outboxFlushIntervalMs: 500,
      topologyInspectorOptions: {
        execRunner: async () => ({ exitCode: 127, stdout: '', stderr: '' }),
      },
    });
    handles.push(handle);
    const { url } = await handle.start();

    // Bot names with spaces are accepted in /v2/webhooks/:botId
    const putNamed = await fetch(`${url}/v2/webhooks/${encodeURIComponent('Router Bot')}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer auto-mig-token-123' },
      body: JSON.stringify({ url: `http://127.0.0.1:${port}/named`, signingSecret }),
    });
    expect(putNamed.status).toBe(200);

    // Push a Discord DM via POST /v1/events -> routed once via v2 Thin Trigger (no duplicate v1 webhook)
    const evRes = await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer auto-mig-token-123' },
      body: JSON.stringify({
        events: [
          {
            schemaVersion: '1',
            platform: 'discord',
            source: 'browser-cdp',
            eventType: 'message_create',
            deliveryMode: 'realtime',
            conversationKey: 'discord:channel:dm-999',
            scope: 'dm',
            guild: null,
            channel: { id: 'dm-999', name: 'DM', parentId: null },
            message: {
              id: 'msg-dm-999',
              authorId: 'u-dm-1',
              authorName: 'Alice',
              authorIsBot: false,
              isSelf: false,
              mentionsSelf: false,
              mentionedUserIds: [],
              repliedToUserId: null,
              content: 'Single v2 Thin Trigger check',
              forwards: [],
              attachments: [],
              embedCount: 0,
              timestamp: '2026-12-09T09:00:00.000Z',
              capturedAt: '2026-12-09T09:00:01.000Z',
              jumpUrl: null,
            },
          },
        ],
      }),
    });
    expect(evRes.status).toBe(202);

    const flushRes = await handle.v2.flushOutboxUseCase.execute();
    expect(flushRes.deliveredCount).toBe(1);
    await new Promise((r) => setTimeout(r, 80));

    expect(received).toHaveLength(1);
    const delivered = JSON.parse(received[0]!.rawBody) as {
      schemaVersion: number;
      platform: string;
      conversationKey: string;
      digest: string;
    };
    expect(delivered.schemaVersion).toBe(2);
    expect(delivered.platform).toBe('discord');
    expect(delivered.conversationKey).toBe('discord:channel:dm-999');
    expect(delivered.digest).toContain('Single v2 Thin Trigger check');
  });

  it('persists across daemon restarts without v2_delivery_events.event_id or batch_id collisions across Google Chat, Discord, Gmail, and CLE', async () => {
    const dir = makeTempDir();
    const signingSecret = 'whsec_bXVsdGlib3R0ZXN0c2VjcmV0MTIzNDU2Nzg=';
    const deliveredBatches: Array<{ batchId: string; idempotencyKey: string | string[] | undefined; digest: string }> = [];

    const receiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { batchId?: string; digest?: string };
        deliveredBatches.push({
          batchId: body.batchId ?? '',
          idempotencyKey: req.headers['x-idempotency-key'],
          digest: body.digest ?? '',
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const port = (receiver.address() as { port: number }).port;
    extraServers.push({ close: () => new Promise<void>((r) => receiver.close(() => r())) });

    let gchatRound = 1;
    const makeFakePoller = (source: 'google_chat' | 'gmail' | 'cle'): PollableSourceAdapterPort => ({
      manifest: {
        source,
        displayName: source,
        mode: 'poll',
        authKind: 'oauth2',
        containerKinds: ['space'],
        traitDefinitions: [],
        defaultRetentionPolicy: { mode: 'full' },
      },
      getHealth: () => ({
        source,
        status: 'healthy',
        lastEventAt: null,
        lastPollAt: null,
        lastError: null,
        consecutiveFailures: 0,
      }),
      poll: async (cursor): Promise<{ envelopes: CanonicalEnvelope[]; nextCursor: Record<string, unknown> }> => {
        if (source === 'google_chat') {
          // Simulate re-returning already-seen message plus a new one on round 2
          const envelopes: CanonicalEnvelope[] = [
            {
              source: 'google_chat',
              itemKey: 'spaces/sp1/messages/gc-1',
              conversationKey: 'gchat:space:sp1:thread:th1',
              scope: 'direct',
              containers: [{ kind: 'space', id: 'sp1', name: 'DM' }],
              sender: { id: 'users/u1', displayName: 'Alice', kind: 'human' },
              tags: ['direct_message'],
              signals: ['direct_message'],
              content: { rawText: 'GChat round 1', normalizedText: 'GChat round 1', attachments: [] },
              traits: { spaceType: 'DIRECT_MESSAGE' },
              timestamps: { occurredAt: '2026-12-09T10:00:00.000Z', capturedAt: '2026-12-09T10:00:01.000Z' },
            },
          ];
          if (gchatRound >= 2) {
            envelopes.push({
              source: 'google_chat',
              itemKey: 'spaces/sp1/messages/gc-2',
              conversationKey: 'gchat:space:sp1:thread:th2',
              scope: 'direct',
              containers: [{ kind: 'space', id: 'sp1', name: 'DM' }],
              sender: { id: 'users/u1', displayName: 'Alice', kind: 'human' },
              tags: ['direct_message'],
              signals: ['direct_message'],
              content: { rawText: 'GChat round 2', normalizedText: 'GChat round 2', attachments: [] },
              traits: { spaceType: 'DIRECT_MESSAGE' },
              timestamps: { occurredAt: '2026-12-09T10:05:00.000Z', capturedAt: '2026-12-09T10:05:01.000Z' },
            });
          }
          return { envelopes, nextCursor: { round: gchatRound, prev: cursor.round ?? 0 } };
        }
        return {
          envelopes: [
            {
              source,
              itemKey: `${source}-item-${gchatRound}`,
              conversationKey: `${source}:conv:1`,
              scope: 'room',
              containers: [{ kind: 'channel', id: 'c1', name: 'General' }],
              sender: { id: 'sender-1', displayName: 'System', kind: 'human' },
              tags: [],
              signals: ['activity_only'],
              content: { rawText: `${source} msg ${gchatRound}`, normalizedText: `${source} msg ${gchatRound}`, attachments: [] },
              traits: {},
              timestamps: { occurredAt: `2026-12-09T10:0${gchatRound}:00.000Z`, capturedAt: `2026-12-09T10:0${gchatRound}:01.000Z` },
            },
          ],
          nextCursor: { round: gchatRound },
        };
      },
    });

    const bootConfig = (): BridgeDaemonConfig =>
      loadBridgeConfig(
        {
          PORT: '0',
          BRIDGE_TOKEN: 'restart-test-token-123',
          DRY_RUN: 'false',
          DB_FILE: join(dir, 'bridge.sqlite'),
          SECRETS_FILE: join(dir, 'secrets.json'),
          UNREPLIED_DELAY_MS: '0',
          UNREPLIED_MAX_WAIT_MS: '0',
          STARTUP_GRACE_MS: '0',
        },
        { envFile: '__nonexistent__.env', cwd: dir },
      );

    // --- Boot 1 ---
    const handle1 = createBridgeServer({
      config: bootConfig(),
      outboxFlushIntervalMs: 60_000,
      googleChatV2Adapter: makeFakePoller('google_chat'),
      gmailV2Adapter: makeFakePoller('gmail'),
      cleV2Adapter: makeFakePoller('cle'),
    });
    const { url: url1 } = await handle1.start();
    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer restart-test-token-123',
    };

    await fetch(`${url1}/v2/webhooks/router-bot`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ url: `http://127.0.0.1:${port}/hook`, signingSecret }),
    });
    await fetch(`${url1}/v2/routing/rules`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        routingTable: {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'unmatched' },
          rules: [
            {
              id: 'deliver-dm',
              name: 'Deliver DM',
              priority: 100,
              enabled: true,
              when: { op: 'in', field: 'signals', value: ['direct_message', 'direct_mention'] },
              action: {
                type: 'deliver',
                targetBotId: 'router-bot',
                webhookRef: 'router-bot',
                debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0, immediate: true },
              },
            },
          ],
        },
      }),
    });

    expect((await handle1.v2.pollingScheduler.triggerPollNow('google_chat', { force: true })).status).toBe('succeeded');
    expect((await handle1.v2.pollingScheduler.triggerPollNow('gmail', { force: true })).status).toBe('succeeded');
    expect((await handle1.v2.pollingScheduler.triggerPollNow('cle', { force: true })).status).toBe('succeeded');
    await handle1.v2.ingestUseCase.execute({
      source: 'discord',
      itemKey: 'dc-msg-1',
      conversationKey: 'discord:channel:ch-1',
      scope: 'room',
      containers: [{ kind: 'channel', id: 'ch-1' }],
      sender: { id: 'u1', displayName: 'Alice', kind: 'human' },
      tags: [],
      signals: ['direct_mention'],
      content: { rawText: 'Discord boot 1', normalizedText: 'Discord boot 1', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-09T10:00:00.000Z', capturedAt: '2026-12-09T10:00:01.000Z' },
    });
    expect((await handle1.v2.flushOutboxUseCase.execute()).deliveredCount).toBe(2);

    // Seed a simulated pre-fix failed cursor (consecutiveFailures=130, UNIQUE constraint error) before restart
    handle1.v2.cursorRepo.saveCursor({
      source: 'google_chat',
      cursor: { round: 1 },
      lastPolledAt: '2026-12-09T10:01:00.000Z',
      lastSuccessAt: '2026-12-09T10:00:00.000Z',
      lastError: 'UNIQUE constraint failed: v2_delivery_events.event_id',
      consecutiveFailures: 130,
      updatedAt: '2026-12-09T10:01:00.000Z',
    });
    const boot1Batches = handle1.v2.outboxRepo.listBatchesByStatus('delivered').map((b) => b.batchId);
    await handle1.stop();

    // --- Boot 2 (same persistent SQLite file, fresh in-memory ID generator) ---
    gchatRound = 2;
    const handle2 = createBridgeServer({
      config: bootConfig(),
      outboxFlushIntervalMs: 60_000,
      googleChatV2Adapter: makeFakePoller('google_chat'),
      gmailV2Adapter: makeFakePoller('gmail'),
      cleV2Adapter: makeFakePoller('cle'),
    });
    handles.push(handle2);
    const { url: url2 } = await handle2.start();

    const gcPoll2 = await handle2.v2.pollingScheduler.triggerPollNow('google_chat', { force: true });
    expect(gcPoll2).toMatchObject({
      status: 'succeeded',
      source: 'google_chat',
      fetchedCount: 2,
      ingestedCount: 1,
      duplicateCount: 1,
    });
    expect(handle2.v2.cursorRepo.getCursor('google_chat')?.consecutiveFailures).toBe(0);
    expect(handle2.v2.cursorRepo.getCursor('google_chat')?.lastError).toBeNull();

    expect((await handle2.v2.pollingScheduler.triggerPollNow('gmail', { force: true })).status).toBe('succeeded');
    expect((await handle2.v2.pollingScheduler.triggerPollNow('cle', { force: true })).status).toBe('succeeded');

    const dc2 = await handle2.v2.ingestUseCase.execute({
      source: 'discord',
      itemKey: 'dc-msg-2',
      conversationKey: 'discord:channel:ch-2',
      scope: 'room',
      containers: [{ kind: 'channel', id: 'ch-2' }],
      sender: { id: 'u2', displayName: 'Bob', kind: 'human' },
      tags: [],
      signals: ['direct_mention'],
      content: { rawText: 'Discord boot 2', normalizedText: 'Discord boot 2', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-09T10:05:00.000Z', capturedAt: '2026-12-09T10:05:01.000Z' },
    });
    expect(dc2.status).toBe('enqueued');

    // Also test repeated cancel -> replay -> cancel on the same batch within same timestamp
    const dcCancel = await handle2.v2.ingestUseCase.execute({
      source: 'discord',
      itemKey: 'dc-msg-cancel',
      conversationKey: 'discord:channel:ch-cancel',
      scope: 'room',
      containers: [{ kind: 'channel', id: 'ch-cancel' }],
      sender: { id: 'u3', displayName: 'Cara', kind: 'human' },
      tags: [],
      signals: ['direct_mention'],
      content: { rawText: 'Cancel twice', normalizedText: 'Cancel twice', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-09T10:06:00.000Z', capturedAt: '2026-12-09T10:06:01.000Z' },
    });
    if (dcCancel.status !== 'enqueued') throw new Error('expected enqueued');
    expect((await fetch(`${url2}/v2/outbox/${dcCancel.batchId}/cancel`, { method: 'POST', headers: authHeaders })).status).toBe(200);
    expect(
      (
        await fetch(`${url2}/v2/outbox/${dcCancel.batchId}/replay`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ flushImmediately: false }),
        })
      ).status,
    ).toBe(200);
    expect((await fetch(`${url2}/v2/outbox/${dcCancel.batchId}/cancel`, { method: 'POST', headers: authHeaders })).status).toBe(200);

    // Flush Boot 2 due batches: GChat round 2 (no duplicate for round 1!) + Discord boot 2
    const flush2 = await handle2.v2.flushOutboxUseCase.execute();
    expect(flush2.deliveredCount).toBe(2);

    const allDeliveredBatchIds = handle2.v2.outboxRepo.listBatchesByStatus('delivered').map((b) => b.batchId);
    for (const prevId of boot1Batches) {
      expect(allDeliveredBatchIds).toContain(prevId);
    }
    expect(allDeliveredBatchIds).toHaveLength(4);
    expect(deliveredBatches).toHaveLength(4);
    expect(new Set(deliveredBatches.map((b) => b.idempotencyKey)).size).toBe(4);
    expect(deliveredBatches.filter((b) => b.digest.includes('GChat round 1'))).toHaveLength(1);
    expect(deliveredBatches.filter((b) => b.digest.includes('GChat round 2'))).toHaveLength(1);
  });

  it('auto-inherits webhook opt-in on upgrade, toggles via PUT /v2/webhooks/:botId/opt-in, and persists explicit empty array across restarts', async () => {
    const dir = makeTempDir();
    const dbFile = join(dir, 'bridge.sqlite');
    const secretsFile = join(dir, 'secrets.json');
    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer optin-http-token-123',
    };

    const makeCfg = () =>
      loadBridgeConfig(
        {
          PORT: '0',
          BRIDGE_TOKEN: 'optin-http-token-123',
          DRY_RUN: 'true',
          DB_FILE: dbFile,
          SECRETS_FILE: secretsFile,
        },
        { envFile: '__nonexistent__.env', cwd: dir },
      );

    const mockExecRunner = async (_file: string, args: readonly string[]) => {
      const joined = args.join(' ');
      if (joined.startsWith('bot list')) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify([
            { name: 'Alpha Bot', status: 'active' },
            { name: 'Candidate Bot', status: 'active' },
            { name: 'Unrelated Bot', status: 'active' },
          ]),
        };
      }
      if (joined.startsWith('automations list')) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify([
            { id: 'auto-alpha', bot: 'Alpha Bot', enabled: true, triggerType: 'webhook' },
            { id: 'auto-cand', bot: 'Candidate Bot', enabled: true, triggerType: 'webhook' },
          ]),
        };
      }
      if (joined.startsWith('webhooks list --bot Alpha Bot')) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify([{ id: 'wh-alpha', name: 'Alpha Hook', enabled: true }]),
        };
      }
      if (joined.startsWith('webhooks list --bot Candidate Bot')) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify([{ id: 'wh-cand', name: 'Candidate Hook', enabled: true }]),
        };
      }
      if (joined.startsWith('webhooks list')) {
        return { exitCode: 0, stderr: '', stdout: JSON.stringify([]) };
      }
      if (joined.startsWith('bot tools')) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ own: [], inherited: [], problems: [] }),
        };
      }
      return { exitCode: 1, stderr: '', stdout: '' };
    };

    // Seed pre-upgrade state (routing.table + Vault webhook, without orca.webhook_bots)
    const preHandle = createBridgeServer({
      config: makeCfg(),
      outboxFlushIntervalMs: 60_000,
      topologyInspectorOptions: { execRunner: mockExecRunner },
    });
    preHandle.v2.secretVault.setSecret('webhook.Alpha Bot.url', 'https://127.0.0.1:49901/hooks/wh_alpha');
    await preHandle.v2.manageConfigUseCase.updateConfig({
      patch: {
        'routing.table': {
          version: 1,
          defaultAction: { type: 'store_only' },
          rules: [
            {
              id: 'r-alpha',
              name: 'Alpha Rule',
              priority: 100,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'discord' },
              action: { type: 'deliver', targetBotId: 'Alpha Bot', webhookRef: 'Alpha Bot' },
            },
          ],
        },
      },
      summary: 'Pre-upgrade routing',
    });

    handles.push(preHandle);
    const { url } = await preHandle.start();

    // Auto-inherited Alpha Bot on start()
    const topo1 = (await (await fetch(`${url}/v2/topology`, { headers: authHeaders })).json()) as {
      webhookOptIn: { explicit: boolean; optInBotIds: string[] };
      warnings: Array<{ code: string; entityId?: string }>;
    };
    expect(topo1.webhookOptIn).toEqual({ explicit: true, optInBotIds: ['Alpha Bot'] });
    expect(topo1.warnings.some((w) => w.entityId === 'Unrelated Bot')).toBe(false);
    expect(
      topo1.warnings.some(
        (w) => w.entityId === 'Candidate Bot' && w.code === 'orca_webhook_bot_not_opted_in',
      ),
    ).toBe(true);

    // Toggle Candidate Bot ON via PUT /v2/webhooks/:botId/opt-in
    const optOnRes = await fetch(`${url}/v2/webhooks/${encodeURIComponent('Candidate Bot')}/opt-in`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ optedIn: true }),
    });
    expect(optOnRes.status).toBe(200);
    expect(await optOnRes.json()).toMatchObject({
      ok: true,
      botId: 'Candidate Bot',
      optedIn: true,
      webhookOptIn: { explicit: true, optInBotIds: ['Alpha Bot', 'Candidate Bot'] },
    });

    // Toggle Alpha Bot OFF (Vault URL stays, optedIn becomes false)
    const optOffAlpha = await fetch(`${url}/v2/webhooks/${encodeURIComponent('Alpha Bot')}/opt-in`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ optedIn: false }),
    });
    expect(optOffAlpha.status).toBe(200);

    const whListJson = (await (await fetch(`${url}/v2/webhooks`, { headers: authHeaders })).json()) as {
      webhooks: Array<{ botId: string; optedIn: boolean; urlConfigured: boolean }>;
      optIn: { explicit: boolean; optInBotIds: string[] };
    };
    expect(whListJson.optIn).toEqual({ explicit: true, optInBotIds: ['Candidate Bot'] });
    expect(whListJson.webhooks.find((w) => w.botId === 'Alpha Bot')).toMatchObject({
      optedIn: false,
      urlConfigured: true,
    });
    expect(whListJson.webhooks.find((w) => w.botId === 'Candidate Bot')).toMatchObject({
      optedIn: true,
      urlConfigured: false,
    });

    // Boundary validation checks on PUT /v2/webhooks/:botId/opt-in
    const badEncode = await fetch(`${url}/v2/webhooks/%ZZ/opt-in`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ optedIn: true }),
    });
    expect(badEncode.status).toBe(400);

    const badRev = await fetch(`${url}/v2/webhooks/${encodeURIComponent('Alpha Bot')}/opt-in`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ optedIn: true, expectedRevision: '1' }),
    });
    expect(badRev.status).toBe(400);

    const nonAsciiOptIn = await fetch(`${url}/v2/webhooks/${encodeURIComponent('運用 Bot')}/opt-in`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ optedIn: true }),
    });
    expect(nonAsciiOptIn.status).toBe(200);
    await fetch(`${url}/v2/webhooks/${encodeURIComponent('運用 Bot')}/opt-in`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ optedIn: false }),
    });

    // Toggle Candidate Bot OFF as well -> explicit empty []
    await fetch(`${url}/v2/webhooks/${encodeURIComponent('Candidate Bot')}/opt-in`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ optedIn: false }),
    });

    await preHandle.stop();
    handles.pop();

    // Restart daemon -> explicit empty [] is preserved (NOT re-inherited!)
    const postHandle = createBridgeServer({
      config: makeCfg(),
      outboxFlushIntervalMs: 60_000,
      topologyInspectorOptions: { execRunner: mockExecRunner },
    });
    handles.push(postHandle);
    const { url: url2 } = await postHandle.start();

    const topo2 = (await (await fetch(`${url2}/v2/topology`, { headers: authHeaders })).json()) as {
      webhookOptIn: { explicit: boolean; optInBotIds: string[] };
    };
    expect(topo2.webhookOptIn).toEqual({ explicit: true, optInBotIds: [] });
  });

  it('captures sanitized HTTP 401 response detail in audit events, surfaces unconfigured webhookRefs, and reconciles pending batches on PUT /v2/routing/rules', async () => {
    const dir = makeTempDir();
    const signingSecret = 'whsec_bXVsdGlib3R0ZXN0c2VjcmV0MTIzNDU2Nzg=';
    const deliveredTo: Array<{ path: string; targetBotId: string }> = [];

    const mockReceiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { targetBotId: string };
        if (req.url?.includes('/reject-401')) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_signature',
              message: `HMAC verification failed for ${signingSecret} and orcawh_secret_token_999`,
            }),
          );
          return;
        }
        deliveredTo.push({ path: req.url ?? '', targetBotId: body.targetBotId });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => mockReceiver.listen(0, '127.0.0.1', resolve));
    const receiverPort = (mockReceiver.address() as { port: number }).port;
    extraServers.push({
      close: () => new Promise<void>((resolve) => mockReceiver.close(() => resolve())),
    });

    const handle = createBridgeServer({ config: makeConfig(dir), outboxFlushIntervalMs: 60_000 });
    handles.push(handle);
    const { url } = await handle.start();
    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer route-token-12345',
    };

    // Configure Inbox Router (returns 401) and GDGoC Osaka (returns 200)
    const putInbox = await fetch(`${url}/v2/webhooks/Inbox%20Router`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        url: `http://127.0.0.1:${receiverPort}/hooks/wh_inbox/orcawh_tok_1/reject-401`,
        signingSecret,
      }),
    });
    expect(putInbox.status).toBe(200);
    const putGdg = await fetch(`${url}/v2/webhooks/GDGoC%20Osaka`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        url: `http://127.0.0.1:${receiverPort}/hooks/wh_gdgoc/orcawh_tok_2/ok`,
        signingSecret,
      }),
    });
    expect(putGdg.status).toBe(200);

    // Save rules where discord -> Inbox Router, and google_chat -> Inbox Router via unconfigured ref "google_chat"
    const initialPut = await fetch(`${url}/v2/routing/rules`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        routingTable: {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'default' },
          rules: [
            {
              id: 'dc-rule',
              name: 'Discord Rule',
              priority: 100,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'discord' },
              action: {
                type: 'deliver',
                targetBotId: 'Inbox Router',
                webhookRef: 'Inbox Router',
                debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
              },
            },
            {
              id: 'gchat-rule',
              name: 'Google Chat Rule',
              priority: 90,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'google_chat' },
              action: {
                type: 'deliver',
                targetBotId: 'Inbox Router',
                webhookRef: 'google_chat',
                debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
              },
            },
          ],
        },
      }),
    });
    expect(initialPut.status).toBe(200);

    // GET /v2/webhooks must surface missing "google_chat" ref even though "Inbox Router" exists
    const webhooksRes = await fetch(`${url}/v2/webhooks`, { headers: authHeaders });
    const webhooksJson = (await webhooksRes.json()) as {
      webhooks: Array<{ webhookRef: string; urlConfigured: boolean; referencedByBots?: string[] }>;
    };
    const missingGchat = webhooksJson.webhooks.find((w) => w.webhookRef === 'google_chat');
    expect(missingGchat).toMatchObject({
      webhookRef: 'google_chat',
      urlConfigured: false,
      referencedByBots: ['Inbox Router'],
    });

    // Enqueue discord (will fail 401) and google_chat (stays pending, then rule changes to GDGoC Osaka)
    const dcIngest = await handle.v2.ingestUseCase.execute({
      source: 'discord',
      itemKey: 'dc-401-msg',
      conversationKey: 'discord:channel:401',
      scope: 'direct',
      containers: [{ kind: 'channel', id: '401' }],
      sender: { id: 'u1', displayName: 'User', kind: 'human' },
      tags: [],
      signals: ['direct_message'],
      content: { rawText: 'Hi', normalizedText: 'Hi', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-10T03:00:00.000Z', capturedAt: '2026-12-10T03:00:01.000Z' },
    });
    if (dcIngest.status !== 'enqueued') throw new Error('expected enqueued');

    const gchatIngest = await handle.v2.ingestUseCase.execute({
      source: 'google_chat',
      itemKey: 'gc-reroute-msg',
      conversationKey: 'google_chat:space_gdg:thread_1',
      scope: 'room',
      containers: [{ kind: 'space', id: 'space_gdg' }],
      sender: { id: 'u2', displayName: 'Member', kind: 'human' },
      tags: [],
      signals: ['direct_mention'],
      content: { rawText: 'Hello GDG', normalizedText: 'Hello GDG', attachments: [] },
      traits: {},
      timestamps: { occurredAt: '2026-12-10T03:01:00.000Z', capturedAt: '2026-12-10T03:01:01.000Z' },
    });
    if (gchatIngest.status !== 'enqueued') throw new Error('expected enqueued');

    // Flush Discord batch -> 401 dead_letter with sanitized responseDetail & webhookTarget
    const flushDc = await fetch(`${url}/v2/outbox/${dcIngest.batchId}/flush`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(flushDc.status).toBe(200);

    const auditRes = await fetch(`${url}/v2/audit-events?source=discord&eventType=dead_lettered`, {
      headers: authHeaders,
    });
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      events: Array<{ detail: Record<string, unknown> }>;
    };
    expect(auditJson.events).toHaveLength(1);
    const detail = auditJson.events[0]?.detail ?? {};
    expect(detail.statusCode).toBe(401);
    expect(detail.webhookRef).toBe('Inbox Router');
    expect(detail.signed).toBe(true);
    expect(String(detail.webhookTarget)).toContain('/hooks/wh_inbox/[REDACTED]');
    expect(String(detail.webhookTarget)).not.toContain('orcawh_tok_1');
    expect(String(detail.responseDetail)).toContain('invalid_signature');
    expect(String(detail.responseDetail)).not.toContain(signingSecret);
    expect(String(detail.responseDetail)).not.toContain('orcawh_secret_token_999');

    // Update Google Chat rule to GDGoC Osaka -> pending batch must immediately reroute and deliver to GDGoC Osaka
    const updateRules = await fetch(`${url}/v2/routing/rules`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        routingTable: {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'default' },
          rules: [
            {
              id: 'gchat-rule',
              name: 'Google Chat Rule',
              priority: 90,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'google_chat' },
              action: {
                type: 'deliver',
                targetBotId: 'GDGoC Osaka',
                webhookRef: 'GDGoC Osaka',
                debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
              },
            },
          ],
        },
      }),
    });
    expect(updateRules.status).toBe(200);

    const flushGc = await fetch(`${url}/v2/outbox/${gchatIngest.batchId}/flush`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(flushGc.status).toBe(200);
    expect((await flushGc.json()).result.deliveredCount).toBe(1);
    expect(deliveredTo).toHaveLength(1);
    expect(deliveredTo[0]).toMatchObject({ targetBotId: 'GDGoC Osaka' });
    expect(deliveredTo[0]?.path).toContain('/hooks/wh_gdgoc/');
  });
});
