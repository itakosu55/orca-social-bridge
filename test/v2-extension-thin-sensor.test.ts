import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialSnapshot, type PassiveCdpSnapshot } from '@orca-social-bridge/adapter-discord-cdp';
import {
  createBridgeServer,
  DEFAULT_EXTENSION_DEGRADED_MS,
  DEFAULT_EXTENSION_STALENESS_MS,
  DiscordV2Adapter,
  ExtensionHeartbeatTracker,
  loadBridgeConfig,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';
import {
  createDefaultAutoAttachSettings,
  createDefaultBridgeSettings,
  postExtensionHeartbeat,
  requestConsoleAuthTicket,
  type BridgeClientSettings,
} from '@orca-social-bridge/extension-core';
import {
  deriveSensorHeartbeatPayload,
  ensureHeartbeatAlarm,
  HEARTBEAT_ALARM_NAME,
  HEARTBEAT_ALARM_PERIOD_MINUTES,
  HEARTBEAT_INTERVAL_MS,
  SensorHeartbeatScheduler,
} from '../apps/browser-extension/src/shared/heartbeat.js';
import {
  buildWebConsoleUrl,
  openWebConsoleWithTicket,
} from '../apps/browser-extension/src/shared/console-launcher.js';

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v2-ext-thin-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string, overrides: Partial<BridgeDaemonConfig> = {}): BridgeDaemonConfig {
  return {
    ...loadBridgeConfig(
      {
        PORT: '0',
        BRIDGE_TOKEN: 'thin-sensor-test-token-9999',
        DRY_RUN: 'true',
        DB_FILE: join(dir, 'bridge.sqlite'),
        SECRETS_FILE: join(dir, 'secrets.json'),
        EXTENSION_HEARTBEAT_STALENESS_MS: '3000',
      },
      { envFile: '__nonexistent__.env', cwd: dir },
    ),
    ...overrides,
  };
}

class MutableClock {
  constructor(public currentMs: number) {}
  nowMs(): number {
    return this.currentMs;
  }
}

