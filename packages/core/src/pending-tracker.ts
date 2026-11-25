// conversationKey 単位の重複排除・30 分未反応 Sliding Window・反応キャンセル・スリープ/再起動耐性管理
// Clock と PendingStore を注入できる純粋設計とし、単体テストで決定的に検証できるようにしている。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ReactionCancelScope } from './filter.js';
import type { SafeLogger } from './sanitize.js';
import type {
  ConversationScope,
  ForwardReason,
  GuildRef,
  NormalizedMessageEvent,
} from './schema.js';
import { buildMessageSortKey } from './snowflake.js';

export interface Clock {
  now(): number;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => {
    const timer = setTimeout(cb, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface PendingGroup {
  conversationKey: string;
  platform: string;
  source: string;
  scope: ConversationScope;
  reason: ForwardReason;
  guild: GuildRef | null;
  channel: { id: string; name: string | null; parentId: string | null };
  firstSeenAt: number;
  lastSeenAt: number;
  deadline: number;
  maxDeadline: number | null;
  /** このグループに適用された待機時間（ms） */
  delayMs: number;
  /** 再起動・PC スリープ復帰後の遅延猶予を経由したか */
  restoredAfterRestart?: boolean;
  messages: NormalizedMessageEvent[];
}

export interface StoredPendingStateV1 {
  version: 1;
  pending: Array<Omit<PendingGroup, 'maxDeadline' | 'delayMs'> & { maxDeadline: number; delayMs?: number }>;
  sending: Array<Omit<PendingGroup, 'maxDeadline' | 'delayMs'> & { maxDeadline: number; delayMs?: number }>;
}

export interface StoredPendingState {
  version: 2;
  pending: PendingGroup[];
  sending: PendingGroup[];
}

export interface PendingStore {
  load(): StoredPendingState | StoredPendingStateV1;
  save(state: StoredPendingState): void;
}

export const emptyPendingState = (): StoredPendingState => ({
  version: 2,
  pending: [],
  sending: [],
});

function normalizeLoadedGroup(
  raw: Partial<PendingGroup>,
  fallbackDelayMs: number,
): PendingGroup | null {
  if (!raw || typeof raw.conversationKey !== 'string' || !Array.isArray(raw.messages) || raw.messages.length === 0) {
    return null;
  }
  const firstSeenAt = typeof raw.firstSeenAt === 'number' && Number.isFinite(raw.firstSeenAt) ? raw.firstSeenAt : 0;
  const lastSeenAt = typeof raw.lastSeenAt === 'number' && Number.isFinite(raw.lastSeenAt) ? raw.lastSeenAt : firstSeenAt;
  const deadline = typeof raw.deadline === 'number' && Number.isFinite(raw.deadline) ? raw.deadline : lastSeenAt + fallbackDelayMs;
  const delayMs =
    typeof raw.delayMs === 'number' && Number.isFinite(raw.delayMs) && raw.delayMs >= 0
      ? raw.delayMs
      : Math.max(0, deadline - lastSeenAt);
  const maxDeadline =
    typeof raw.maxDeadline === 'number' && Number.isFinite(raw.maxDeadline) && raw.maxDeadline > 0
      ? raw.maxDeadline
      : null;

  return {
    conversationKey: raw.conversationKey,
    platform: typeof raw.platform === 'string' ? raw.platform : 'discord',
    source: typeof raw.source === 'string' ? raw.source : 'browser-cdp',
    scope: raw.scope ?? 'unknown',
    reason: raw.reason ?? 'dm',
    guild: raw.guild ?? null,
    channel: raw.channel ?? { id: raw.conversationKey, name: null, parentId: null },
    firstSeenAt,
    lastSeenAt,
    deadline,
    maxDeadline,
    delayMs,
    ...(raw.restoredAfterRestart ? { restoredAfterRestart: true } : {}),
    messages: raw.messages,
  };
}

/** メモリ上の保留ストア（テストおよびファイル保存無効時用） */
export class MemoryPendingStore implements PendingStore {
  constructor(public state: StoredPendingState | StoredPendingStateV1 = emptyPendingState()) {}

  load(): StoredPendingState | StoredPendingStateV1 {
    return structuredClone(this.state);
  }

  save(state: StoredPendingState): void {
    this.state = structuredClone(state);
  }
}

/** 一時ファイル＋リネームによる原子的 JSON ファイル保存ストア（v1 自動移行対応） */
export class JsonFilePendingStore implements PendingStore {
  constructor(
    private readonly filePath: string,
    private readonly logger?: SafeLogger,
  ) {}

  load(): StoredPendingState {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptyPendingState();
      }
      throw err;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<StoredPendingState | StoredPendingStateV1>;
      if ((parsed.version !== 1 && parsed.version !== 2) || !Array.isArray(parsed.pending)) {
        throw new Error('保留ファイル形式が不正です');
      }
      const pending = parsed.pending
        .map((g) => normalizeLoadedGroup(g as Partial<PendingGroup>, 0))
        .filter((g): g is PendingGroup => g !== null);
      const sending = Array.isArray(parsed.sending)
        ? parsed.sending
            .map((g) => normalizeLoadedGroup(g as Partial<PendingGroup>, 0))
            .filter((g): g is PendingGroup => g !== null)
        : [];
      return {
        version: 2,
        pending,
        sending,
      };
    } catch (err) {
      const backupPath = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        renameSync(this.filePath, backupPath);
      } catch {
        // 退避失敗時はそのまま続行
      }
      this.logger?.warn(`保留ファイルの読み込みに失敗したため空で開始します: ${(err as Error).message}`);
      return emptyPendingState();
    }
  }

