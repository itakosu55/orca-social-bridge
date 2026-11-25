// conversationKey 単位の重複排除・連投デバウンス・オーナー返信キャンセル管理
// Clock と PendingStore を注入できる純粋設計とし、単体テストで決定的に検証できるようにしている。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SafeLogger } from './sanitize.js';
import type {
  ConversationScope,
  ForwardReason,
  GuildRef,
  NormalizedMessageEvent,
} from './schema.js';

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
  maxDeadline: number;
  messages: NormalizedMessageEvent[];
}

export interface StoredPendingState {
  version: 1;
  pending: PendingGroup[];
  sending: PendingGroup[];
}

export interface PendingStore {
  load(): StoredPendingState;
  save(state: StoredPendingState): void;
}

export const emptyPendingState = (): StoredPendingState => ({
  version: 1,
  pending: [],
  sending: [],
});

/** メモリ上の保留ストア（テストおよびファイル保存無効時用） */
export class MemoryPendingStore implements PendingStore {
  constructor(public state: StoredPendingState = emptyPendingState()) {}

  load(): StoredPendingState {
    return structuredClone(this.state);
  }

  save(state: StoredPendingState): void {
    this.state = structuredClone(state);
  }
}

/** 一時ファイル＋リネームによる原子的 JSON ファイル保存ストア */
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
      const parsed = JSON.parse(raw) as Partial<StoredPendingState>;
      if (parsed.version !== 1 || !Array.isArray(parsed.pending)) {
        throw new Error('保留ファイル形式が不正です');
      }
      return {
        version: 1,
        pending: parsed.pending,
        sending: Array.isArray(parsed.sending) ? parsed.sending : [],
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
  /** 連投をまとめるデバウンス待機時間（ms） */
  debounceMs: number;
  /** 連投が続いても必ず送信する最大待機時間（ms）。既定は debounceMs * 3 */
  maxWaitMs?: number;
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

const MAX_TIMER_MS = 60 * 60 * 1000;

export class PendingTracker {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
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
  private started = false;

  private stats = {
    enqueued: 0,
    deduplicated: 0,
    canceledByOwner: 0,
    dispatchedBatches: 0,
  };

  constructor(opts: PendingTrackerOptions) {
    this.debounceMs = Math.max(0, opts.debounceMs);
    this.maxWaitMs = Math.max(this.debounceMs, opts.maxWaitMs ?? this.debounceMs * 3);
    this.dedupeCacheSize = opts.dedupeCacheSize ?? 2000;
    this.store = opts.store ?? new MemoryPendingStore();
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger;
    this.onDue = opts.onDue;
  }

  /** 保存状態を復元してタイマー監視を開始する */
  start(): void {
    if (this.started) return;
    this.started = true;
    const saved = this.store.load();
    for (const g of saved.pending) {
      this.pending.set(g.conversationKey, g);
      for (const m of g.messages) {
        this.rememberMessageKey(`${g.conversationKey}:${m.message.id}`);
      }
    }
    for (const g of saved.sending) {
      this.sending.add(g);
      this.dispatch(g);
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
   * 転送対象メッセージを会話ごとのデバウンスキューへ追加する。
   * 同一会話への連投は deadline を debounceMs 分だけ延長（maxDeadline 上限）して 1 バッチにまとめる。
   */
  enqueue(event: NormalizedMessageEvent, reason: ForwardReason): 'added' | 'duplicate' {
    const dedupeKey = `${event.conversationKey}:${event.message.id}`;
    if (this.seenMessageKeys.has(dedupeKey)) {
      this.stats.deduplicated += 1;
      return 'duplicate';
    }

    const now = this.clock.now();
    let group = this.pending.get(event.conversationKey);
    if (!group) {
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
        deadline: now + this.debounceMs,
        maxDeadline: now + this.maxWaitMs,
        messages: [],
      };
      this.pending.set(event.conversationKey, group);
    } else {
      group.lastSeenAt = now;
      group.deadline = Math.min(now + this.debounceMs, group.maxDeadline);
      if (REASON_PRIORITY[reason] > REASON_PRIORITY[group.reason]) {
        group.reason = reason;
      }
      if (event.guild && (!group.guild || (!group.guild.name && event.guild.name))) {
        group.guild = { ...event.guild };
      }
      if (event.channel.name && !group.channel.name) {
        group.channel.name = event.channel.name;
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
   * オーナー自身の返信を検知した際に、該当会話の保留バッチをすべてキャンセルする。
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
   * デバウンス待機中のメッセージが送信者により削除された場合、保留バッチから該当メッセージを取り除く。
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
        version: 1,
        pending: [...this.pending.values()],
        sending: [...this.sending],
      });
    } catch (err) {
      this.logger?.error('保留状態の保存に失敗しました', err);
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

    const delay = Math.min(Math.max(nextDeadline - this.clock.now(), 0), MAX_TIMER_MS);
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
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
    const waitedMs = Math.max(this.clock.now() - group.firstSeenAt, 0);
    this.stats.dispatchedBatches += 1;

    const task = (async () => {
      try {
        await this.onDue({ group, waitedMs });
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
