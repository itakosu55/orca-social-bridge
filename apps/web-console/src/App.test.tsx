// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class MockEventSource {
  static instances: MockEventSource[] = [];
  readyState = 1;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(public url: string, public init?: EventSourceInit) {
    MockEventSource.instances.push(this);
    queueMicrotask(() => {
      this.dispatch('open', new Event('open'));
    });
  }

  addEventListener(type: string, cb: EventListener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  removeEventListener(type: string, cb: EventListener) {
    this.listeners.get(type)?.delete(cb);
  }

  dispatch(type: string, event: Event) {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }

  close() {
    this.readyState = 2;
  }
}

interface MockControlPlaneState {
  authenticated: boolean;
  calls: Array<{ method: string; path: string; body?: unknown }>;
  passkeySupportedHost?: boolean;
  rpId?: string | null;
  passkeyAvailable?: boolean;
  passkeyCountForHost?: number;
  suggestedLocalUrl?: string;
}

function createFetchMock(state: MockControlPlaneState) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const u = new URL(urlStr, 'http://127.0.0.1:48799');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body =
      typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, path: u.pathname, body });

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (u.pathname === '/v2/auth/status' && method === 'GET') {
      return json({
        ok: true,
        authenticated: state.authenticated,
        method: state.authenticated ? 'session' : 'none',
        ...(state.passkeySupportedHost !== undefined
          ? { passkeySupportedHost: state.passkeySupportedHost }
          : {}),
        ...(state.rpId !== undefined ? { rpId: state.rpId } : {}),
        ...(state.passkeyAvailable !== undefined
          ? { passkeyAvailable: state.passkeyAvailable }
          : {}),
        ...(state.passkeyCountForHost !== undefined
          ? { passkeyCountForHost: state.passkeyCountForHost }
          : {}),
        ...(state.suggestedLocalUrl ? { suggestedLocalUrl: state.suggestedLocalUrl } : {}),
      });
    }

    if (u.pathname === '/v2/auth/passkeys' && method === 'GET') {
      return json({ ok: true, passkeys: [] });
    }

    if (u.pathname === '/v2/auth/session' && method === 'POST') {
      if (body?.ticket === 'osbt_valid_ticket' || body?.token === 'valid-bridge-token') {
        state.authenticated = true;
        return json({ ok: true, authenticated: true, method: body.ticket ? 'ticket' : 'token' });
      }
      return json({ ok: false, error: 'unauthorized' }, 401);
    }

    if (u.pathname === '/v2/auth/logout' && method === 'POST') {
      state.authenticated = false;
      return json({ ok: true, authenticated: false });
    }

    if (!state.authenticated) {
      return json({ ok: false, error: 'unauthorized' }, 401);
    }

    if (u.pathname === '/v2/topology') {
      return json({
        ok: true,
        inspectedAt: '2026-12-09T09:00:00.000Z',
        cached: false,
        nodes: [
          { id: 'router:smart', kind: 'router', label: 'Smart Router', status: 'active', meta: { rulesCount: 1 } },
          { id: 'bot:inbox-router', kind: 'bot', label: 'inbox-router', status: 'active', meta: {} },
        ],
        edges: [],
        warnings: [],
        extension: {
          stage: 'gateway_ready',
          stale: false,
          lastHeartbeatAt: '2026-12-09T08:59:55.000Z',
          lastHeartbeatAgeMs: 5000,
          extensionVersion: '0.3.0',
          autoAttachEnabled: true,
          tabsCount: 1,
          cdpAttachedCount: 1,
          gatewayReadyCount: 1,
          decodeErrors: 0,
          queueDepth: 0,
          tabs: [{ tabId: 101, url: 'https://discord.com/channels/@me', cdpAttached: true, gatewayReady: true }],
        },
        pollers: [
          {
            source: 'google_chat',
            displayName: 'Google Chat',
            enabled: true,
            running: false,
            intervalMs: 180000,
            cooldownMs: 5000,
            lastPolledAt: '2026-12-09T08:58:00.000Z',
            nextPollAt: '2026-12-09T09:01:00.000Z',
            lastLatencyMs: 120,
            consecutiveFailures: 0,
            lastError: null,
            authStatus: 'ok',
          },
          {
            source: 'gmail',
            displayName: 'Gmail',
            enabled: true,
            running: false,
            intervalMs: 180000,
            cooldownMs: 5000,
            lastPolledAt: '2026-12-09T08:58:30.000Z',
            nextPollAt: '2026-12-09T09:01:30.000Z',
            lastLatencyMs: 140,
            consecutiveFailures: 0,
            lastError: null,
            authStatus: 'ok',
          },
          {
            source: 'cle',
            displayName: 'LMS / CLE',
            enabled: true,
            running: false,
            intervalMs: 86400000,
            cooldownMs: 300000,
            lastPolledAt: '2026-12-09T03:45:00.000Z',
            nextPollAt: '2026-12-10T03:45:00.000Z',
            lastLatencyMs: 8500,
            consecutiveFailures: 0,
            lastError: null,
            authStatus: 'ok',
            healthDetail: { mfaRemainingDaysEstimate: 18, coursesCount: 4, syncRequestedCount: 2 },
          },
        ],
        mcpClients: [
          {
            botId: 'inbox-router',
            totalCalls: 42,
            totalErrors: 0,
            totalLatencyMs: 84,
            avgLatencyMs: 2,
            lastCalledAt: '2026-12-09T08:59:00.000Z',
            lastMethod: 'tools/call:search_messages',
            tools: {
              search_messages: { calls: 42, errors: 0, sumLatencyMs: 84, lastCalledAt: '2026-12-09T08:59:00.000Z' },
            },
          },
        ],
        orca: {
          available: true,
          bots: [{ name: 'inbox-router', status: 'running' }, { name: 'community-bot', status: 'running' }],
          automations: [],
          webhooksByBot: {},
          toolsByBot: {},
        },
        agent: {
          mcpServers: [{ name: 'remote-docs', transport: 'http', urlDisplay: 'https://mcp.example.org/sse', command: null, disabledTools: [], disabled: false }],
          skills: [{ plugin: 'core', name: 'example-skill', description: 'Generic plugin skill' }],
        },
      });
    }

    if (u.pathname === '/v2/outbox' && method === 'GET') {
      const statusParam = u.searchParams.get('status');
      const all = [
        {
          batchId: 'batch-pending-1',
          source: 'discord',
          conversationKey: 'discord:channel:ch-alpha',
          targetBotId: 'inbox-router',
          webhookRef: 'inbox-router',
          status: 'pending',
          handlingStatus: 'unreplied',
          windowState: {
            batchId: 'batch-pending-1',
            source: 'discord',
            conversationKey: 'discord:channel:ch-alpha',
            targetBotId: 'inbox-router',
            webhookRef: 'inbox-router',
            status: 'open',
            handlingStatus: 'unreplied',
            requiresReplyDraft: true,
            timing: { slidingWindowMs: 1800000, maxWaitMs: 5400000, startupGraceMs: 60000, deliverHandled: true },
            firstSeenAtMs: Date.now() - 120000,
            lastSeenAtMs: Date.now() - 60000,
            dueAtMs: Date.now() + 600000,
            maxWaitAtMs: Date.now() + 4800000,
            immediateBypass: false,
            flushedByMaxWait: false,
            restoredAfterRestart: false,
            handledAtMs: null,
            handlingSignals: [],
            cancelReason: null,
            envelopes: [
              {
                source: 'discord',
                itemKey: 'msg-1',
                conversationKey: 'discord:channel:ch-alpha',
                scope: 'room',
                containers: [],
                sender: { id: 'u1', displayName: 'Alice', kind: 'human' },
                tags: [],
                signals: ['direct_mention'],
                content: { rawText: 'Ping', normalizedText: 'Ping', attachments: [] },
                traits: {},
                timestamps: { occurredAt: '2026-12-09T08:59:00.000Z', capturedAt: '2026-12-09T08:59:01.000Z' },
              },
            ],
          },
          firstSeenAt: '2026-12-09T08:58:00.000Z',
          dueAt: new Date(Date.now() + 600000).toISOString(),
          maxWaitAt: new Date(Date.now() + 4800000).toISOString(),
          attempts: 0,
          lastError: null,
          updatedAt: '2026-12-09T08:59:00.000Z',
        },
        {
          batchId: 'batch-dlq-1',
          source: 'gmail',
          conversationKey: 'gmail:thread:t-dlq-1',
          targetBotId: 'community-bot',
          webhookRef: 'community-bot',
          status: 'dead_letter',
          handlingStatus: 'unreplied',
          windowState: {
            batchId: 'batch-dlq-1',
            source: 'gmail',
            conversationKey: 'gmail:thread:t-dlq-1',
            targetBotId: 'community-bot',
            webhookRef: 'community-bot',
            status: 'open',
            handlingStatus: 'unreplied',
            requiresReplyDraft: true,
            timing: { slidingWindowMs: 0, maxWaitMs: 0, startupGraceMs: 0, deliverHandled: true },
            firstSeenAtMs: Date.now() - 3600000,
            lastSeenAtMs: Date.now() - 3600000,
            dueAtMs: Date.now() - 3600000,
            maxWaitAtMs: null,
            immediateBypass: true,
            flushedByMaxWait: false,
            restoredAfterRestart: false,
            handledAtMs: null,
            handlingSignals: [],
            cancelReason: null,
            envelopes: [],
          },
          firstSeenAt: '2026-12-09T08:00:00.000Z',
          dueAt: '2026-12-09T08:00:00.000Z',
          maxWaitAt: null,
          attempts: 3,
          lastError: 'HTTP 503 Service Unavailable',
          updatedAt: '2026-12-09T08:05:00.000Z',
        },
      ];
      return json({
        ok: true,
        batches: statusParam ? all.filter((b) => b.status === statusParam) : all,
        counts: { pending: 1, delivering: 0, delivered: 5, dead_letter: 1, canceled: 0 },
      });
    }

    if (u.pathname === '/v2/outbox/batch-pending-1/flush' && method === 'POST') {
      return json({ ok: true, result: { delivered: 1 } });
    }
    if (u.pathname === '/v2/outbox/batch-dlq-1/replay' && method === 'POST') {
      return json({ ok: true, batchId: 'batch-dlq-1', status: 'delivered' });
    }

    if (u.pathname === '/v2/manifests') {
      return json({
        ok: true,
        manifests: [
          {
            source: 'custom_plugin',
            displayName: 'Custom Plugin Source',
            mode: 'poll',
            authKind: 'api_key',
            containerKinds: ['org', 'topic'],
            traitDefinitions: [
              { key: 'customPriority', label: 'Custom Priority', valueType: 'number' },
            ],
            defaultRetentionPolicy: { mode: 'full' },
          },
        ],
        observedEntities: {
          spaces: [{ source: 'custom_plugin', id: 'org-1', name: 'Workspace Alpha' }],
          channels: [{ source: 'custom_plugin', spaceId: 'org-1', id: 'topic-1', name: 'announcements' }],
          roles: [],
          cleCourses: [],
          tags: ['urgent-tag'],
        },
      });
    }

    if (u.pathname === '/v2/routing/rules' && method === 'GET') {
      return json({
        ok: true,
        revisionId: 3,
        routingTable: {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'default' },
          rules: [
            {
              id: 'rule-1',
              name: 'Route custom plugin',
              priority: 100,
              enabled: true,
              when: { op: 'all', rules: [{ op: 'eq', field: 'source', value: 'custom_plugin' }] },
              action: {
                type: 'deliver',
                targetBotId: 'inbox-router',
                webhookRef: 'inbox-router',
                debouncePolicy: { slidingWindowMs: 1800000, maxWaitMs: 5400000 },
                deliverHandled: true,
              },
            },
          ],
        },
      });
    }

    if (u.pathname === '/v2/routing/dry-run' && method === 'POST') {
      const digest = 'source: "gmail"\nconversation: "gmail:thread:sample-thread-001"\nhandling: "unreplied"\nrequires_reply_draft: true';
      return json({
        ok: true,
        envelope: body.envelope,
        decision: {
          action: { type: 'deliver', targetBotId: 'inbox-router', webhookRef: 'inbox-router' },
          matchedRuleId: 'rule-1',
          matchedRuleName: 'Route custom plugin',
          usedDefaultAction: false,
          evaluations: [
            {
              ruleId: 'rule-1',
              ruleName: 'Route custom plugin',
              priority: 100,
              enabled: true,
              matched: true,
              trace: { op: 'all', matched: true, reason: 'all matched', children: [] },
            },
          ],
        },
        matchedRule: { id: 'rule-1', name: 'Route custom plugin' },
        targetBotId: 'inbox-router',
        debouncePolicy: null,
        evaluationTrace: [
          {
            ruleId: 'rule-1',
            ruleName: 'Route custom plugin',
            priority: 100,
            enabled: true,
            matched: true,
            trace: { op: 'all', matched: true, reason: 'all matched', children: [] },
          },
        ],
        previewPayload: {
          schemaVersion: 2,
          source: 'gmail',
          conversationKey: 'gmail:thread:sample-thread-001',
          targetBotId: 'inbox-router',
          handlingStatus: 'unreplied',
          requiresReplyDraft: true,
          triggerCount: 1,
          digest,
        },
      });
    }

    if (u.pathname === '/v2/messages/recent') {
      return json({ ok: true, count: 0, envelopes: [] });
    }

    if (u.pathname === '/v2/webhooks' && method === 'GET') {
      return json({
        ok: true,
        webhooks: [
          {
            botId: 'inbox-router',
            webhookRef: 'inbox-router',
            urlConfigured: true,
            maskedUrl: 'ht****1234',
            secretConfigured: true,
            maskedSecret: 'whsec_****9a2f',
            updatedAt: '2026-12-09T08:00:00.000Z',
            lastTestResult: null,
          },
        ],
      });
    }

    if (u.pathname === '/v2/webhooks/inbox-router/test' && method === 'POST') {
      return json({ botId: 'inbox-router', ok: true, statusCode: 200, latencyMs: 18, testedAt: '2026-12-09T09:00:00.000Z' });
    }

    if (u.pathname === '/v2/config' && method === 'GET') {
      return json({ ok: true, revisionId: 3, entries: {} });
    }
    if (u.pathname === '/v2/config/revisions') {
      return json({
        ok: true,
        revisions: [
          { revisionId: 3, changedAt: '2026-12-09T08:50:00.000Z', summary: 'Updated rules', snapshot: {} },
          { revisionId: 2, changedAt: '2026-12-09T08:10:00.000Z', summary: 'Initial setup', snapshot: {} },
        ],
      });
    }
    if (u.pathname === '/v2/storage/policies') {
      return json({
        ok: true,
        policies: [
          { source: 'discord', displayName: 'Discord (CDP)', policy: { mode: 'full' }, isDefault: true, updatedAt: null },
        ],
        stats: {
          dbSizeBytes: 102400,
          walSizeBytes: 4096,
          envelopeCount: 12,
          messageCount: 120,
          ftsEnabled: true,
          deliveryEventCount: 25,
        },
      });
    }
    if (u.pathname === '/v2/secrets') {
      return json({
        ok: true,
        secrets: [
          { key: 'bridge.token', configured: true, maskedValue: 'br****7d11', updatedAt: '2026-12-09T08:00:00.000Z' },
        ],
      });
    }
    if (u.pathname === '/v2/auth/providers') {
      return json({
        ok: true,
        providers: {
          bridgeToken: { configured: true, source: 'vault' },
          google_chat: {
            enabled: true,
            tokenConfigured: true,
            clientCredentialsConfigured: true,
            ownerEmail: 'user@example.org',
            expiresAt: null,
            updatedAt: null,
            reauth: { status: 'idle', startedAt: null, finishedAt: null, authUrl: null, error: null },
          },
          gmail: {
            enabled: true,
            tokenConfigured: true,
            clientCredentialsConfigured: true,
            ownerEmail: 'user@example.org',
            expiresAt: null,
            updatedAt: null,
            reauth: { status: 'idle', startedAt: null, finishedAt: null, authUrl: null, error: null },
          },
          cle: {
            enabled: true,
            authState: 'ok',
            mfaRemainingDaysEstimate: 18,
            lastReauthAt: '2026-11-27T00:00:00.000Z',
            authStateUpdatedAt: '2026-11-27T00:00:00.000Z',
            browserAvailable: true,
            displayAvailable: true,
            reauth: { status: 'idle', startedAt: null, finishedAt: null, authUrl: null, error: null },
          },
        },
      });
    }
    if (u.pathname === '/v2/auth/cle/launch' && method === 'POST') {
      return json({
        ok: true,
        started: true,
        state: { status: 'running', startedAt: '2026-12-09T09:00:00.000Z', finishedAt: null, authUrl: null, error: null },
      }, 202);
    }
    if (u.pathname === '/v2/metrics') {
      return json({
        ok: true,
        hours: 24,
        fromBucketHour: '2026-12-08T09:00',
        toBucketHour: null,
        metrics: [
          { bucketHour: '2026-12-09T08:00', pipeline: 'discord', metric: 'ingested', targetBotId: '', count: 14, sumLatencyMs: 0 },
          { bucketHour: '2026-12-09T08:00', pipeline: 'discord', metric: 'delivered', targetBotId: 'inbox-router', count: 3, sumLatencyMs: 240 },
          { bucketHour: '2026-12-09T08:00', pipeline: 'mcp', metric: 'tool_calls', targetBotId: 'inbox-router', count: 42, sumLatencyMs: 84 },
        ],
      });
    }
    if (u.pathname === '/v2/mcp/clients') {
      return json({
        ok: true,
        clients: [
          {
            botId: 'inbox-router',
            totalCalls: 42,
            totalErrors: 0,
            totalLatencyMs: 84,
            avgLatencyMs: 2,
            lastCalledAt: '2026-12-09T08:59:00.000Z',
            lastMethod: 'tools/call:search_messages',
            tools: {},
          },
        ],
      });
    }
    if (u.pathname === '/v2/audit-events') {
      return json({
        ok: true,
        count: 1,
        events: [
          {
            eventId: 'evt-1',
            batchId: 'batch-1',
            source: 'gmail',
            conversationKey: 'gmail:thread:t-1',
            targetBotId: 'inbox-router',
            eventType: 'delivered',
            status: 'ok',
            latencyMs: 95,
            detail: { statusCode: 200 },
            createdAt: '2026-12-09T08:55:00.000Z',
          },
        ],
      });
    }

    return json({ ok: true });
  });
}