afterEach(async () => {
  vi.useRealTimers();
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 4 Extension Thin Sensor: 4-Stage Heartbeat Derivation & 15s Scheduler', () => {
  it('derives no_target_tab -> cdp_detached (with detach reasons) -> gateway_ready deterministically', () => {
    const baseSession = createInitialSnapshot();

    // 1. no_target_tab when no Discord tab exists
    const noTab = deriveSensorHeartbeatPayload({
      extensionVersion: '0.1.0',
      session: baseSession,
      tabs: [{ id: 1, url: 'https://example.com', active: true }],
      autoAttachSettings: createDefaultAutoAttachSettings(),
      autoAttachSuppressed: false,
      sentEventsCount: 0,
      queueDepth: 0,
      lastCdpFrameAt: null,
      lastError: null,
    });
    expect(noTab.stage).toBe('no_target_tab');
    expect(noTab.detachReason).toBeNull();
    expect(noTab.payload.tabs).toEqual([]);
    expect(noTab.payload.targetTabCount).toBe(0);

    // 2. cdp_detached with canceled_by_user
    const canceledSession: PassiveCdpSnapshot = {
      ...createInitialSnapshot(),
      status: 'idle',
      lastDetach: { reason: 'canceled_by_user', at: '2026-12-09T10:00:00.000Z' },
    };
    const canceled = deriveSensorHeartbeatPayload({
      extensionVersion: '0.1.0',
      session: canceledSession,
      tabs: [{ id: 42, url: 'https://discord.com/channels/100/200?foo=secret', active: true }],
      autoAttachSettings: createDefaultAutoAttachSettings(),
      autoAttachSuppressed: true,
      sentEventsCount: 3,
      queueDepth: 1,
      lastCdpFrameAt: null,
      lastError: null,
    });
    expect(canceled.stage).toBe('cdp_detached');
    expect(canceled.detachReason).toBe('canceled_by_user');
    expect(canceled.payload.tabs).toEqual([
      {
        tabId: 42,
        url: 'https://discord.com/channels/100/200',
        cdpAttached: false,
        gatewayReady: false,
        guildCount: 0,
      },
    ]);
    expect(canceled.payload.sentEventsCount).toBe(3);
    expect(canceled.payload.queueDepth).toBe(1);

    // 3. cdp_detached with manual_detach & auto_attach_disabled
    const manualDetached = deriveSensorHeartbeatPayload({
      extensionVersion: '0.1.0',
      session: {
        ...createInitialSnapshot(),
        status: 'idle',
        lastDetach: { reason: 'user_requested', at: '2026-12-09T10:01:00.000Z' },
      },
      tabs: [{ id: 42, url: 'https://discord.com/channels/@me', active: true }],
      autoAttachSettings: createDefaultAutoAttachSettings(),
      autoAttachSuppressed: true,
      sentEventsCount: 0,
      queueDepth: 0,
      lastCdpFrameAt: null,
      lastError: null,
    });
    expect(manualDetached.stage).toBe('cdp_detached');
    expect(manualDetached.detachReason).toBe('manual_detach');

    const autoAttachDisabled = deriveSensorHeartbeatPayload({
      extensionVersion: '0.1.0',
      session: createInitialSnapshot(),
      tabs: [{ id: 42, url: 'https://discord.com/channels/@me', active: true }],
      autoAttachSettings: { autoAttach: false, autoReloadOnAttach: true },
      autoAttachSuppressed: false,
      sentEventsCount: 0,
      queueDepth: 0,
      lastCdpFrameAt: null,
      lastError: null,
    });
    expect(autoAttachDisabled.stage).toBe('cdp_detached');
    expect(autoAttachDisabled.detachReason).toBe('auto_attach_disabled');

    // 4. Attached but awaiting gateway socket -> cdp_detached with awaiting_gateway
    const attachedAwaiting: PassiveCdpSnapshot = {
      ...createInitialSnapshot(),
      status: 'attached',
      attachedTab: { id: 42, title: 'Discord', url: 'https://discord.com/channels/@me' },
    };
    const awaiting = deriveSensorHeartbeatPayload({
      extensionVersion: '0.1.0',
      session: attachedAwaiting,
      tabs: [{ id: 42, url: 'https://discord.com/channels/@me', active: true }],
      autoAttachSettings: createDefaultAutoAttachSettings(),
      autoAttachSuppressed: false,
      sentEventsCount: 0,
      queueDepth: 0,
      lastCdpFrameAt: null,
      lastError: null,
    });
    expect(awaiting.stage).toBe('cdp_detached');
    expect(awaiting.detachReason).toBe('awaiting_gateway');
    expect(awaiting.payload.attachedTabId).toBe(42);

    // 5. Attached + open Gateway socket -> gateway_ready
    const readySession: PassiveCdpSnapshot = {
      ...attachedAwaiting,
      selfUserId: 'user-self-1',
      guilds: { '100': { id: '100', name: 'Sample Guild' } },
      sockets: [
        {
          requestId: 'req-1',
          url: 'wss://gateway.discord.gg/',
          isDiscordGateway: true,
          isLocalMock: false,
          encoding: 'json',
          compression: 'zlib-stream',
          state: 'open',
          frameCount: 5,
          lastEvent: 'READY',
          note: null,
          createdAt: '2026-12-09T10:02:00.000Z',
        },
      ],
    };
    const ready = deriveSensorHeartbeatPayload({
      extensionVersion: '0.1.0',
      session: readySession,
      tabs: [{ id: 42, url: 'https://discord.com/channels/@me', active: true }],
      autoAttachSettings: createDefaultAutoAttachSettings(),
      autoAttachSuppressed: false,
      sentEventsCount: 12,
      queueDepth: 0,
      lastCdpFrameAt: '2026-12-09T10:02:05.000Z',
      lastError: null,
      reason: 'gateway_ready',
    });
    expect(ready.stage).toBe('gateway_ready');
    expect(ready.detachReason).toBeNull();
    expect(ready.payload.tabs[0]).toMatchObject({
      tabId: 42,
      cdpAttached: true,
      gatewayReady: true,
      guildCount: 1,
    });
    expect(ready.payload.lastCdpFrameAt).toBe('2026-12-09T10:02:05.000Z');
    expect(ready.payload.reason).toBe('gateway_ready');

    // 6. Socket closes -> transitions cleanly back to cdp_detached without flapping
    const wsClosedSession: PassiveCdpSnapshot = {
      ...readySession,
      sockets: [{ ...readySession.sockets[0]!, state: 'closed' }],
    };
    const closed = deriveSensorHeartbeatPayload({
      extensionVersion: '0.1.0',
      session: wsClosedSession,
      tabs: [{ id: 42, url: 'https://discord.com/channels/@me', active: true }],
      autoAttachSettings: createDefaultAutoAttachSettings(),
      autoAttachSuppressed: false,
      sentEventsCount: 12,
      queueDepth: 0,
      lastCdpFrameAt: '2026-12-09T10:02:05.000Z',
      lastError: null,
    });
    expect(closed.stage).toBe('cdp_detached');
  });

  it('emits immediate + 15s periodic heartbeats, registers MV3 alarm, and handles offline daemon safely', async () => {
    vi.useFakeTimers();
    const sentReasons: Array<string | null | undefined> = [];
    const registerAlarm = vi.fn();
    let failNext = false;

    const scheduler = new SensorHeartbeatScheduler({
      intervalMs: HEARTBEAT_INTERVAL_MS,
      isEnabledAndConfigured: () => true,
      buildHeartbeat: async (reason) =>
        deriveSensorHeartbeatPayload({
          extensionVersion: '0.1.0',
          session: createInitialSnapshot(),
          tabs: [],
          autoAttachSettings: createDefaultAutoAttachSettings(),
          autoAttachSuppressed: false,
          sentEventsCount: 0,
          queueDepth: 0,
          lastCdpFrameAt: null,
          lastError: null,
          reason,
        }),
      sendHeartbeat: async (payload) => {
        sentReasons.push(payload.reason);
        if (failNext) {
          return { ok: false, kind: 'unreachable', error: 'daemon_offline' };
        }
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            status: {
              stage: 'no_target_tab',
              connected: true,
              stale: false,
              lastHeartbeatAt: '2026-12-09T10:00:00.000Z',
            },
          },
        };
      },
      registerAlarm,
    });

    expect(HEARTBEAT_INTERVAL_MS).toBe(15_000);
    expect(HEARTBEAT_ALARM_NAME).toBe('orca-social-bridge-heartbeat');

    scheduler.start();
    expect(registerAlarm).toHaveBeenCalledTimes(1);

    // Immediate transition trigger
    const v1 = await scheduler.triggerNow('on_startup');
    expect(v1.daemonReachable).toBe(true);
    expect(sentReasons).toEqual(['on_startup']);

    // Advance 15 seconds -> periodic heartbeat fires
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sentReasons).toEqual(['on_startup', 'periodic_15s']);

    // Offline daemon does not throw and records error cleanly
    failNext = true;
    await vi.advanceTimersByTimeAsync(15_000);
    const v3 = scheduler.getView();
    expect(v3.daemonReachable).toBe(false);
    expect(v3.lastHeartbeatError).toBe('daemon_offline');

    scheduler.stop();
  });

  it('invokes setIntervalFn/clearIntervalFn without binding `this` to the scheduler (ServiceWorkerGlobalScope Illegal invocation guard)', async () => {
    const strictSetInterval = function (
      this: unknown,
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation');
      }
      return globalThis.setInterval(fn, ms);
    } as typeof setInterval;

    const strictClearInterval = function (this: unknown, id: ReturnType<typeof setInterval>) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation');
      }
      globalThis.clearInterval(id);
    } as typeof clearInterval;

    const scheduler = new SensorHeartbeatScheduler({
      intervalMs: 15_000,
      setIntervalFn: strictSetInterval,
      clearIntervalFn: strictClearInterval,
      isEnabledAndConfigured: () => false,
      buildHeartbeat: async (reason) =>
        deriveSensorHeartbeatPayload({
          extensionVersion: '0.1.0',
          session: createInitialSnapshot(),
          tabs: [],
          autoAttachSettings: createDefaultAutoAttachSettings(),
          autoAttachSuppressed: false,
          sentEventsCount: 0,
          queueDepth: 0,
          lastCdpFrameAt: null,
          lastError: null,
          reason,
        }),
      sendHeartbeat: async () => ({
        ok: false,
        kind: 'missing_token',
        error: 'missing',
      }),
    });

    scheduler.start();
    scheduler.stop();
    await scheduler.ensureStarted();
    scheduler.stop();
  });

  it('registers MV3 chrome.alarms idempotently without resetting active alarms and coalesces maybeTriggerIfDue', async () => {
    // 1. ensureHeartbeatAlarm avoids resetting an existing valid alarm on SW wake/onAlarm
    const createCalls: Array<{ name: string; alarmInfo: { delayInMinutes?: number; periodInMinutes?: number } }> = [];
    let storedAlarm: { name: string; scheduledTime: number; periodInMinutes?: number } | undefined;
    const nowMs = 1_700_000_000_000;

    const alarmsApi = {
      async get(name: string) {
        return storedAlarm?.name === name ? storedAlarm : undefined;
      },
      async create(name: string, alarmInfo: { delayInMinutes?: number; periodInMinutes?: number }) {
        createCalls.push({ name, alarmInfo });
        storedAlarm = {
          name,
          scheduledTime: nowMs + (alarmInfo.delayInMinutes ?? 0.5) * 60_000,
          periodInMinutes: alarmInfo.periodInMinutes,
        };
      },
    };

    const first = await ensureHeartbeatAlarm(alarmsApi, { nowMs });
    expect(first).toEqual({ ok: true, created: true });
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toEqual({
      name: HEARTBEAT_ALARM_NAME,
      alarmInfo: {
        delayInMinutes: HEARTBEAT_ALARM_PERIOD_MINUTES,
        periodInMinutes: HEARTBEAT_ALARM_PERIOD_MINUTES,
      },
    });

    // Subsequent SW wake or onAlarm does NOT recreate/reset active alarm
    const second = await ensureHeartbeatAlarm(alarmsApi, { nowMs: nowMs + 10_000 });
    expect(second).toEqual({ ok: true, created: false });
    expect(createCalls).toHaveLength(1);

    // Stale alarm from OS sleep/hibernate IS recreated
    storedAlarm = {
      name: HEARTBEAT_ALARM_NAME,
      scheduledTime: nowMs - 180_000,
      periodInMinutes: HEARTBEAT_ALARM_PERIOD_MINUTES,
    };
    const third = await ensureHeartbeatAlarm(alarmsApi, { nowMs });
    expect(third).toEqual({ ok: true, created: true });
    expect(createCalls).toHaveLength(2);

    // Missing alarms permission returns clean diagnostic reason
    const unavailable = await ensureHeartbeatAlarm(undefined);
    expect(unavailable).toEqual({ ok: false, reason: 'alarms_unavailable' });

    // 2. maybeTriggerIfDue enforces minIntervalMs while ensuring scheduler/alarm started
    const clock = new MutableClock(1_000_000);
    const reasons: string[] = [];
    let alarmRegisteredCount = 0;
    const scheduler = new SensorHeartbeatScheduler({
      intervalMs: 15_000,
      nowMs: () => clock.nowMs(),
      isEnabledAndConfigured: () => true,
      registerAlarm: async () => {
        alarmRegisteredCount += 1;
      },
      buildHeartbeat: async (reason) =>
        deriveSensorHeartbeatPayload({
          extensionVersion: '0.1.0',
          session: createInitialSnapshot(),
          tabs: [],
          autoAttachSettings: createDefaultAutoAttachSettings(),
          autoAttachSuppressed: false,
          sentEventsCount: 0,
          queueDepth: 0,
          lastCdpFrameAt: null,
          lastError: null,
          reason,
        }),
      sendHeartbeat: async (payload) => {
        reasons.push(payload.reason ?? '');
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            status: {
              stage: 'no_target_tab',
              connected: true,
              stale: false,
              lastHeartbeatAt: '2026-12-09T10:00:00.000Z',
            },
          },
        };
      },
    });

    await scheduler.ensureStarted();
    expect(alarmRegisteredCount).toBe(1);

    // Subsequent ensureStarted() re-checks alarm registration (alarmRegisterPromise was cleared)
    await scheduler.ensureStarted();
    expect(alarmRegisteredCount).toBe(2);

    // Frequent start() calls within intervalMs are debounced to avoid spamming alarms.get
    scheduler.start();
    expect(alarmRegisteredCount).toBe(2);
    clock.currentMs += 16_000;
    scheduler.start();
    await Promise.resolve();
    expect(alarmRegisteredCount).toBe(3);

    await scheduler.triggerNow('sw_init');
    expect(reasons).toEqual(['sw_init']);

    // Activity within 15s is skipped
    clock.currentMs += 10_000;
    const skipped = await scheduler.maybeTriggerIfDue('cdp_activity');
    expect(skipped).toBeNull();
    expect(reasons).toEqual(['sw_init']);

    // Activity past 15s fires cdp_activity
    clock.currentMs += 6_000;
    const triggered = await scheduler.maybeTriggerIfDue('cdp_activity');
    expect(triggered?.daemonReachable).toBe(true);
    expect(reasons).toEqual(['sw_init', 'cdp_activity']);

    scheduler.stop();
  });

  it('aligns Daemon default staleness (120s) and degraded (60s) thresholds with MV3 30s alarm jitter', () => {
    expect(DEFAULT_EXTENSION_DEGRADED_MS).toBe(60_000);
    expect(DEFAULT_EXTENSION_STALENESS_MS).toBe(120_000);

    const clock = new MutableClock(Date.parse('2026-12-09T10:00:00.000Z'));
    const tracker = new ExtensionHeartbeatTracker({ nowMs: () => clock.nowMs() });
    const adapter = new DiscordV2Adapter({ heartbeatTracker: tracker });

    // Before first heartbeat -> disconnected
    expect(tracker.getStatus()).toMatchObject({
      stage: 'disconnected',
      connectionStatus: 'disconnected',
      connected: false,
      degraded: false,
      stale: true,
    });

    tracker.recordHeartbeat({
      extensionVersion: '0.1.0',
      autoAttachEnabled: true,
      tabs: [{ tabId: 1, url: 'https://discord.com/channels/@me', cdpAttached: true, gatewayReady: true, guildCount: 1 }],
      decodeErrors: 0,
      queueDepth: 0,
      reason: 'alarm',
    });

    // At +45s (typical 30s MV3 alarm + jitter), extension stays connected (NOT false disconnected)
    clock.currentMs += 45_000;
    expect(tracker.getStatus()).toMatchObject({
      stage: 'gateway_ready',
      connectionStatus: 'connected',
      connected: true,
      degraded: false,
      stale: false,
    });
    expect(tracker.checkStaleTransition()).toBeNull();
    expect(adapter.getHealth().status).toBe('healthy');

    // At +75s (exceeds 60s degraded threshold, within 120s staleness threshold) -> degraded transition once
    clock.currentMs += 30_000;
    const degradedTransition = tracker.checkStaleTransition();
    expect(degradedTransition).toMatchObject({
      stage: 'gateway_ready',
      connectionStatus: 'degraded',
      connected: true,
      degraded: true,
      stale: false,
    });
    expect(tracker.checkStaleTransition()).toBeNull();
    expect(adapter.getHealth()).toMatchObject({
      status: 'degraded',
      lastError: 'extension_heartbeat_delayed',
    });

    // Delayed alarm recovers back to connected
    tracker.recordHeartbeat({
      extensionVersion: '0.1.0',
      autoAttachEnabled: true,
      tabs: [{ tabId: 1, url: 'https://discord.com/channels/@me', cdpAttached: true, gatewayReady: true, guildCount: 1 }],
      decodeErrors: 0,
      queueDepth: 0,
      reason: 'alarm',
    });
    expect(tracker.getStatus()).toMatchObject({
      stage: 'gateway_ready',
      connectionStatus: 'connected',
      connected: true,
      degraded: false,
      stale: false,
    });

    // Exceeds 120s staleness threshold -> disconnected transition once
    clock.currentMs += 125_000;
    const staleTransition = tracker.checkStaleTransition();
    expect(staleTransition).toMatchObject({
      stage: 'disconnected',
      connectionStatus: 'disconnected',
      connected: false,
      degraded: false,
      stale: true,
    });
    expect(tracker.checkStaleTransition()).toBeNull();
    expect(adapter.getHealth()).toMatchObject({
      status: 'degraded',
      lastError: 'extension_disconnected',
    });
  });
});