  save(state: StoredPendingState): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmpPath, this.filePath);
  }
}

export interface DueBatch {
  group: PendingGroup;
  waitedMs: number;
}

export interface PendingTrackerOptions {
  /** 未反応待機時間（ms）。既定 1,800,000（30 分） */
  unrepliedDelayMs?: number;
  /** レガシー互換エイリアス（unrepliedDelayMs 未指定時に使用） */
  debounceMs?: number;
  /** 連投が続いても必ず送信する最大待機時間（ms）。0 は上限なし（純粋 Sliding Window） */
  maxWaitMs?: number;
  /** 再起動・スリープ復帰時の滞留破棄上限（ms）。0 は無制限。既定 86,400,000（24 時間） */
  pendingMaxAgeMs?: number;
  /** 起動・スリープ復帰時に超過済み保留を即発火せず待機する猶予時間（ms）。既定 15,000（15 秒） */
  startupGraceMs?: number;
  /** タイマー発火時の時刻ドリフトがこれを超えたらスリープ復帰とみなす閾値（ms）。既定 60,000（60 秒） */
  sleepJumpThresholdMs?: number;
  /** 複数保留時の部分リアクション／スレッド作成キャンセル範囲（既定: 'up_to_message'） */
  reactionCancelScope?: ReactionCancelScope;
  /** イベント・理由ごとの待機時間オーバーライド解決関数 */
  resolveDelayMs?: (event: NormalizedMessageEvent, reason: ForwardReason) => number;
  /** 送信直前に SQLite 等で最新状態（削除・編集・自分返信・反応済み）を再検証するフック */
  beforeDispatch?: (group: PendingGroup) => Promise<PendingGroup | null> | PendingGroup | null;
  /** 重複排除のために直近送信済みメッセージ ID を保持する最大件数 */
  dedupeCacheSize?: number;
  store?: PendingStore;
  clock?: Clock;
  logger?: SafeLogger;
  onDue: (batch: DueBatch) => Promise<void> | void;
}

const REASON_PRIORITY: Record<ForwardReason, number> = {
  allowed_channel: 1,
  mention: 2,
  dm: 3,
};

const MAX_TIMER_MS = 60 * 1000;

function eventSortKey(event: NormalizedMessageEvent): string {
  return buildMessageSortKey(event.message.id, event.message.timestamp, event.message.capturedAt).sortKey;
}

export class PendingTracker {
  private readonly defaultDelayMs: number;
  private readonly maxWaitMs: number;
  private readonly pendingMaxAgeMs: number;
  private readonly startupGraceMs: number;
  private readonly sleepJumpThresholdMs: number;
  private readonly reactionCancelScope: ReactionCancelScope;
  private readonly resolveDelayMsFn?: PendingTrackerOptions['resolveDelayMs'];
  private readonly beforeDispatchFn?: PendingTrackerOptions['beforeDispatch'];
  private readonly dedupeCacheSize: number;
  private readonly store: PendingStore;
  private readonly clock: Clock;
  private readonly logger?: SafeLogger;
  private readonly onDue: PendingTrackerOptions['onDue'];

  private readonly pending = new Map<string, PendingGroup>();
  private readonly sending = new Set<PendingGroup>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly seenMessageKeys = new Set<string>();
  private timer: unknown = undefined;
  private scheduledAtMs = 0;
  private scheduledDelayMs = 0;
  private started = false;

  private stats = {
    enqueued: 0,
    deduplicated: 0,
    canceledByOwner: 0,
    canceledByActivity: 0,
    canceledByBeforeDispatch: 0,
    expiredStale: 0,
    sleepJumpsDetected: 0,
    dispatchedBatches: 0,
  };