function switchRadixTab(name: RegExp) {
  const tab = screen.getByRole('tab', { name });
  fireEvent.mouseDown(tab, { button: 0, ctrlKey: false });
  fireEvent.click(tab);
}

describe('Web Management Console UI (4 Screens + Login Gate + Ticket Auth)', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.stubGlobal('EventSource', MockEventSource);
    const storageMap = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      writable: true,
      value: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, String(v));
        },
        removeItem: (k: string) => {
          storageMap.delete(k);
        },
        clear: () => {
          storageMap.clear();
        },
      },
    });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
  });

  it('exchanges ?ticket=... on startup, strips it via replaceState, connects SSE, and navigates all 4 screens cleanly', async () => {
    const state: MockControlPlaneState = { authenticated: false, calls: [] };
    vi.stubGlobal('fetch', createFetchMock(state));
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    window.history.replaceState({}, '', '/?ticket=osbt_valid_ticket');
    render(<App />);

    // Ticket exchanged and stripped from URL
    await waitFor(() => {
      expect(screen.getByTestId('sse-status-badge')).toHaveTextContent('SSE: Live');
    });
    expect(window.location.search).toBe('');
    expect(replaceSpy).toHaveBeenCalled();
    expect(
      state.calls.some(
        (c) =>
          c.path === '/v2/auth/session' &&
          (c.body as { ticket?: string } | undefined)?.ticket === 'osbt_valid_ticket',
      ),
    ).toBe(true);

    // Screen 1: Topology + Outbox flush
    await waitFor(() => {
      expect(screen.getByText('discord:channel:ch-alpha')).toBeInTheDocument();
    });
    expect(screen.getByText(/CLE MFA: 残 18 日/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '即時配送' }));
    await waitFor(() => {
      expect(state.calls.some((c) => c.path === '/v2/outbox/batch-pending-1/flush')).toBe(true);
    });

    // Screen 2: Dynamic SourceManifest rule builder, Dry-Run YAML & char budget meter, Write-Only Webhooks
    switchRadixTab(/2\. スマートルーティング/);
    await waitFor(() => {
      expect(screen.getByText(/Custom Plugin Source: Custom Priority \(traits\.customPriority\)/)).toBeInTheDocument();
    });
    expect(screen.getByText('whsec_****9a2f')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dry-Run を実行' }));
    await waitFor(() => {
      expect(screen.getByTestId('digest-char-meter')).toHaveTextContent('/ 3,600 target (hard 4,096)');
    });

    // Screen 3: Unified Settings, Masked Secrets & CLE MFA Browser Launch
    switchRadixTab(/3\. 設定・認証一元管理/);
    await waitFor(() => {
      expect(screen.getByTestId('secret-mask-bridge.token')).toHaveTextContent('br****7d11');
    });

    fireEvent.click(screen.getByRole('button', { name: '有頭ブラウザで MFA 再認証を起動' }));
    await waitFor(() => {
      expect(state.calls.some((c) => c.path === '/v2/auth/cle/launch')).toBe(true);
    });

    // Screen 4: Metrics, Audit Log & 1-click DLQ Replay
    switchRadixTab(/4\. 統計・監査ログ/);
    await waitFor(() => {
      expect(screen.getByText('batch-dlq-1')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '1クリック再送' }));
    await waitFor(() => {
      expect(state.calls.some((c) => c.path === '/v2/outbox/batch-dlq-1/replay')).toBe(true);
    });
  });

  it('renders Login Gate when unauthenticated and signs in with BRIDGE_TOKEN', async () => {
    const state: MockControlPlaneState = { authenticated: false, calls: [] };
    vi.stubGlobal('fetch', createFetchMock(state));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByLabelText('BRIDGE_TOKEN')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('BRIDGE_TOKEN'), {
      target: { value: 'valid-bridge-token' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'セッションを開始する' }));

    await waitFor(() => {
      expect(screen.getByTestId('sse-status-badge')).toHaveTextContent('SSE: Live');
    });
  });

  it('defaults Topology to Card List View on mobile viewports, opens detail sheet on tap, and navigates via bottom nav', async () => {
    const storageMap = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      writable: true,
      value: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, String(v));
        },
        removeItem: (k: string) => {
          storageMap.delete(k);
        },
        clear: () => {
          storageMap.clear();
        },
      },
    });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 767px'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    const state: MockControlPlaneState = { authenticated: true, calls: [] };
    vi.stubGlobal('fetch', createFetchMock(state));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('topology-card-list')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('topology-graph-view')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('topology-card-source:discord'));
    await waitFor(() => {
      expect(screen.getByTestId('topology-detail-sheet')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    fireEvent.click(screen.getByTestId('mobile-nav-metrics'));
    await waitFor(() => {
      expect(screen.getByTestId('mobile-audit-cards')).toBeInTheDocument();
    });
  });

  it('renders Passkey Login CTA first with collapsible BRIDGE_TOKEN fallback when passkeyAvailable is true', async () => {
    const state: MockControlPlaneState = {
      authenticated: false,
      calls: [],
      passkeySupportedHost: true,
      rpId: 'localhost',
      passkeyAvailable: true,
      passkeyCountForHost: 1,
    };
    vi.stubGlobal('fetch', createFetchMock(state));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('passkey-login-btn')).toBeInTheDocument();
    });
    expect(screen.queryByLabelText('BRIDGE_TOKEN')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('toggle-token-login-btn'));
    expect(screen.getByLabelText('BRIDGE_TOKEN')).toBeInTheDocument();
  });

  it('renders post-login Passkey setup banner on localhost and localhost switch banner on 127.0.0.1', async () => {
    window.localStorage.clear();
    const localhostState: MockControlPlaneState = {
      authenticated: true,
      calls: [],
      passkeySupportedHost: true,
      rpId: 'localhost',
      passkeyAvailable: false,
      passkeyCountForHost: 0,
    };
    vi.stubGlobal('fetch', createFetchMock(localhostState));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('passkey-setup-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('banner-create-passkey-btn')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('banner-dismiss-passkey-btn'));
    expect(screen.queryByTestId('passkey-setup-banner')).not.toBeInTheDocument();
    cleanup();

    window.localStorage.clear();
    const ipState: MockControlPlaneState = {
      authenticated: true,
      calls: [],
      passkeySupportedHost: false,
      rpId: null,
      passkeyAvailable: false,
      passkeyCountForHost: 0,
      suggestedLocalUrl: 'http://localhost:48731',
    };
    vi.stubGlobal('fetch', createFetchMock(ipState));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('passkey-localhost-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('banner-switch-localhost-btn')).toBeInTheDocument();
  });

  it('displays degraded (delayed) badge and connection status details when extension heartbeat is delayed', async () => {
    const baseFetch = createFetchMock({ authenticated: true, calls: [] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const u = new URL(rawUrl, 'http://localhost:48731');
        if (u.pathname === '/v2/topology') {
          const origRes = await baseFetch(input, init);
          const json = (await origRes.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              ...json,
              extension: {
                ...(json.extension as Record<string, unknown>),
                stage: 'gateway_ready',
                connectionStatus: 'degraded',
                connected: true,
                degraded: true,
                stale: false,
                degradedThresholdMs: 60_000,
                stalenessThresholdMs: 120_000,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return baseFetch(input, init);
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('gateway_ready (delayed)')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('topology-mode-cards'));
    fireEvent.click(screen.getByTestId('topology-card-source:discord'));
    await waitFor(() => {
      expect(screen.getByTestId('topology-detail-sheet')).toBeInTheDocument();
    });
    expect(screen.getByText('Connection Status')).toBeInTheDocument();
    expect(screen.getByText('degraded')).toBeInTheDocument();
  });

  it('filters unrelated bots by default on Screen 1, toggles excluded bots neutrally, and manages opt-in & rule warnings on Screen 2 (desktop & mobile)', async () => {
    const optInIds = new Set<string>(['Alpha Bot']);
    const baseFetch = createFetchMock({ authenticated: true, calls: [] });
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    const customFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(rawUrl, 'http://localhost:48731');
      const method = (init?.method ?? 'GET').toUpperCase();
      const parsedBody =
        typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: u.pathname, body: parsedBody });

      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'content-type': 'application/json' },
        });

      const optInMatch = /^\/v2\/webhooks\/([^/]+)\/opt-in$/.exec(u.pathname);
      if (optInMatch && method === 'PUT') {
        const botId = decodeURIComponent(optInMatch[1]!);
        if (parsedBody?.optedIn) optInIds.add(botId);
        else optInIds.delete(botId);
        return json({
          ok: true,
          botId,
          optedIn: Boolean(parsedBody?.optedIn),
          revisionId: 10,
          webhookOptIn: { explicit: true, optInBotIds: [...optInIds].sort() },
        });
      }

      if (u.pathname === '/v2/webhooks' && method === 'GET') {
        return json({
          ok: true,
          optIn: { explicit: true, optInBotIds: [...optInIds].sort() },
          webhooks: [
            {
              botId: 'Alpha Bot',
              webhookRef: 'Alpha Bot',
              optedIn: optInIds.has('Alpha Bot'),
              urlConfigured: true,
              maskedUrl: 'ht****ab',
              secretConfigured: true,
              maskedSecret: 'whsec_****1234',
              updatedAt: '2026-12-09T08:00:00.000Z',
              lastTestResult: null,
            },
            {
              botId: 'Dormant Bot',
              webhookRef: 'Dormant Bot',
              optedIn: optInIds.has('Dormant Bot'),
              urlConfigured: true,
              maskedUrl: 'ht****cd',
              secretConfigured: false,
              maskedSecret: null,
              updatedAt: '2026-12-09T07:00:00.000Z',
              lastTestResult: null,
            },
          ],
        });
      }

      if (u.pathname === '/v2/routing/rules' && method === 'GET') {
        return json({
          ok: true,
          revisionId: 5,
          routingTable: {
            version: 1,
            defaultAction: { type: 'store_only', reason: 'default' },
            rules: [
              {
                id: 'rule-warn',
                name: 'Unopted Target Rule',
                priority: 100,
                enabled: true,
                when: { op: 'eq', field: 'source', value: 'discord' },
                action: {
                  type: 'deliver',
                  targetBotId: 'Unrelated Bot',
                  webhookRef: 'Unrelated Bot',
                  debouncePolicy: { slidingWindowMs: 1800000, maxWaitMs: 5400000 },
                },
              },
            ],
          },
        });
      }

      if (u.pathname === '/v2/topology') {
        const origRes = await baseFetch(input, init);
        const origJson = (await origRes.json()) as Record<string, unknown>;
        return json({
          ...origJson,
          webhookOptIn: { explicit: true, optInBotIds: [...optInIds].sort() },
          nodes: [
            { id: 'router:smart', kind: 'router', label: 'Smart Router', status: 'active', meta: { rulesCount: 1 } },
            {
              id: 'bot:Alpha Bot',
              kind: 'bot',
              label: 'Alpha Bot',
              status: 'active',
              meta: { optedIn: optInIds.has('Alpha Bot'), orcaWebhookDetected: true, ruleReferenced: false, visibleByDefault: true },
            },
            {
              id: 'bot:Candidate Bot',
              kind: 'bot',
              label: 'Candidate Bot',
              status: 'active',
              meta: { optedIn: optInIds.has('Candidate Bot'), orcaWebhookDetected: true, ruleReferenced: false, visibleByDefault: true },
            },
            {
              id: 'bot:Unrelated Bot',
              kind: 'bot',
              label: 'Unrelated Bot',
              status: 'active',
              meta: { optedIn: optInIds.has('Unrelated Bot'), orcaWebhookDetected: false, ruleReferenced: false, visibleByDefault: optInIds.has('Unrelated Bot') },
            },
            {
              id: 'bot:Dormant Bot',
              kind: 'bot',
              label: 'Dormant Bot',
              status: 'opted_out',
              meta: { optedIn: optInIds.has('Dormant Bot'), vaultWebhookConfigured: true, orcaWebhookDetected: false, ruleReferenced: false, visibleByDefault: optInIds.has('Dormant Bot') },
            },
          ],
          warnings: optInIds.has('Candidate Bot')
            ? []
            : [{ code: 'orca_webhook_bot_not_opted_in', severity: 'warning', message: 'Candidate Bot has Orca webhook', entityId: 'Candidate Bot' }],
          orca: {
            available: true,
            bots: [
              { name: 'Alpha Bot', status: 'active' },
              { name: 'Candidate Bot', status: 'active' },
              { name: 'Unrelated Bot', status: 'active' },
            ],
            automations: [
              { id: 'auto-cand', bot: 'Candidate Bot', enabled: true, triggerType: 'webhook' },
            ],
            webhooksByBot: {
              'Alpha Bot': [{ id: 'wh-a', bot: 'Alpha Bot', enabled: true }],
              'Candidate Bot': [{ id: 'wh-c', bot: 'Candidate Bot', enabled: true }],
            },
            toolsByBot: {},
          },
          mcpClients: [],
        });
      }

      return baseFetch(input, init);
    });

    vi.stubGlobal('fetch', customFetch);
    render(<App />);

    // Desktop Screen 1: Alpha Bot and Candidate Bot shown; Unrelated Bot & Dormant Bot hidden by default
    await waitFor(() => {
      expect(screen.getByText('Alpha Bot')).toBeInTheDocument();
    });
    expect(screen.getByText('Candidate Bot')).toBeInTheDocument();
    expect(screen.queryByText('Unrelated Bot')).not.toBeInTheDocument();
    expect(screen.queryByText('Dormant Bot')).not.toBeInTheDocument();
    expect(screen.getByTestId('toggle-excluded-bots')).toBeInTheDocument();

    // Toggle "対象外 Bot も表示" ON -> Unrelated Bot & Dormant Bot appear neutrally
    fireEvent.click(screen.getByTestId('toggle-excluded-bots'));
    await waitFor(() => {
      expect(screen.getByText('Unrelated Bot')).toBeInTheDocument();
    });
    expect(screen.getByText('Dormant Bot')).toBeInTheDocument();
    expect(screen.getAllByText('Webhook 対象外').length).toBeGreaterThanOrEqual(1);

    // Switch to Screen 2: check opt-in management UI & rule warning
    switchRadixTab(/2\. スマートルーティング/);
    await waitFor(() => {
      expect(screen.getByTestId('rule-unopted-warning-rule-warn')).toBeInTheDocument();
    });
    expect(screen.getByText('Orca で Webhook 検出（オプトイン候補）')).toBeInTheDocument();
    expect(screen.getByText('Vault 残存 (OFF)')).toBeInTheDocument();
    expect(screen.getByTestId('webhook-optin-switch-Alpha Bot')).toHaveAttribute('data-state', 'checked');
    expect(screen.getByTestId('webhook-optin-switch-Candidate Bot')).toHaveAttribute('data-state', 'unchecked');

    // Toggle Candidate Bot opt-in ON from Screen 2
    fireEvent.click(screen.getByTestId('webhook-optin-switch-Candidate Bot'));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'PUT' &&
            c.path === '/v2/webhooks/Candidate%20Bot/opt-in' &&
            (c.body as { optedIn?: boolean } | undefined)?.optedIn === true,
        ),
      ).toBe(true);
    });

    cleanup();
    window.history.replaceState({}, '', '/');

    // Mobile viewport check: Card List View default, toggle reveals excluded card, Detail Sheet 1-click opt-in
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 767px'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('topology-card-list')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('topology-card-bot:Unrelated Bot')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('toggle-excluded-bots'));
    await waitFor(() => {
      expect(screen.getByTestId('topology-card-bot:Unrelated Bot')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('topology-card-bot:Unrelated Bot'));
    await waitFor(() => {
      expect(screen.getByTestId('sheet-opt-in-bot-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('sheet-opt-in-bot-btn'));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'PUT' &&
            c.path === '/v2/webhooks/Unrelated%20Bot/opt-in' &&
            (c.body as { optedIn?: boolean } | undefined)?.optedIn === true,
        ),
      ).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    fireEvent.click(screen.getByTestId('mobile-nav-routing'));
    await waitFor(() => {
      expect(screen.getByTestId('webhook-bot-card-Alpha Bot')).toBeInTheDocument();
    });
  });

  it('preserves commas in RuleNodeEditor "in" inputs, converts values on operator change, and exposes rule diagnostics + webhookRef controls', async () => {
    const state: MockControlPlaneState = { authenticated: true, calls: [] };
    const baseFetch = createFetchMock(state);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const u = new URL(rawUrl, 'http://localhost:48731');
        if (u.pathname === '/v2/routing/rules' && init?.method === 'PUT') {
          const parsedBody = init.body ? (JSON.parse(String(init.body)) as { routingTable?: unknown }) : {};
          await baseFetch(input, init);
          return new Response(
            JSON.stringify({ ok: true, revisionId: 6, routingTable: parsedBody.routingTable }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.pathname === '/v2/routing/rules' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              ok: true,
              revisionId: 5,
              routingTable: {
                version: 1,
                defaultAction: { type: 'store_only', reason: 'default' },
                rules: [
                  {
                    id: 'legacy-gchat',
                    name: 'Google Chat Directs',
                    priority: 40,
                    enabled: true,
                    when: {
                      op: 'all',
                      rules: [{ op: 'eq', field: 'source', value: 'google_chat' }],
                    },
                    action: {
                      type: 'deliver',
                      targetBotId: 'inbox-router',
                      webhookRef: 'google_chat',
                    },
                  },
                  {
                    id: 'gdg-gchat',
                    name: 'Google Chat (GDG)',
                    priority: 30,
                    enabled: true,
                    when: {
                      op: 'all',
                      rules: [
                        { op: 'eq', field: 'source', value: 'google_chat' },
                        { op: 'in', field: 'containers.id', value: ['AAAAFxuU5bE'] },
                        { op: 'eq', field: 'signals', value: 'direct_message, direct_mention' },
                      ],
                    },
                    action: {
                      type: 'deliver',
                      targetBotId: 'community-bot',
                      webhookRef: 'community-bot',
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return baseFetch(input, init);
      }),
    );

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /2\. スマートルーティング/ })).toBeInTheDocument();
    });
    switchRadixTab(/2\. スマートルーティング/);

    await waitFor(() => {
      expect(screen.getByDisplayValue('Google Chat (GDG)')).toBeInTheDocument();
    });

    // Shows missing webhookRef warning for "google_chat", comma warning, and shadowing warning
    expect(screen.getByText(/配列 \(in\) に変換/)).toBeInTheDocument();
    expect(screen.getByText(/優先度の高いルール「Google Chat Directs \(P40\)」が先に一致/)).toBeInTheDocument();
    expect(screen.getAllByLabelText('Webhook Ref').length).toBeGreaterThanOrEqual(2);

    // Click 1-click "配列 (in) に変換" and verify comma-separated typing works without losing trailing comma
    fireEvent.click(screen.getByRole('button', { name: '配列 (in) に変換' }));
    const valueInputs = screen.getAllByLabelText('Predicate value') as HTMLInputElement[];
    const signalsInput = valueInputs.find((el) => el.value.includes('direct_message'));
    expect(signalsInput).toBeDefined();
    fireEvent.change(signalsInput!, { target: { value: 'direct_message, direct_mention, ' } });
    expect(signalsInput!.value).toBe('direct_message, direct_mention, ');

    // Save rules and confirm normalized array was persisted
    fireEvent.click(screen.getByRole('button', { name: /変更を保存/ }));
    await waitFor(() => {
      expect(state.calls.some((c) => c.path === '/v2/routing/rules' && c.method === 'PUT')).toBe(true);
    });
    const saveCall = state.calls.find((c) => c.path === '/v2/routing/rules' && c.method === 'PUT');
    const savedRules = ((saveCall?.body as { routingTable: { rules: Array<{ id: string; when: { rules: Array<{ field: string; op: string; value: unknown }> } }> } }).routingTable.rules);
    const gdgRule = savedRules.find((r) => r.id === 'gdg-gchat');
    const sigPred = gdgRule?.when.rules.find((p) => p.field === 'signals');
    expect(sigPred?.op).toBe('in');
    expect(sigPred?.value).toEqual(['direct_message', 'direct_mention']);
  });

  it('renders dynamic botDirectory display names for UUID bots, preserves 1 Bot : N Webhooks refs, and filters MetricsAudit by resolved name', async () => {
    window.history.replaceState({}, '', '/');
    const GDG_UUID = '362cad72-ac57-42d3-bd53-d01a9f174e80';
    const OSAKA_UUID = '88013dff-a4ab-47d6-868a-5f48c540d483';
    const botDirectory = {
      [GDG_UUID]: {
        botId: GDG_UUID,
        currentName: 'Google Developer Groups',
        lastKnownName: 'Google Developer Groups',
        aliases: ['GDGoC Osaka'],
        status: 'active',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      [OSAKA_UUID]: {
        botId: OSAKA_UUID,
        currentName: '大阪大学',
        lastKnownName: '大阪大学',
        aliases: ['Osaka Univ'],
        status: 'active',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
    };

    const state: MockControlPlaneState = { authenticated: true, calls: [] };
    const baseFetch = createFetchMock(state);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const u = new URL(rawUrl, 'http://localhost:48731');
        if (u.pathname === '/v2/topology') {
          const baseRes = await baseFetch(input, init);
          const baseJson = (await baseRes.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              ...baseJson,
              botDirectory,
              orca: {
                available: true,
                bots: [
                  { id: GDG_UUID, name: 'Google Developer Groups', status: 'active' },
                  { id: OSAKA_UUID, name: '大阪大学', status: 'active' },
                ],
                automations: [],
                webhooksByBot: {},
                toolsByBot: {},
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.pathname === '/v2/webhooks' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              ok: true,
              botDirectory,
              webhooks: [
                {
                  webhookRef: 'wh_gdg_dc',
                  botId: GDG_UUID,
                  botDisplayName: 'Google Developer Groups',
                  label: 'Discord Hook',
                  urlConfigured: true,
                  urlMasked: 'http://127.0.0.1:18789/hooks/wh_g***',
                  signingSecretConfigured: true,
                  signingSecretMasked: 'whsec_***',
                  referencedByRules: ['rule-gdg'],
                  referencedByBots: [GDG_UUID],
                },
                {
                  webhookRef: 'wh_gdg_gc',
                  botId: GDG_UUID,
                  botDisplayName: 'Google Developer Groups',
                  label: 'GChat Hook',
                  urlConfigured: true,
                  urlMasked: 'http://127.0.0.1:18789/hooks/wh_c***',
                  signingSecretConfigured: false,
                  signingSecretMasked: null,
                  referencedByRules: [],
                  referencedByBots: [],
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.pathname === '/v2/routing/rules' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              ok: true,
              revisionId: 10,
              botDirectory,
              routingTable: {
                version: 1,
                defaultAction: { type: 'store_only', reason: 'default' },
                rules: [
                  {
                    id: 'rule-gdg',
                    name: 'GDG Renamed Rule',
                    priority: 50,
                    enabled: true,
                    when: { op: 'all', rules: [{ op: 'eq', field: 'source', value: 'discord' }] },
                    action: {
                      type: 'deliver',
                      targetBotId: GDG_UUID,
                      webhookRef: 'wh_gdg_dc',
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.pathname === '/v2/audit-events') {
          return new Response(
            JSON.stringify({
              ok: true,
              botDirectory,
              events: [
                {
                  eventId: 'ev-uuid-1',
                  batchId: 'b-uuid-1',
                  source: 'discord',
                  conversationKey: 'discord:channel:c1',
                  targetBotId: GDG_UUID,
                  eventType: 'webhook_sent',
                  status: 'ok',
                  latencyMs: 12,
                  detail: {},
                  createdAt: '2026-12-10T00:00:00.000Z',
                },
                {
                  eventId: 'ev-uuid-2',
                  batchId: 'b-uuid-2',
                  source: 'cle',
                  conversationKey: 'cle:course:c2',
                  targetBotId: OSAKA_UUID,
                  eventType: 'webhook_sent',
                  status: 'ok',
                  latencyMs: 15,
                  detail: {},
                  createdAt: '2026-12-10T00:01:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.pathname === '/v2/outbox') {
          return new Response(
            JSON.stringify({
              ok: true,
              botDirectory,
              batches: [],
              counts: { pending: 0, delivering: 0, delivered: 1, dead_letter: 0, canceled: 0 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.pathname === '/v2/metrics') {
          return new Response(
            JSON.stringify({
              ok: true,
              botDirectory,
              metrics: [
                {
                  bucketHour: '2026-12-10T00',
                  pipeline: 'cle',
                  metric: 'delivered',
                  targetBotId: OSAKA_UUID,
                  count: 7,
                  sumLatencyMs: 70,
                },
              ],
              summary: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return baseFetch(input, init);
      }),
    );

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /2\. スマートルーティング/ })).toBeInTheDocument();
    });
    switchRadixTab(/2\. スマートルーティング/);

    await waitFor(() => {
      expect(screen.getByDisplayValue('GDG Renamed Rule')).toBeInTheDocument();
    });

    // Rule shows targetBotId UUID in select with dynamically resolved display name option AND preserves webhookRef 'wh_gdg_dc'
    const botSelect = screen.getByLabelText('Target Bot') as HTMLSelectElement;
    expect(botSelect.value).toBe(GDG_UUID);
    expect(screen.getAllByText(/Google Developer Groups/).length).toBeGreaterThanOrEqual(1);
    const refSelect = screen.getByLabelText('Webhook Ref') as HTMLSelectElement;
    expect(refSelect.value).toBe('wh_gdg_dc');

    // Navigating to Metrics & Audit resolves UUIDs to dynamic names ('Google Developer Groups', '大阪大学')
    switchRadixTab(/4\. 統計・監査ログ/);
    await waitFor(() => {
      expect(screen.getAllByText('Google Developer Groups').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getAllByText('大阪大学').length).toBeGreaterThanOrEqual(1);

    // Search input matches resolved Bot display name
    const searchInput = screen.getByPlaceholderText('Search logs...');
    fireEvent.change(searchInput, { target: { value: 'Google Developer' } });
    expect(screen.getAllByText('Google Developer Groups').length).toBeGreaterThanOrEqual(1);
    expect(state.calls.length).toBeGreaterThan(0);
  });
});