describe('Phase 4 Extension Thin Sensor: 1-Click Web Console Launcher & Deep-Link URLs', () => {
  it('mints one-time ticket and builds deep-link URLs with safe offline/no-token fallback', async () => {
    expect(buildWebConsoleUrl('http://127.0.0.1:48731/', 'routing', 'osbt_abc')).toBe(
      'http://localhost:48731/routing?ticket=osbt_abc',
    );
    expect(buildWebConsoleUrl('http://127.0.0.1:48731', 'config')).toBe(
      'http://localhost:48731/config',
    );
    expect(buildWebConsoleUrl('https://evil.example.com', 'metrics')).toBe(
      'http://localhost:48731/metrics',
    );

    const createdUrls: string[] = [];
    const focusedWindows: number[] = [];

    // 1. Token configured & ticket minted (API talks to 127.0.0.1, browser tab opens on localhost)
    const okRes = await openWebConsoleWithTicket({
      settings: { enabled: true, bridgeUrl: 'http://127.0.0.1:49000', token: 'tok-123' },
      view: 'routing',
      requestTicket: async () => ({
        ok: true,
        httpStatus: 200,
        data: { ok: true, ticket: 'osbt_ticket_1', expiresAt: '2026-12-09T11:00:00.000Z' },
      }),
      createTab: async (props) => {
        createdUrls.push(props.url);
        return { id: 10, windowId: 2 };
      },
      focusWindow: async (wid) => {
        focusedWindows.push(wid);
      },
    });
    expect(okRes).toMatchObject({
      ok: true,
      url: 'http://localhost:49000/routing?ticket=osbt_ticket_1',
      tabId: 10,
      authenticatedWithTicket: true,
    });
    expect(focusedWindows).toEqual([2]);

    // 2. Daemon offline -> falls back cleanly to URL without ticket
    const fallbackOffline = await openWebConsoleWithTicket({
      settings: { enabled: true, bridgeUrl: 'http://127.0.0.1:49000', token: 'tok-123' },
      view: 'config',
      requestTicket: async () => ({
        ok: false,
        kind: 'unreachable',
        error: 'offline',
      }),
      createTab: async (props) => {
        createdUrls.push(props.url);
        return { id: 11 };
      },
    });
    expect(fallbackOffline).toMatchObject({
      ok: true,
      url: 'http://localhost:49000/config',
      authenticatedWithTicket: false,
      fallbackReason: 'offline',
    });

    // 3. Token unset -> opens base console directly
    const noToken = await openWebConsoleWithTicket({
      settings: createDefaultBridgeSettings(),
      view: 'metrics',
      createTab: async (props) => {
        createdUrls.push(props.url);
        return { id: 12 };
      },
    });
    expect(noToken).toMatchObject({
      ok: true,
      url: 'http://localhost:48731/metrics',
      authenticatedWithTicket: false,
      fallbackReason: 'missing_token',
    });
    expect(createdUrls).toEqual([
      'http://localhost:49000/routing?ticket=osbt_ticket_1',
      'http://localhost:49000/config',
      'http://localhost:48731/metrics',
    ]);
  });
});

