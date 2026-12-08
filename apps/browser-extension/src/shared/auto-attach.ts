// Discord タブ自動アタッチ・起動時 Daemon 待機・単発自動再読み込みコントローラ
// - すべての実行時状態（抑止フラグ・再読み込み済み tabId）は chrome.storage.session に永続化し、
//   MV3 Service Worker の停止・再起動を跨いでもリロードループやユーザー操作への再アタッチ干渉を防ぐ。

import type { AutoAttachSettings, BridgeHealthResult } from '@orca-social-bridge/extension-core';

export const AUTO_ATTACH_SETTINGS_KEY = 'orcaSocialBridgeAutoAttachSettings';
export const AUTO_ATTACH_SESSION_STATE_KEY = 'orcaSocialBridgeAutoAttachSessionState';

export const DEFAULT_DAEMON_WAIT_MAX_MS = 60_000;
export const DEFAULT_DAEMON_WAIT_INITIAL_DELAY_MS = 1_000;
export const DEFAULT_DAEMON_WAIT_MAX_DELAY_MS = 5_000;

const DISCORD_APP_HOSTS = new Set(['discord.com', 'ptb.discord.com', 'canary.discord.com']);

export interface AutoAttachSessionState {
  suppressed: boolean;
  reloadedTabIds: number[];
}

export interface AutoAttachTabCandidate {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  windowId?: number;
}

export interface DebuggerTargetInfo {
  attached: boolean;
  tabId?: number;
  title?: string;
  url?: string;
}