  constructor(opts: PendingTrackerOptions) {
    const rawDelay = opts.unrepliedDelayMs ?? opts.debounceMs ?? 1_800_000;
    this.defaultDelayMs = Math.max(0, rawDelay);

    if (opts.maxWaitMs !== undefined) {
      this.maxWaitMs = Math.max(0, opts.maxWaitMs);
    } else if (opts.unrepliedDelayMs === undefined && opts.debounceMs !== undefined) {
      // レガシー単体呼び出し（debounceMs のみ指定）との後方互換
      this.maxWaitMs = this.defaultDelayMs * 3;
    } else {
      this.maxWaitMs = 0;
    }

    this.pendingMaxAgeMs = Math.max(0, opts.pendingMaxAgeMs ?? 86_400_000);
    this.startupGraceMs = Math.max(0, opts.startupGraceMs ?? 15_000);
    this.sleepJumpThresholdMs = Math.max(0, opts.sleepJumpThresholdMs ?? 60_000);
    this.reactionCancelScope = opts.reactionCancelScope ?? 'up_to_message';
    this.resolveDelayMsFn = opts.resolveDelayMs;
    this.beforeDispatchFn = opts.beforeDispatch;
    this.dedupeCacheSize = opts.dedupeCacheSize ?? 2000;
    this.store = opts.store ?? new MemoryPendingStore();
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger;
    this.onDue = opts.onDue;
  }

  /** 保存状態を復元し、滞留期限切れ破棄と起動猶予を適用してタイマー監視を開始する */
  start(): void {
    if (this.started) return;
    this.started = true;
    const now = this.clock.now();
    const saved = this.store.load();
    const combinedRaw = [...(saved.pending ?? []), ...(saved.sending ?? [])];
    let dirty = (saved.sending?.length ?? 0) > 0 || saved.version === 1;

    for (const rawGroup of combinedRaw) {
      const group = normalizeLoadedGroup(rawGroup as Partial<PendingGroup>, this.defaultDelayMs);
      if (!group) {
        dirty = true;
        continue;
      }
      if (this.pendingMaxAgeMs > 0 && now - group.lastSeenAt > this.pendingMaxAgeMs) {
        this.stats.expiredStale += 1;
        dirty = true;
        continue;
      }

      if (group.deadline <= now) {
        group.restoredAfterRestart = true;
        group.deadline = now + this.startupGraceMs;
        dirty = true;
      }

      const existing = this.pending.get(group.conversationKey);
      if (existing) {
        const existingIds = new Set(existing.messages.map((m) => m.message.id));
        for (const m of group.messages) {
          if (!existingIds.has(m.message.id)) {
            existing.messages.push(m);
            existingIds.add(m.message.id);
          }
        }
        existing.deadline = Math.min(existing.deadline, group.deadline);
        existing.restoredAfterRestart = existing.restoredAfterRestart || group.restoredAfterRestart;
        dirty = true;
      } else {
        this.pending.set(group.conversationKey, group);
      }

      for (const m of group.messages) {
        this.rememberMessageKey(`${group.conversationKey}:${m.message.id}`);
      }
    }

    if (dirty) {
      this.persist();
    }
    this.processDue();
    this.schedule();
  }

