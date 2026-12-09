// Chrome 拡張機能 Thin Sensor 用 15 秒ハートビート導出 & スケジューラ
// - 4 段階ステータス（gateway_ready / cdp_detached / no_target_tab、Daemon 側 TTL 超過時は disconnected）を正確に導出する
// - 15 秒周期タイマー + MV3 chrome.alarms フォールバック + 状態遷移時の即時送信をサポートする

import { sanitizeUrl } from '@orca-social-bridge/core';
import type { PassiveCdpSnapshot } from '@orca-social-bridge/adapter-discord-cdp';
import type {
  AutoAttachSettings,
  BridgeApiResult,
  ExtensionHeartbeatRequestPayload,
  ExtensionHeartbeatResponse,
  ExtensionTabHeartbeatPayload,
} from '@orca-social-bridge/extension-core';
import { isDiscordAppUrl, type AutoAttachTabCandidate } from './auto-attach.js';

export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_ALARM_NAME = 'orca-social-bridge-heartbeat';
export const HEARTBEAT_ALARM_PERIOD_MINUTES = 0.5;
export const HEARTBEAT_ALARM_STALE_GRACE_MS = 120_000;

export interface ChromeAlarmLike {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

export interface ChromeAlarmsApiLike {
  create(
    name: string,
    alarmInfo: { delayInMinutes?: number; periodInMinutes?: number },
  ): Promise<void> | void;
  get?(name: string): Promise<ChromeAlarmLike | undefined>;
}

export type EnsureHeartbeatAlarmResult =
  | { ok: true; created: boolean }
  | { ok: false; reason: 'alarms_unavailable' | 'create_failed'; error?: string };

/**
 * MV3 `chrome.alarms` 定期ハートビートを冪等に登録する。
 * 既に同一周期かつ未来時刻（または猶予内）のアラームが存在する場合は再作成してタイマーをリセットしない。
 */
export async function ensureHeartbeatAlarm(
  alarmsApi: ChromeAlarmsApiLike | undefined,
  options: {
    alarmName?: string;
    periodMinutes?: number;
    nowMs?: number;
    staleGraceMs?: number;
  } = {},
): Promise<EnsureHeartbeatAlarmResult> {
  if (!alarmsApi?.create) {
    return { ok: false, reason: 'alarms_unavailable' };
  }
  const alarmName = options.alarmName ?? HEARTBEAT_ALARM_NAME;
  const periodMinutes = options.periodMinutes ?? HEARTBEAT_ALARM_PERIOD_MINUTES;
  const nowMs = options.nowMs ?? Date.now();
  const staleGraceMs = options.staleGraceMs ?? HEARTBEAT_ALARM_STALE_GRACE_MS;

  try {
    const existing = alarmsApi.get ? await alarmsApi.get(alarmName) : undefined;
    const hasMatchingPeriod =
      existing &&
      typeof existing.periodInMinutes === 'number' &&
      Math.abs(existing.periodInMinutes - periodMinutes) < 0.01;
    const isStaleScheduledTime =
      existing &&
      typeof existing.scheduledTime === 'number' &&
      existing.scheduledTime < nowMs - staleGraceMs;
    if (hasMatchingPeriod && !isStaleScheduledTime) {
      return { ok: true, created: false };
    }
    await alarmsApi.create(alarmName, {
      delayInMinutes: periodMinutes,
      periodInMinutes: periodMinutes,
    });
    return { ok: true, created: true };
  } catch (err) {
    return {
      ok: false,
      reason: 'create_failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export type LocalSensorStage = 'no_target_tab' | 'cdp_detached' | 'gateway_ready';

export interface SensorHeartbeatView {
  stage: LocalSensorStage;
  daemonReachable: boolean;
  lastHeartbeatAt: string | null;
  lastHeartbeatError: string | null;
  detachReason: string | null;
  targetTabCount: number;
  attachedTabId: number | null;
  lastCdpFrameAt: string | null;
  sentEventsCount: number;
  queueDepth: number;
}

export interface DeriveSensorHeartbeatInput {
  extensionVersion: string;
  session: PassiveCdpSnapshot;
  tabs: readonly AutoAttachTabCandidate[];
  autoAttachSettings: AutoAttachSettings;
  autoAttachSuppressed: boolean;
  sentEventsCount: number;
  queueDepth: number;
  lastCdpFrameAt: string | null;
  lastError: string | null;
  reason?: string;
}

export interface DerivedSensorHeartbeat {
  stage: LocalSensorStage;
  detachReason: string | null;
  payload: ExtensionHeartbeatRequestPayload;
}

export function createInitialSensorHeartbeatView(): SensorHeartbeatView {
  return {
    stage: 'no_target_tab',
    daemonReachable: false,
    lastHeartbeatAt: null,
    lastHeartbeatError: null,
    detachReason: null,
    targetTabCount: 0,
    attachedTabId: null,
    lastCdpFrameAt: null,
    sentEventsCount: 0,
    queueDepth: 0,
  };
}

/**
 * セッション状態・Open タブ一覧から Discord Gateway 接続準備状態を判定する。
 * - `sockets` に open な Gateway (または local mock) ソケットがあれば true
 * - すべての既知 Gateway ソケットが closed の場合は false（再接続待ち）
 * - ソケットメタが未登録でも selfUserId または wsDecodedOk > 0 が観測済みなら true
 */
export function isGatewayReadyForAttachedSession(session: PassiveCdpSnapshot): boolean {
  if (session.status !== 'attached' || !session.attachedTab) {
    return false;
  }
  const gatewaySockets = session.sockets.filter((s) => s.isDiscordGateway || s.isLocalMock);
  if (gatewaySockets.some((s) => s.state === 'open')) {
    return true;
  }
  if (gatewaySockets.length > 0) {
    return false;
  }
  return session.selfUserId !== null || session.stats.wsDecodedOk > 0 || session.stats.wsFramesTotal > 0;
}

export function deriveDetachReason(input: {
  session: PassiveCdpSnapshot;
  autoAttachSettings: AutoAttachSettings;
  autoAttachSuppressed: boolean;
  hasTargetTab: boolean;
  gatewayReady: boolean;
}): string | null {
  const { session, autoAttachSettings, autoAttachSuppressed, hasTargetTab, gatewayReady } = input;

  if (session.status === 'attached') {
    return gatewayReady ? null : 'awaiting_gateway';
  }
  if (session.status === 'attaching') {
    return 'attaching';
  }
  if (session.status === 'detaching') {
    return 'detaching';
  }
  if (!hasTargetTab) {
    return null;
  }

  const rawDetach = session.lastDetach?.reason;
  if (rawDetach === 'canceled_by_user') {
    return 'canceled_by_user';
  }
  if (rawDetach === 'user_requested' || autoAttachSuppressed) {
    return 'manual_detach';
  }
  if (!autoAttachSettings.autoAttach) {
    return 'auto_attach_disabled';
  }
  if (rawDetach && rawDetach.trim().length > 0) {
    return rawDetach;
  }
  return 'not_attached';
}

function sanitizeHeartbeatTabUrl(rawUrl: string | undefined): string {
  const safe = sanitizeUrl(rawUrl ?? '');
  if (!safe) return '';
  try {
    const parsed = new URL(safe);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return safe;
  }
}

export function deriveSensorHeartbeatPayload(input: DeriveSensorHeartbeatInput): DerivedSensorHeartbeat {
  const { session, tabs, autoAttachSettings, autoAttachSuppressed } = input;
  const attachedTabId =
    (session.status === 'attached' || session.status === 'attaching' || session.status === 'detaching') &&
    typeof session.attachedTab?.id === 'number'
      ? session.attachedTab.id
      : null;

  const gatewayReady = isGatewayReadyForAttachedSession(session);
  const guildCount = Object.keys(session.guilds).length;

  const targetTabs = tabs.filter((t): t is AutoAttachTabCandidate & { id: number } => {
    if (typeof t.id !== 'number' || !Number.isInteger(t.id)) return false;
    if (isDiscordAppUrl(t.url)) return true;
    // E2E モック等、手動アタッチ中のタブもターゲットとして報告する
    return attachedTabId !== null && t.id === attachedTabId;
  });

  const payloadTabs: ExtensionTabHeartbeatPayload[] = targetTabs.map((t) => {
    const isAttached = session.status === 'attached' && attachedTabId === t.id;
    return {
      tabId: t.id,
      url: sanitizeHeartbeatTabUrl(t.url),
      cdpAttached: isAttached,
      gatewayReady: isAttached && gatewayReady,
      guildCount: isAttached ? guildCount : 0,
    };
  });

  // tabs.query 結果の反映が僅かに遅れた場合でもアタッチ中タブが欠落しないよう補完する
  if (
    session.status === 'attached' &&
    attachedTabId !== null &&
    !payloadTabs.some((t) => t.tabId === attachedTabId)
  ) {
    payloadTabs.unshift({
      tabId: attachedTabId,
      url: sanitizeHeartbeatTabUrl(session.attachedTab?.url),
      cdpAttached: true,
      gatewayReady,
      guildCount,
    });
  }

  let stage: LocalSensorStage;
  if (payloadTabs.length === 0) {
    stage = 'no_target_tab';
  } else if (payloadTabs.some((t) => t.cdpAttached && t.gatewayReady)) {
    stage = 'gateway_ready';
  } else {
    stage = 'cdp_detached';
  }

  const detachReason = deriveDetachReason({
    session,
    autoAttachSettings,
    autoAttachSuppressed,
    hasTargetTab: payloadTabs.length > 0,
    gatewayReady: stage === 'gateway_ready',
  });

  const payload: ExtensionHeartbeatRequestPayload = {
    extensionVersion: input.extensionVersion.trim() || '0.1.0',
    autoAttachEnabled: autoAttachSettings.autoAttach,
    tabs: payloadTabs,
    decodeErrors: Math.max(0, Math.floor(session.stats.wsDecodeErrors)),
    queueDepth: Math.max(0, Math.floor(input.queueDepth)),
    targetTabCount: payloadTabs.length,
    attachedTabId: session.status === 'attached' ? attachedTabId : null,
    lastCdpFrameAt: input.lastCdpFrameAt,
    sentEventsCount: Math.max(0, Math.floor(input.sentEventsCount)),
    lastError: input.lastError ?? session.lastError ?? null,
    detachReason,
    ...(input.reason ? { reason: input.reason } : {}),
  };

  return {
    stage,
    detachReason,
    payload,
  };
}

export interface SensorHeartbeatSchedulerDeps {
  intervalMs?: number;
  buildHeartbeat: (reason: string) => Promise<DerivedSensorHeartbeat>;
  sendHeartbeat: (payload: ExtensionHeartbeatRequestPayload) => Promise<BridgeApiResult<ExtensionHeartbeatResponse>>;
  isEnabledAndConfigured: () => boolean;
  onStatusChanged?: (view: SensorHeartbeatView) => void;
  nowIso?: () => string;
  nowMs?: () => number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  registerAlarm?: () => Promise<void> | void;
  onAlarmError?: (err: unknown) => void;
}

export class SensorHeartbeatScheduler {
  private readonly intervalMs: number;
  private readonly nowIso: () => string;
  private readonly nowMsFn: () => number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;

  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private pendingReason: string | null = null;
  private lastAttemptMs: number | null = null;
  private lastAlarmCheckMs: number | null = null;
  private alarmRegisterPromise: Promise<void> | null = null;
  private view: SensorHeartbeatView = createInitialSensorHeartbeatView();

  constructor(private readonly deps: SensorHeartbeatSchedulerDeps) {
    this.intervalMs = Math.max(1_000, deps.intervalMs ?? HEARTBEAT_INTERVAL_MS);
    this.nowIso = deps.nowIso ?? (() => new Date().toISOString());
    this.nowMsFn = deps.nowMs ?? (() => Date.now());
    this.setIntervalFn =
      deps.setIntervalFn ??
      (((fn: () => void, ms?: number) => globalThis.setInterval(fn, ms)) as typeof setInterval);
    this.clearIntervalFn =
      deps.clearIntervalFn ??
      (((id?: ReturnType<typeof setInterval>) => globalThis.clearInterval(id)) as typeof clearInterval);
  }

  getView(): SensorHeartbeatView {
    return { ...this.view };
  }

  private ensureAlarm(force = false): Promise<void> {
    if (!this.deps.registerAlarm) {
      return Promise.resolve();
    }
    if (this.alarmRegisterPromise) {
      return this.alarmRegisterPromise;
    }
    const now = this.nowMsFn();
    if (!force && this.lastAlarmCheckMs !== null && now - this.lastAlarmCheckMs < this.intervalMs) {
      return Promise.resolve();
    }
    this.lastAlarmCheckMs = now;
    let raw: Promise<void>;
    try {
      raw = Promise.resolve(this.deps.registerAlarm());
    } catch (err) {
      this.deps.onAlarmError?.(err);
      return Promise.resolve();
    }
    const wrapped: Promise<void> = raw
      .catch((err) => {
        this.deps.onAlarmError?.(err);
      })
      .finally(() => {
        if (this.alarmRegisterPromise === wrapped) {
          this.alarmRegisterPromise = null;
        }
      });
    this.alarmRegisterPromise = wrapped;
    return wrapped;
  }

  start(): void {
    if (!this.timer) {
      const scheduleInterval = this.setIntervalFn;
      this.timer = scheduleInterval(() => {
        void this.triggerNow('periodic_15s');
      }, this.intervalMs);
    }
    void this.ensureAlarm(false);
  }

  async ensureStarted(): Promise<void> {
    if (!this.timer) {
      const scheduleInterval = this.setIntervalFn;
      this.timer = scheduleInterval(() => {
        void this.triggerNow('periodic_15s');
      }, this.intervalMs);
    }
    await this.ensureAlarm(true);
  }

  stop(): void {
    if (this.timer) {
      const cancelInterval = this.clearIntervalFn;
      cancelInterval(this.timer);
      this.timer = null;
    }
    this.lastAlarmCheckMs = null;
  }

  async maybeTriggerIfDue(
    reason: string,
    minIntervalMs = this.intervalMs,
  ): Promise<SensorHeartbeatView | null> {
    this.start();
    if (this.inFlight) {
      return null;
    }
    const now = this.nowMsFn();
    if (this.lastAttemptMs !== null && now - this.lastAttemptMs < Math.max(1_000, minIntervalMs)) {
      return null;
    }
    return this.triggerNow(reason);
  }

  async triggerNow(reason: string): Promise<SensorHeartbeatView> {
    if (this.inFlight) {
      this.pendingReason = reason;
      return this.getView();
    }

    this.inFlight = true;
    try {
      let currentReason: string | null = reason;
      while (currentReason) {
        const nextReason = currentReason;
        this.pendingReason = null;
        this.lastAttemptMs = this.nowMsFn();

        try {
          const derived = await this.deps.buildHeartbeat(nextReason);
          const p = derived.payload;

          if (!this.deps.isEnabledAndConfigured()) {
            this.view = {
              ...this.view,
              stage: derived.stage,
              daemonReachable: false,
              lastHeartbeatError: null,
              detachReason: derived.detachReason,
              targetTabCount: p.targetTabCount ?? p.tabs.length,
              attachedTabId: p.attachedTabId ?? null,
              lastCdpFrameAt: p.lastCdpFrameAt ?? null,
              sentEventsCount: p.sentEventsCount ?? 0,
              queueDepth: p.queueDepth,
            };
            this.deps.onStatusChanged?.(this.getView());
          } else {
            const res = await this.deps.sendHeartbeat(p);
            const now = this.nowIso();
            if (res.ok) {
              this.view = {
                stage: derived.stage,
                daemonReachable: true,
                lastHeartbeatAt: res.data.status.lastHeartbeatAt ?? now,
                lastHeartbeatError: null,
                detachReason: derived.detachReason,
                targetTabCount: p.targetTabCount ?? p.tabs.length,
                attachedTabId: p.attachedTabId ?? null,
                lastCdpFrameAt: p.lastCdpFrameAt ?? null,
                sentEventsCount: p.sentEventsCount ?? 0,
                queueDepth: p.queueDepth,
              };
            } else {
              this.view = {
                ...this.view,
                stage: derived.stage,
                daemonReachable: false,
                lastHeartbeatError: res.error,
                detachReason: derived.detachReason,
                targetTabCount: p.targetTabCount ?? p.tabs.length,
                attachedTabId: p.attachedTabId ?? null,
                lastCdpFrameAt: p.lastCdpFrameAt ?? null,
                sentEventsCount: p.sentEventsCount ?? 0,
                queueDepth: p.queueDepth,
              };
            }
            this.deps.onStatusChanged?.(this.getView());
          }
        } catch (err) {
          this.view = {
            ...this.view,
            daemonReachable: false,
            lastHeartbeatError: err instanceof Error ? err.message : String(err),
          };
          this.deps.onStatusChanged?.(this.getView());
        }

        currentReason = this.pendingReason;
      }
    } finally {
      this.inFlight = false;
    }

    return this.getView();
  }
}