export interface DaemonReadinessOptions {
  isBridgeEnabled: () => boolean;
  checkHealth: () => Promise<BridgeHealthResult>;
  shouldAbort?: () => boolean;
  onHealthSample?: (health: BridgeHealthResult) => void;
  maxWaitMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DaemonReadinessResult {
  ready: boolean;
  skipped?: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  attempts: number;
  health?: BridgeHealthResult;
}

export type AutoAttachTrigger =
  | 'on_startup'
  | 'on_installed'
  | 'sw_init'
  | 'tabs_on_updated'
  | 'settings_enabled'
  | 'health_ok';

export interface AutoAttachAttemptResult {
  attached: boolean;
  reloaded?: boolean;
  tabId?: number;
  reason?:
    | 'disabled'
    | 'suppressed'
    | 'busy_or_attached'
    | 'already_attached_target'
    | 'no_discord_tab'
    | 'aborted'
    | 'daemon_unreachable'
    | 'attach_failed';
  error?: string;
}

export interface AutoAttachControllerDeps {
  getSettings: () => AutoAttachSettings;
  isBridgeEnabled: () => boolean;
  checkBridgeHealth: () => Promise<BridgeHealthResult>;
  onHealthSample?: (health: BridgeHealthResult) => void;
  getSessionStatus: () => 'idle' | 'attaching' | 'attached' | 'detaching';
  getDebuggerTargets: () => Promise<DebuggerTargetInfo[]>;
  queryTabs: () => Promise<AutoAttachTabCandidate[]>;
  attachTab: (tabId: number) => Promise<{ ok: boolean; error?: string }>;
  reloadTab: (tabId: number) => Promise<void>;
  persistSessionState: (state: AutoAttachSessionState) => Promise<void>;
  onDiagnostic?: (level: 'info' | 'warn' | 'error', message: string) => void;
  daemonWaitMaxMs?: number;
  daemonWaitInitialDelayMs?: number;
  daemonWaitMaxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function createEmptyAutoAttachSessionState(): AutoAttachSessionState {
  return {
    suppressed: false,
    reloadedTabIds: [],
  };
}

export function normalizeAutoAttachSessionState(raw: unknown): AutoAttachSessionState {
  if (!raw || typeof raw !== 'object') {
    return createEmptyAutoAttachSessionState();
  }
  const obj = raw as Partial<AutoAttachSessionState>;
  const reloadedTabIds = Array.isArray(obj.reloadedTabIds)
    ? Array.from(
        new Set(
          obj.reloadedTabIds.filter(
            (id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0,
          ),
        ),
      )
    : [];
  return {
    suppressed: Boolean(obj.suppressed),
    reloadedTabIds,
  };
}

/**
 * 対象 URL が監視対象の Discord Web アプリタブ（https://discord.com/* 等）かを判定する。
 * E2E モックページ（http://127.0.0.1 等）やブラウザ内部ページには自動アタッチしない。
 */
export function isDiscordAppUrl(url: string | undefined): boolean {
  if (typeof url !== 'string' || url.trim().length === 0) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && DISCORD_APP_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * URL が Discord のチャンネル画面（https://discord.com/channels/*）かを判定する。
 */
export function isDiscordChannelsUrl(url: string | undefined): boolean {
  if (!isDiscordAppUrl(url) || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.pathname === '/channels' || parsed.pathname.startsWith('/channels/');
  } catch {
    return false;
  }
}

/**
 * 自動アタッチ対象の単一 Discord タブを優先順位に従って選択する。
 * 優先順位:
 * 1. https://discord.com/channels/* (または ptb/canary)
 * 2. active なタブ
 * 3. preferredTabId（イベント発生元タブ）
 * 4. 通常の discord.com ホスト
 */
export function selectBestDiscordTab(
  tabs: readonly AutoAttachTabCandidate[],
  preferredTabId?: number,
): (AutoAttachTabCandidate & { id: number }) | null {
  const candidates = tabs.filter(
    (t): t is AutoAttachTabCandidate & { id: number } =>
      typeof t.id === 'number' && Number.isInteger(t.id) && isDiscordAppUrl(t.url),
  );
  if (candidates.length === 0) return null;

  const score = (tab: AutoAttachTabCandidate & { id: number }): number => {
    let s = 0;
    if (isDiscordChannelsUrl(tab.url)) s += 100;
    if (tab.active) s += 20;
    if (typeof preferredTabId === 'number' && tab.id === preferredTabId) s += 10;
    try {
      if (tab.url && new URL(tab.url).hostname === 'discord.com') s += 5;
    } catch {
      // 無視
    }
    return s;
  };

  let best = candidates[0]!;
  let bestScore = score(best);
  for (let i = 1; i < candidates.length; i += 1) {
    const current = candidates[i]!;
    const currentScore = score(current);
    if (currentScore > bestScore) {
      best = current;
      bestScore = currentScore;
    }
  }
  return best;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * ローカルブリッジ機能が有効な場合、bridge-daemon がヘルスエンドポイントへ応答するまで
 * 有界バックオフ（既定最大 60 秒）で待機・リトライする。
 */
export async function waitForDaemonReadiness(
  options: DaemonReadinessOptions,
): Promise<DaemonReadinessResult> {
  if (!options.isBridgeEnabled()) {
    return { ready: true, skipped: true, attempts: 0 };
  }

  const maxWaitMs = options.maxWaitMs ?? DEFAULT_DAEMON_WAIT_MAX_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_DAEMON_WAIT_INITIAL_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_DAEMON_WAIT_MAX_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const shouldAbort = options.shouldAbort ?? (() => false);

  const startMs = now();
  let currentDelayMs = Math.max(1, initialDelayMs);
  let attempts = 0;
  let lastHealth: BridgeHealthResult | undefined;

  while (true) {
    if (shouldAbort()) {
      return { ready: false, aborted: true, attempts, health: lastHealth };
    }

    attempts += 1;
    const health = await options.checkHealth();
    lastHealth = health;
    options.onHealthSample?.(health);

    // ok または unauthorized（daemon 自体は応答している）なら待機完了
    if (health.ok || health.status === 'unauthorized') {
      return { ready: true, skipped: false, attempts, health };
    }

    if (shouldAbort()) {
      return { ready: false, aborted: true, attempts, health };
    }

    const elapsedMs = Math.max(0, now() - startMs);
    const remainingMs = maxWaitMs - elapsedMs;
    if (remainingMs <= 0) {
      return { ready: false, timedOut: true, aborted: false, attempts, health };
    }

    const delayMs = Math.min(currentDelayMs, maxDelayMs, remainingMs);
    if (delayMs <= 0) {
      return { ready: false, timedOut: true, aborted: false, attempts, health };
    }

    await sleep(delayMs);
    currentDelayMs = Math.min(currentDelayMs * 2, maxDelayMs);
  }
}

/**
 * tabs.onUpdated イベントが自動アタッチの評価トリガー対象かを判定する。
 */
export function shouldTriggerAutoAttachOnTabUpdate(
  changeInfo: { url?: string; status?: string },
  tab?: AutoAttachTabCandidate,
): boolean {
  const candidateUrl = typeof changeInfo.url === 'string' ? changeInfo.url : tab?.url;
  if (!isDiscordAppUrl(candidateUrl)) return false;
  return (
    typeof changeInfo.url === 'string' ||
    changeInfo.status === 'loading' ||
    changeInfo.status === 'complete'
  );
}

export class AutoAttachController {
  private sessionState: AutoAttachSessionState = createEmptyAutoAttachSessionState();
  private generation = 0;
  private inFlightPromise: Promise<AutoAttachAttemptResult> | null = null;

  constructor(private readonly deps: AutoAttachControllerDeps) {}

  hydrate(rawSessionState: unknown): void {
    this.sessionState = normalizeAutoAttachSessionState(rawSessionState);
  }

  getSessionState(): AutoAttachSessionState {
    return {
      suppressed: this.sessionState.suppressed,
      reloadedTabIds: [...this.sessionState.reloadedTabIds],
    };
  }

  isSuppressed(): boolean {
    return this.sessionState.suppressed;
  }

  hasReloadedTab(tabId: number): boolean {
    return this.sessionState.reloadedTabIds.includes(tabId);
  }

  private async persist(): Promise<void> {
    await this.deps.persistSessionState(this.getSessionState());
  }

  async resetForStartup(): Promise<void> {
    this.generation += 1;
    this.inFlightPromise = null;
    this.sessionState = createEmptyAutoAttachSessionState();
    await this.persist();
  }

  async markSuppressed(tabId?: number): Promise<void> {
    this.generation += 1;
    this.inFlightPromise = null;
    const nextReloaded =
      typeof tabId === 'number'
        ? this.sessionState.reloadedTabIds.filter((id) => id !== tabId)
        : this.sessionState.reloadedTabIds;
    this.sessionState = {
      suppressed: true,
      reloadedTabIds: nextReloaded,
    };
    await this.persist();
  }

  async clearSuppressionForManualAttach(tabId?: number): Promise<void> {
    this.generation += 1;
    this.inFlightPromise = null;
    const nextReloaded =
      typeof tabId === 'number'
        ? this.sessionState.reloadedTabIds.filter((id) => id !== tabId)
        : this.sessionState.reloadedTabIds;
    this.sessionState = {
      suppressed: false,
      reloadedTabIds: nextReloaded,
    };
    await this.persist();
  }

  async clearSuppressionOnSettingEnabled(): Promise<void> {
    if (!this.sessionState.suppressed) return;
    this.sessionState = {
      ...this.sessionState,
      suppressed: false,
    };
    await this.persist();
  }

  async clearReloadMarkerForTab(tabId: number): Promise<void> {
    if (!this.sessionState.reloadedTabIds.includes(tabId)) return;
    this.sessionState = {
      ...this.sessionState,
      reloadedTabIds: this.sessionState.reloadedTabIds.filter((id) => id !== tabId),
    };
    await this.persist();
  }

  private async markTabReloaded(tabId: number): Promise<void> {
    if (!this.sessionState.reloadedTabIds.includes(tabId)) {
      this.sessionState = {
        ...this.sessionState,
        reloadedTabIds: [...this.sessionState.reloadedTabIds, tabId],
      };
      await this.persist();
    }
  }

  maybeAutoAttach(
    trigger: AutoAttachTrigger,
    preferredTabId?: number,
  ): Promise<AutoAttachAttemptResult> {
    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }

    const runGeneration = this.generation;
    const promise = this.runAutoAttach(runGeneration, trigger, preferredTabId).finally(() => {
      if (this.inFlightPromise === promise) {
        this.inFlightPromise = null;
      }
    });
    this.inFlightPromise = promise;
    return promise;
  }

  private async hasAttachedDebuggerTarget(): Promise<boolean> {
    try {
      const targets = await this.deps.getDebuggerTargets();
      return targets.some((t) => t.attached && typeof t.tabId === 'number');
    } catch {
      return false;
    }
  }

  private async runAutoAttach(
    runGeneration: number,
    trigger: AutoAttachTrigger,
    preferredTabId?: number,
  ): Promise<AutoAttachAttemptResult> {
    const canProceed = async (): Promise<
      { ok: true } | { ok: false; reason: NonNullable<AutoAttachAttemptResult['reason']> }
    > => {
      if (runGeneration !== this.generation) {
        return { ok: false, reason: 'aborted' };
      }
      if (!this.deps.getSettings().autoAttach) {
        return { ok: false, reason: 'disabled' };
      }
      if (this.sessionState.suppressed) {
        return { ok: false, reason: 'suppressed' };
      }
      if (this.deps.getSessionStatus() !== 'idle') {
        return { ok: false, reason: 'busy_or_attached' };
      }
      if (await this.hasAttachedDebuggerTarget()) {
        return { ok: false, reason: 'already_attached_target' };
      }
      return { ok: true };
    };

    const initialCheck = await canProceed();
    if (!initialCheck.ok) {
      return { attached: false, reason: initialCheck.reason };
    }

    const initialTabs = await this.deps.queryTabs();
    const initialTarget = selectBestDiscordTab(initialTabs, preferredTabId);
    if (!initialTarget) {
      return { attached: false, reason: 'no_discord_tab' };
    }

    if (this.deps.isBridgeEnabled()) {
      const readiness = await waitForDaemonReadiness({
        isBridgeEnabled: this.deps.isBridgeEnabled,
        checkHealth: this.deps.checkBridgeHealth,
        onHealthSample: this.deps.onHealthSample,
        shouldAbort: () =>
          runGeneration !== this.generation ||
          !this.deps.getSettings().autoAttach ||
          this.sessionState.suppressed ||
          this.deps.getSessionStatus() !== 'idle',
        maxWaitMs: this.deps.daemonWaitMaxMs,
        initialDelayMs: this.deps.daemonWaitInitialDelayMs,
        maxDelayMs: this.deps.daemonWaitMaxDelayMs,
        sleep: this.deps.sleep,
        now: this.deps.now,
      });

      if (!readiness.ready) {
        if (readiness.timedOut) {
          this.deps.onDiagnostic?.(
            'warn',
            `自動アタッチ待機タイムアウト: Bridge Daemon が応答しなかったため見送りました (trigger=${trigger}, attempts=${readiness.attempts})`,
          );
        }
        return {
          attached: false,
          reason: readiness.aborted ? 'aborted' : 'daemon_unreachable',
        };
      }
    }

    const recheck = await canProceed();
    if (!recheck.ok) {
      return { attached: false, reason: recheck.reason };
    }

    const latestTabs = await this.deps.queryTabs();
    const targetTab = selectBestDiscordTab(latestTabs, preferredTabId);
    if (!targetTab) {
      return { attached: false, reason: 'no_discord_tab' };
    }

    const attachResult = await this.deps.attachTab(targetTab.id);
    if (!attachResult.ok) {
      return {
        attached: false,
        reason: 'attach_failed',
        error: attachResult.error,
      };
    }

    this.deps.onDiagnostic?.(
      'info',
      `自動アタッチ完了: tabId=${targetTab.id} (trigger=${trigger})`,
    );

    const latestSettings = this.deps.getSettings();
    if (
      latestSettings.autoReloadOnAttach &&
      !this.sessionState.reloadedTabIds.includes(targetTab.id) &&
      runGeneration === this.generation
    ) {
      // リロード前かつ同期的にセッション永続化し、SW 再起動や onUpdated によるループを確実に防ぐ
      await this.markTabReloaded(targetTab.id);
      try {
        await this.deps.reloadTab(targetTab.id);
        this.deps.onDiagnostic?.(
          'info',
          `自動アタッチ後の初回再読み込みを実行しました: tabId=${targetTab.id}`,
        );
        return { attached: true, reloaded: true, tabId: targetTab.id };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.onDiagnostic?.(
          'warn',
          `自動再読み込み失敗 (tabId=${targetTab.id}): ${msg}`,
        );
        return { attached: true, reloaded: false, tabId: targetTab.id };
      }
    }

    return { attached: true, reloaded: false, tabId: targetTab.id };
  }
}