  /** タイマーを停止する */
  stop(): void {
    this.started = false;
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** 送信中の非同期処理がすべて完了するまで待機する */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  /** 保留中のメッセージ総数を返す */
  pendingCount(): number {
    let total = 0;
    for (const g of this.pending.values()) {
      total += g.messages.length;
    }
    return total;
  }

  /** 現在の保留グループ一覧スナップショット */
  snapshot(): PendingGroup[] {
    return structuredClone([...this.pending.values()]);
  }

  getStats() {
    return {
      ...this.stats,
      pendingConversations: this.pending.size,
      pendingMessages: this.pendingCount(),
    };
  }

  /**
   * 転送対象メッセージを会話ごとの未反応 Sliding Window キューへ追加する。
   * 同一会話への後続通知対象メッセージ到着時は deadline を最後のメッセージから再延長する。
   */
  enqueue(event: NormalizedMessageEvent, reason: ForwardReason): 'added' | 'duplicate' {
    const dedupeKey = `${event.conversationKey}:${event.message.id}`;
    if (this.seenMessageKeys.has(dedupeKey)) {
      this.stats.deduplicated += 1;
      return 'duplicate';
    }

    const now = this.clock.now();
    const eventDelayMs = Math.max(
      0,
      this.resolveDelayMsFn ? this.resolveDelayMsFn(event, reason) : this.defaultDelayMs,
    );

    let group = this.pending.get(event.conversationKey);
    if (!group) {
      const maxDeadline =
        this.maxWaitMs > 0 ? now + Math.max(eventDelayMs, this.maxWaitMs) : null;
      group = {
        conversationKey: event.conversationKey,
        platform: event.platform,
        source: event.source,
        scope: event.scope,
        reason,
        guild: event.guild ? { ...event.guild } : null,
        channel: {
          id: event.channel.id,
          name: event.channel.name,
          parentId: event.channel.parentId ?? null,
        },
        firstSeenAt: now,
        lastSeenAt: now,
        deadline: now + eventDelayMs,
        maxDeadline,
        delayMs: eventDelayMs,
        messages: [],
      };
      this.pending.set(event.conversationKey, group);
    } else {
      group.lastSeenAt = now;
      group.delayMs = Math.min(group.delayMs, eventDelayMs);
      const nextDue = now + group.delayMs;
      group.deadline =
        group.maxDeadline !== null ? Math.min(nextDue, group.maxDeadline) : nextDue;
      delete group.restoredAfterRestart;

      if (REASON_PRIORITY[reason] > REASON_PRIORITY[group.reason]) {
        group.reason = reason;
      }
      if (event.guild && (!group.guild || (!group.guild.name && event.guild.name))) {
        group.guild = { ...event.guild };
      }
      if (event.channel.name && !group.channel.name) {
        group.channel.name = event.channel.name;
      }
      if (event.channel.parentId && !group.channel.parentId) {
        group.channel.parentId = event.channel.parentId;
      }
      if (group.scope === 'unknown' && event.scope !== 'unknown') {
        group.scope = event.scope;
      }
    }

    group.messages.push(structuredClone(event));
    this.rememberMessageKey(dedupeKey);
    this.stats.enqueued += 1;

    this.persist();
    this.schedule();
    return 'added';
  }

  /**
   * オーナー自身のリアルタイム返信を検知した際に、該当会話の保留バッチをすべてキャンセルする。
   */
  cancel(conversationKey: string): number {
    const group = this.pending.get(conversationKey);
    if (!group) return 0;
    this.pending.delete(conversationKey);
    this.stats.canceledByOwner += group.messages.length;
    this.persist();
    this.schedule();
    return group.messages.length;
  }

  /**
   * REST backfill 等で取得した自分返信の sortKey 以前（<= selfSortKey）の保留メッセージのみキャンセルする。
   */
  cancelIfOlderOrEqual(conversationKey: string, selfSortKey: string): number {
    const group = this.pending.get(conversationKey);
    if (!group) return 0;
    const beforeLen = group.messages.length;
    group.messages = group.messages.filter((m) => eventSortKey(m) > selfSortKey);
    const removed = beforeLen - group.messages.length;
    if (removed === 0) return 0;

    this.stats.canceledByOwner += removed;
    if (group.messages.length === 0) {
      this.pending.delete(conversationKey);
    }
    this.persist();
    this.schedule();
    return removed;
  }

  /**
   * リアクション付与・メッセージ起点スレッド作成・スレッド内返信などの反応シグナルにより、
   * 指定メッセージを対象（既定 `up_to_message` で対象以前をまとめて除外）に保留をキャンセルする。
   */
  cancelByActivity(opts: {
    conversationKey: string;
    targetMessageId: string;
    scope?: ReactionCancelScope;
  }): number {
    const group = this.pending.get(opts.conversationKey);
    if (!group) return 0;

    const targetMsg = group.messages.find((m) => m.message.id === opts.targetMessageId);
    if (!targetMsg) {
      // 保留メッセージ群に含まれない他人の雑談等へのリアクションは無視する
      return 0;
    }

    const cancelScope = opts.scope ?? this.reactionCancelScope;
    const beforeLen = group.messages.length;

    if (cancelScope === 'conversation') {
      group.messages = [];
    } else if (cancelScope === 'message_only') {
      group.messages = group.messages.filter((m) => m.message.id !== opts.targetMessageId);
    } else {
      const targetSortKey = eventSortKey(targetMsg);
      group.messages = group.messages.filter((m) => eventSortKey(m) > targetSortKey);
    }

    const removed = beforeLen - group.messages.length;
    if (removed === 0) return 0;

    this.stats.canceledByOwner += removed;
    this.stats.canceledByActivity += removed;
    if (group.messages.length === 0) {
      this.pending.delete(opts.conversationKey);
    }
    this.persist();
    this.schedule();
    return removed;
  }

  /**
   * parentId が未知の状態でスレッド内返信が到着した場合等のフォールバックとして、
   * 保留中グループ全体から対象 messageId を探索して反応キャンセルする。
   */
  cancelByTargetMessageId(targetMessageId: string, scope?: ReactionCancelScope): number {
    let totalRemoved = 0;
    for (const convKey of [...this.pending.keys()]) {
      totalRemoved += this.cancelByActivity({
        conversationKey: convKey,
        targetMessageId,
        scope,
      });
    }
    return totalRemoved;
  }

  /**
   * 待機中のメッセージが送信者により削除された場合、保留バッチから該当メッセージを取り除く。
   * バッチが空になった場合は送信予約自体を取り消す。
   */
  removeMessages(conversationKey: string, messageIds: readonly string[]): number {
    if (messageIds.length === 0) return 0;
    const group = this.pending.get(conversationKey);
    if (!group) return 0;

    const removeSet = new Set(messageIds);
    const beforeLen = group.messages.length;
    group.messages = group.messages.filter((m) => !removeSet.has(m.message.id));
    const removed = beforeLen - group.messages.length;
    if (removed === 0) return 0;

    if (group.messages.length === 0) {
      this.pending.delete(conversationKey);
    }
    this.persist();
    this.schedule();
    return removed;
  }

  private rememberMessageKey(key: string): void {
    this.seenMessageKeys.add(key);
    if (this.seenMessageKeys.size > this.dedupeCacheSize) {
      const oldest = this.seenMessageKeys.values().next().value;
      if (oldest !== undefined) {
        this.seenMessageKeys.delete(oldest);
      }
    }
  }

  private persist(): void {
    try {
      this.store.save({
        version: 2,
        pending: [...this.pending.values()],
        sending: [...this.sending],
      });
    } catch (err) {
      this.logger?.error('保留状態の保存に失敗しました', err);
    }
  }

  private reconcileAfterSleepJump(now: number): void {
    this.stats.sleepJumpsDetected += 1;
    let changed = false;

    for (const [convKey, group] of [...this.pending.entries()]) {
      if (this.pendingMaxAgeMs > 0 && now - group.lastSeenAt > this.pendingMaxAgeMs) {
        this.pending.delete(convKey);
        this.stats.expiredStale += 1;
        changed = true;
        continue;
      }
      if (group.deadline <= now) {
        group.restoredAfterRestart = true;
        group.deadline = now + this.startupGraceMs;
        changed = true;
      }
    }

    if (changed) {
      this.persist();
    }
  }

  private schedule(): void {
    if (!this.started) return;
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }

    let nextDeadline = Infinity;
    for (const group of this.pending.values()) {
      if (group.deadline < nextDeadline) {
        nextDeadline = group.deadline;
      }
    }
    if (nextDeadline === Infinity) return;

    const now = this.clock.now();
    const delay = Math.min(Math.max(nextDeadline - now, 0), MAX_TIMER_MS);
    this.scheduledAtMs = now;
    this.scheduledDelayMs = delay;

    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      const firedAt = this.clock.now();
      const drift = firedAt - (this.scheduledAtMs + this.scheduledDelayMs);
      if (this.sleepJumpThresholdMs > 0 && drift > this.sleepJumpThresholdMs) {
        this.reconcileAfterSleepJump(firedAt);
      }
      this.processDue();
      this.schedule();
    }, delay);
  }

  private processDue(): void {
    const now = this.clock.now();
    const dueGroups = [...this.pending.values()].filter((g) => g.deadline <= now);
    if (dueGroups.length === 0) return;

    for (const g of dueGroups) {
      this.pending.delete(g.conversationKey);
      this.sending.add(g);
    }
    this.persist();

    for (const g of dueGroups) {
      this.dispatch(g);
    }
  }

  private dispatch(group: PendingGroup): void {
    const task = (async () => {
      try {
        let targetGroup: PendingGroup | null = group;
        if (this.beforeDispatchFn) {
          targetGroup = await this.beforeDispatchFn(structuredClone(group));
        }
        if (!targetGroup || targetGroup.messages.length === 0) {
          this.stats.canceledByBeforeDispatch += group.messages.length;
          return;
        }
        const waitedMs = Math.max(this.clock.now() - targetGroup.firstSeenAt, 0);
        this.stats.dispatchedBatches += 1;
        await this.onDue({ group: targetGroup, waitedMs });
      } catch (err) {
        this.logger?.error(`会話 ${group.conversationKey} の送信処理で例外が発生しました`, err);
      }
    })().finally(() => {
      this.sending.delete(group);
      this.inFlight.delete(task);
      this.persist();
    });

    this.inFlight.add(task);
  }
}