describe('Phase 4 E2E Integration: Extension Heartbeat CORS, SSE Topology Live Sync & Ticket Exchange', () => {
  it('handles chrome-extension:// CORS preflight, heartbeat stages/SSE/staleness, and 1-click ticket SPA login', async () => {
    const dir = makeTempDir();
    const distDir = resolve(process.cwd(), 'apps/web-console/dist');
    expect(existsSync(join(distDir, 'index.html'))).toBe(true);

    const clock = new MutableClock(Date.parse('2026-12-09T10:00:00.000Z'));
    const handle = createBridgeServer({
      config: makeConfig(dir),
      webConsoleDistDir: distDir,
      clock: {
        now: () => clock.nowMs(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
    });
    handles.push(handle);
    const { port, url } = await handle.start();

    const extOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    const settings: BridgeClientSettings = {
      enabled: true,
      bridgeUrl: url,
      token: 'thin-sensor-test-token-9999',
    };

    // 1. CORS OPTIONS preflight for chrome-extension://* on /v1/extension/heartbeat and /v2/auth/ticket
    for (const path of ['/v1/extension/heartbeat', '/v2/auth/ticket']) {
      const optRes = await fetch(`${url}${path}`, {
        method: 'OPTIONS',
        headers: {
          origin: extOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type',
        },
      });
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get('access-control-allow-origin')).toBe(extOrigin);
      expect(optRes.headers.get('access-control-allow-headers')).toContain('Authorization');
      expect(optRes.headers.get('access-control-allow-origin')).not.toBe('*');
    }

    // Disallowed external Origin is rejected even with Bearer token
    const evilRes = await fetch(`${url}/v1/extension/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${settings.token}`,
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({
        extensionVersion: '0.1.0',
        autoAttachEnabled: true,
        tabs: [],
        decodeErrors: 0,
        queueDepth: 0,
      }),
    });
    expect(evilRes.status).toBe(403);

    // 2. 1-click Web Console ticket minting from chrome-extension://* -> cookie session -> SPA /routing
    const ticketRes = await requestConsoleAuthTicket(settings, {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            origin: extOrigin,
          },
        }),
    });
    expect(ticketRes.ok).toBe(true);
    if (!ticketRes.ok) return;

    const consoleUrl = buildWebConsoleUrl(url, 'routing', ticketRes.data.ticket);
    const spaRes = await fetch(consoleUrl);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('content-type')).toContain('text/html');

    const parsedConsoleUrl = new URL(consoleUrl);
    const ticketParam = parsedConsoleUrl.searchParams.get('ticket');
    expect(ticketParam).toBe(ticketRes.data.ticket);

    const exchangeRes = await fetch(`${url}/v2/auth/ticket-exchange`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ ticket: ticketParam }),
    });
    expect(exchangeRes.status).toBe(200);
    const setCookie = exchangeRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('osb_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookiePair = setCookie.split(';')[0]!;

    // 3. Open SSE /v2/stream with session cookie
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${url}/v2/stream`, {
      headers: { cookie: cookiePair },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted
      }
    })();

    // Populate topology cache first -> should start as disconnected
    const topoBefore = (await (
      await fetch(`${url}/v2/topology`, { headers: { cookie: cookiePair } })
    ).json()) as { extension: { stage: string } };
    expect(topoBefore.extension.stage).toBe('disconnected');

    // 4. Send Extension heartbeats via BridgeClient (chrome-extension://* Origin + Bearer) and x-bridge-token
    const hb1 = await postExtensionHeartbeat(
      settings,
      {
        extensionVersion: '0.1.0',
        autoAttachEnabled: true,
        tabs: [
          {
            tabId: 77,
            url: 'https://discord.com/channels/100/200',
            cdpAttached: false,
            gatewayReady: false,
            guildCount: 0,
          },
        ],
        decodeErrors: 0,
        queueDepth: 0,
        targetTabCount: 1,
        attachedTabId: null,
        sentEventsCount: 0,
        detachReason: 'manual_detach',
      },
      {
        fetch: (input, init) =>
          fetch(input, {
            ...init,
            headers: {
              ...(init?.headers as Record<string, string>),
              origin: extOrigin,
              'sec-fetch-site': 'cross-site',
            },
          }),
      },
    );
    expect(hb1.ok).toBe(true);
    if (hb1.ok) {
      expect(hb1.data.status.stage).toBe('cdp_detached');
    }

    // Also verify x-bridge-token header authentication on /v1/extension/heartbeat
    const xTokenHb = await fetch(`${url}/v1/extension/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: extOrigin,
        'x-bridge-token': settings.token,
      },
      body: JSON.stringify({
        extensionVersion: '0.1.0',
        autoAttachEnabled: true,
        tabs: [
          {
            tabId: 77,
            url: 'https://discord.com/channels/100/200',
            cdpAttached: true,
            gatewayReady: true,
            guildCount: 2,
          },
        ],
        decodeErrors: 0,
        queueDepth: 1,
        targetTabCount: 1,
        attachedTabId: 77,
        lastCdpFrameAt: '2026-12-09T10:00:05.000Z',
        sentEventsCount: 42,
      }),
    });
    expect(xTokenHb.status).toBe(200);
    expect(xTokenHb.headers.get('access-control-allow-origin')).toBe(extOrigin);
    const xTokenJson = (await xTokenHb.json()) as {
      status: {
        stage: string;
        tabsCount: number;
        attachedTabId: number | null;
        sentEventsCount: number;
      };
    };
    expect(xTokenJson.status).toMatchObject({
      stage: 'gateway_ready',
      tabsCount: 1,
      attachedTabId: 77,
      sentEventsCount: 42,
    });

    // 5. GET /v2/topology reflects live extension status immediately (no stale cache!)
    const topoAfter = (await (
      await fetch(`${url}/v2/topology`, { headers: { cookie: cookiePair } })
    ).json()) as {
      extension: {
        stage: string;
        tabsCount: number;
        attachedTabId: number | null;
        sentEventsCount: number;
        lastCdpFrameAt: string | null;
      };
      nodes: Array<{ id: string; status: string }>;
    };
    expect(topoAfter.extension).toMatchObject({
      stage: 'gateway_ready',
      tabsCount: 1,
      attachedTabId: 77,
      sentEventsCount: 42,
      lastCdpFrameAt: '2026-12-09T10:00:05.000Z',
    });
    expect(topoAfter.nodes.find((n) => n.id === 'source:discord')?.status).toBe('gateway_ready');

    // Wait briefly for SSE 'extension' frames to flush
    await new Promise((r) => setTimeout(r, 60));
    expect(sseBuf).toContain('event: extension');
    expect(sseBuf).toContain('"stage":"gateway_ready"');

    // 6. Advance clock past 3s staleness TTL -> /v2/topology automatically reports disconnected
    clock.currentMs += 4_000;
    const topoStale = (await (
      await fetch(`${url}/v2/topology`, { headers: { cookie: cookiePair } })
    ).json()) as { extension: { stage: string; stale: boolean }; nodes: Array<{ id: string; status: string }> };
    expect(topoStale.extension.stage).toBe('disconnected');
    expect(topoStale.extension.stale).toBe(true);
    expect(topoStale.nodes.find((n) => n.id === 'source:discord')?.status).toBe('disconnected');

    sseAbort.abort();
    await pump;
  });
});
