// conversationKey 単位の重複排除・30 分未反応 Sliding Window・反応キャンセル・スリープ/再起動耐性管理
// Clock と PendingStore を注入できる純粋設計とし、単体テストで決定的に検証できるようにしている。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ReactionCancelScope } from './filter.js';
import type { SafeLogger } from './sanitize.js';
import {
  resolveWebhookHandlingMeta,
  stripTransientAttachmentUrl,
  type ConversationScope,
  type ForwardReason,
  type GuildRef,
  type NormalizedMessageEvent,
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

export interface PendingMessageMeta {
  /** このメッセージ単体の転送理由 */
  reason: ForwardReason;
  /** このメッセージがキュー投入された時刻（epoch ms） */
  enqueuedAt: number;
  /** このメッセージに対して解決された待機時間（ms） */
  delayMs: number;
  /** ロール宛て通知時に一致した自分のロール ID 一覧 */
  matchedRoleIds?: string[];
  /** 同ロール他メンバー対応によるキャンセル対象か（DM / 個人宛て / 全員必須ロールは false） */
  peerCancelable: boolean;
}

export interface PendingHandlingState {
  ownerReplied: boolean;
  ownerReacted: boolean;
  peerHandled: boolean;
  archived: boolean;
  handledAt: number | null;
  signals: string[];
  handledMessageIds?: string[];
  peerHandledMessageIds?: string[];
}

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
  /** Plan A: オーナー返信・リアクション・同ロール他者対応状態（非機密メタのみ） */
  handling?: PendingHandlingState;
  /** メッセージ ID ごとの個別メタ（Phase 4 追加・任意フィールドで v2 後方互換） */
  itemMeta?: Record<string, PendingMessageMeta>;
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

  const sanitizedMessages = raw.messages.map((m) => {
    const cloned = structuredClone(m);
    if (cloned?.message && typeof cloned.message === 'object') {
      delete cloned.message.authorRoleIds;
      if (Array.isArray(cloned.message.attachments)) {
        cloned.message.attachments = cloned.message.attachments.map(stripTransientAttachmentUrl);
      }
    }
    return cloned;
  });

  const groupReason: ForwardReason = raw.reason ?? 'dm';
  const rawItemMeta = raw.itemMeta && typeof raw.itemMeta === 'object' ? raw.itemMeta : {};
  const itemMeta: Record<string, PendingMessageMeta> = {};
  for (const m of sanitizedMessages) {
    const existingMeta = rawItemMeta[m.message.id];
    if (existingMeta && typeof existingMeta === 'object') {
      itemMeta[m.message.id] = {
        reason: existingMeta.reason ?? groupReason,
        enqueuedAt:
          typeof existingMeta.enqueuedAt === 'number' && Number.isFinite(existingMeta.enqueuedAt)
            ? existingMeta.enqueuedAt
            : lastSeenAt,
        delayMs:
          typeof existingMeta.delayMs === 'number' && Number.isFinite(existingMeta.delayMs) && existingMeta.delayMs >= 0
            ? existingMeta.delayMs
            : delayMs,
        ...(Array.isArray(existingMeta.matchedRoleIds) && existingMeta.matchedRoleIds.length > 0
          ? { matchedRoleIds: [...existingMeta.matchedRoleIds] }
          : {}),
        peerCancelable: Boolean(existingMeta.peerCancelable),
      };
    } else {
      // 旧 v1 / itemMeta なし v2 ファイルの安全側フォールバック（誤キャンセル防止）
      itemMeta[m.message.id] = {
        reason: groupReason,
        enqueuedAt: lastSeenAt,
        delayMs,
        peerCancelable: false,
      };
    }
  }

  return {
    conversationKey: raw.conversationKey,
    platform: typeof raw.platform === 'string' ? raw.platform : 'discord',
    source: typeof raw.source === 'string' ? raw.source : 'browser-cdp',
    scope: raw.scope ?? 'unknown',
    reason: groupReason,
    guild: raw.guild ?? null,
    channel: raw.channel ?? { id: raw.conversationKey, name: null, parentId: null },
    firstSeenAt,
    lastSeenAt,
    deadline,
    maxDeadline,
    delayMs,
    ...(raw.restoredAfterRestart ? { restoredAfterRestart: true } : {}),
    ...(raw.handling && typeof raw.handling === 'object'
      ? {
          handling: {
            ownerReplied: Boolean(raw.handling.ownerReplied),
            ownerReacted: Boolean(raw.handling.ownerReacted),
            peerHandled: Boolean(raw.handling.peerHandled),
            archived: Boolean(raw.handling.archived),
            handledAt:
              typeof raw.handling.handledAt === 'number' && Number.isFinite(raw.handling.handledAt)
                ? raw.handling.handledAt
                : null,
            signals: Array.isArray(raw.handling.signals)
              ? raw.handling.signals.filter((s): s is string => typeof s === 'string')
              : [],
            ...(Array.isArray(raw.handling.handledMessageIds)
              ? {
                  handledMessageIds: raw.handling.handledMessageIds.filter(
                    (s): s is string => typeof s === 'string',
                  ),
                }
              : {}),
            ...(Array.isArray(raw.handling.peerHandledMessageIds)
              ? {
                  peerHandledMessageIds: raw.handling.peerHandledMessageIds.filter(
                    (s): s is string => typeof s === 'string',
                  ),
                }
              : {}),
          },
        }
      : {}),
    itemMeta,
    messages: sanitizedMessages,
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
  /** 連投・会話継続時の強制上限（ms）。既定 5,400,000（90 分）。0 は上限なし（純粋 Sliding Window） */
  maxWaitMs?: number;
  /** Plan A: 対応済み会話も handlingStatus 付きで配送するか（既定: true） */
  deliverHandled?: boolean;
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
  role_mention: 2,
  mention: 3,
  dm: 4,
};

export interface PeerCancelOptions {
  /** 発言・スレッド作成が発生した会話キー（スレッド連動時は親チャンネルの conversationKey） */
  conversationKey: string;
  /** 対応した他メンバーのユーザー ID（依頼者本人除外に必須） */
  responderAuthorId: string;
  /** 対応した他メンバーが保有するロール ID 配列 */
  responderRoleIds: readonly string[];
  /** 対象メッセージ ID を限定する場合（保留内への明示リプライ、またはスレッド起点キャンセル時） */
  targetMessageId?: string | null;
  /** このソートキーより前の保留メッセージのみ対象とする（通常発言・backfill 時） */
  beforeSortKey?: string | null;
  /** 明示リプライ時に同一依頼者の対象以前もまとめて消すか（既定: true） */
  includeEarlierFromSameAuthor?: boolean;
}

export interface EnqueueMeta {
  matchedRoleIds?: readonly string[];
  peerCancelable?: boolean;
}

const MAX_TIMER_MS = 60 * 1000;

function eventSortKey(event: NormalizedMessageEvent): string {
  return buildMessageSortKey(event.message.id, event.message.timestamp, event.message.capturedAt).sortKey;
}

function createEmptyHandling(): PendingHandlingState {
  return {
    ownerReplied: false,
    ownerReacted: false,
    peerHandled: false,
    archived: false,
    handledAt: null,
    signals: [],
    handledMessageIds: [],
    peerHandledMessageIds: [],
  };
}

function addUniqueStrings(target: string[], additions: readonly string[]): void {
  for (const val of additions) {
    if (val && !target.includes(val)) {
      target.push(val);
    }
  }
}

export class PendingTracker {
  private defaultDelayMs: number;
  private maxWaitMs: number;
  private pendingMaxAgeMs: number;
  private startupGraceMs: number;
  private readonly sleepJumpThresholdMs: number;
  private reactionCancelScope: ReactionCancelScope;
  private deliverHandled: boolean;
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
    canceledByPeer: 0,
    canceledByBeforeDispatch: 0,
    handledByOwner: 0,
    handledByActivity: 0,
    handledByPeer: 0,
    expiredStale: 0,
    sleepJumpsDetected: 0,
    dispatchedBatches: 0,
    dispatchedUnreplied: 0,
    dispatchedHandled: 0,
    flushedByMaxWait: 0,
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
      this.maxWaitMs = 5_400_000;
    }

    this.pendingMaxAgeMs = Math.max(0, opts.pendingMaxAgeMs ?? 86_400_000);
    this.startupGraceMs = Math.max(0, opts.startupGraceMs ?? 15_000);
    this.sleepJumpThresholdMs = Math.max(0, opts.sleepJumpThresholdMs ?? 60_000);
    this.reactionCancelScope = opts.reactionCancelScope ?? 'up_to_message';
    this.deliverHandled = opts.deliverHandled ?? true;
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
        existing.itemMeta = existing.itemMeta ?? {};
        for (const m of group.messages) {
          if (!existingIds.has(m.message.id)) {
            existing.messages.push(m);
            existingIds.add(m.message.id);
          }
          if (group.itemMeta?.[m.message.id] && !existing.itemMeta[m.message.id]) {
            existing.itemMeta[m.message.id] = group.itemMeta[m.message.id]!;
          }
        }
        existing.deadline = Math.min(existing.deadline, group.deadline);
        existing.restoredAfterRestart = existing.restoredAfterRestart || group.restoredAfterRestart;
        this.recomputeGroupAfterRemoval(existing);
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

  /** 実行中のタイミング設定（ホットリロード用）を即時更新する */
  updateTimingConfig(opts: {
    unrepliedDelayMs?: number;
    maxWaitMs?: number;
    pendingMaxAgeMs?: number;
    startupGraceMs?: number;
    reactionCancelScope?: ReactionCancelScope;
    deliverHandled?: boolean;
  }): void {
    if (opts.unrepliedDelayMs !== undefined && Number.isFinite(opts.unrepliedDelayMs)) {
      this.defaultDelayMs = Math.max(0, opts.unrepliedDelayMs);
    }
    if (opts.maxWaitMs !== undefined && Number.isFinite(opts.maxWaitMs)) {
      this.maxWaitMs = Math.max(0, opts.maxWaitMs);
    }
    if (opts.pendingMaxAgeMs !== undefined && Number.isFinite(opts.pendingMaxAgeMs)) {
      this.pendingMaxAgeMs = Math.max(0, opts.pendingMaxAgeMs);
    }
    if (opts.startupGraceMs !== undefined && Number.isFinite(opts.startupGraceMs)) {
      this.startupGraceMs = Math.max(0, opts.startupGraceMs);
    }
    if (opts.reactionCancelScope !== undefined) {
      this.reactionCancelScope = opts.reactionCancelScope;
    }
    if (opts.deliverHandled !== undefined) {
      this.deliverHandled = opts.deliverHandled;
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

  /** 指定会話の保留グループに指定メッセージ ID が含まれるか判定する */
  hasPendingMessage(conversationKey: string, messageId: string): boolean {
    const group = this.pending.get(conversationKey);
    if (!group) return false;
    return group.messages.some((m) => m.message.id === messageId);
  }

  getStats() {
    return {
      ...this.stats,
      deliverHandled: this.deliverHandled,
      maxWaitMs: this.maxWaitMs,
      pendingConversations: this.pending.size,
      pendingMessages: this.pendingCount(),
    };
  }

  /**
   * 転送対象メッセージを会話ごとの未反応 Sliding Window キューへ追加する。
   * 同一会話への後続通知対象メッセージ到着時は deadline を最後のメッセージから再延長する。
   */
  enqueue(
    event: NormalizedMessageEvent,
    reason: ForwardReason,
    meta?: EnqueueMeta,
  ): 'added' | 'duplicate' {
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

    const matchedRoleIds =
      meta?.matchedRoleIds && meta.matchedRoleIds.length > 0 ? [...meta.matchedRoleIds] : undefined;
    const itemMetaEntry: PendingMessageMeta = {
      reason,
      enqueuedAt: now,
      delayMs: eventDelayMs,
      ...(matchedRoleIds ? { matchedRoleIds } : {}),
      peerCancelable: Boolean(meta?.peerCancelable),
    };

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
        itemMeta: {
          [event.message.id]: itemMetaEntry,
        },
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

      // 新規トリガーメッセージ到着時は過去の対応済みステータスを未返信へ戻す（過去メッセージ分の handledMessageIds は保持）
      if (group.handling) {
        group.handling.ownerReplied = false;
        group.handling.ownerReacted = false;
        group.handling.peerHandled = false;
        group.handling.archived = false;
        group.handling.handledAt = null;
        group.handling.signals = [];
      }

      group.itemMeta = group.itemMeta ?? {};
      group.itemMeta[event.message.id] = itemMetaEntry;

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

    const cloned = structuredClone(event);
    if (cloned.message && typeof cloned.message === 'object') {
      // 第三者の所属ロール一覧および一過性ダウンロード URL は pending.json に絶対に保存しない
      delete cloned.message.authorRoleIds;
      if (Array.isArray(cloned.message.attachments)) {
        cloned.message.attachments = cloned.message.attachments.map(stripTransientAttachmentUrl);
      }
    }
    group.messages.push(cloned);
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
    this.recomputeGroupAfterRemoval(group);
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
    this.recomputeGroupAfterRemoval(group);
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

    this.recomputeGroupAfterRemoval(group);
    this.persist();
    this.schedule();
    return removed;
  }

  /**
   * 同ロールの他メンバーによる対応（通常発言・明示リプライ・スレッド起点対応）を検知した際、
   * 個人宛て・DM・全員必須ロールを残したまま該当ロール宛て保留のみ独立してキャンセルする。
   */
  cancelRoleMentionsByPeer(opts: PeerCancelOptions): number {
    if (!opts.responderAuthorId || opts.responderRoleIds.length === 0) {
      return 0;
    }
    const group = this.pending.get(opts.conversationKey);
    if (!group) return 0;

    const responderRoleSet = new Set(opts.responderRoleIds);
    const isEligiblePeerCancel = (m: NormalizedMessageEvent): boolean => {
      const meta = group.itemMeta?.[m.message.id];
      if (!meta || meta.reason !== 'role_mention' || !meta.peerCancelable) {
        return false;
      }
      if (!m.message.authorId || m.message.authorId === opts.responderAuthorId) {
        return false;
      }
      const matched = meta.matchedRoleIds ?? [];
      return matched.some((rid) => responderRoleSet.has(rid));
    };

    const removeIds = new Set<string>();

    if (opts.targetMessageId) {
      const targetMsg = group.messages.find((m) => m.message.id === opts.targetMessageId);
      if (!targetMsg || !isEligiblePeerCancel(targetMsg)) {
        return 0;
      }
      removeIds.add(targetMsg.message.id);

      if (opts.includeEarlierFromSameAuthor !== false && targetMsg.message.authorId) {
        const targetSortKey = eventSortKey(targetMsg);
        for (const m of group.messages) {
          if (
            m.message.id !== targetMsg.message.id &&
            m.message.authorId === targetMsg.message.authorId &&
            eventSortKey(m) <= targetSortKey &&
            isEligiblePeerCancel(m)
          ) {
            removeIds.add(m.message.id);
          }
        }
      }
    } else {
      for (const m of group.messages) {
        if (!isEligiblePeerCancel(m)) continue;
        if (opts.beforeSortKey && eventSortKey(m) >= opts.beforeSortKey) continue;
        removeIds.add(m.message.id);
      }
    }

    if (removeIds.size === 0) return 0;

    const beforeLen = group.messages.length;
    group.messages = group.messages.filter((m) => !removeIds.has(m.message.id));
    const removed = beforeLen - group.messages.length;
    if (removed === 0) return 0;

    this.stats.canceledByPeer += removed;
    this.recomputeGroupAfterRemoval(group);
    this.persist();
    if (this.started) {
      this.processDue();
    }
    this.schedule();
    return removed;
  }

  /**
   * parentId が未知のスレッド内発言・スレッド作成時に、全保留グループから起点メッセージを探索して
   * 同ロール他メンバー対応キャンセルを実行する。
   */
  cancelRoleMentionsByTargetMessageId(
    opts: Omit<PeerCancelOptions, 'conversationKey' | 'targetMessageId'> & { targetMessageId: string },
  ): number {
    let totalRemoved = 0;
    for (const convKey of [...this.pending.keys()]) {
      totalRemoved += this.cancelRoleMentionsByPeer({
        ...opts,
        conversationKey: convKey,
        includeEarlierFromSameAuthor: false,
      });
    }
    return totalRemoved;
  }

  private resetGroupQuietTimer(group: PendingGroup, now: number): void {
    group.lastSeenAt = Math.max(group.lastSeenAt, now);
    const nextDue = now + group.delayMs;
    group.deadline =
      group.maxDeadline !== null ? Math.min(nextDue, group.maxDeadline) : nextDue;
    delete group.restoredAfterRestart;
  }

  private ensureGroupHandling(group: PendingGroup): PendingHandlingState {
    if (!group.handling) {
      group.handling = createEmptyHandling();
    }
    if (!group.handling.handledMessageIds) group.handling.handledMessageIds = [];
    if (!group.handling.peerHandledMessageIds) group.handling.peerHandledMessageIds = [];
    return group.handling;
  }

  private allMessagesCovered(group: PendingGroup, handledIds: readonly string[]): boolean {
    if (group.messages.length === 0) return false;
    const set = new Set(handledIds);
    return group.messages.every((m) => set.has(m.message.id));
  }

  /**
   * Plan A: オーナーの返信を検知した際、保留グループを破棄せず `owner_replied` を記録し、
   * 最後のアクティビティからの静穏デバウンスタイマーを再延長する（maxDeadline 上限あり）。
   */
  markOwnerReplied(opts: {
    conversationKey: string;
    selfSortKey?: string;
    signal?: string;
    atMs?: number;
  }): boolean {
    const group = this.pending.get(opts.conversationKey);
    if (!group || group.messages.length === 0) return false;

    const now = opts.atMs ?? this.clock.now();
    const handling = this.ensureGroupHandling(group);
    const signal = opts.signal ?? 'owner_reply';

    if (opts.selfSortKey) {
      let latestTriggerSortKey = '';
      const coveredIds: string[] = [];
      for (const m of group.messages) {
        const sk = eventSortKey(m);
        if (sk > latestTriggerSortKey) latestTriggerSortKey = sk;
        if (sk <= opts.selfSortKey) {
          coveredIds.push(m.message.id);
        }
      }
      if (coveredIds.length === 0) {
        return false;
      }
      addUniqueStrings(handling.handledMessageIds!, coveredIds);
      if (opts.selfSortKey >= latestTriggerSortKey || this.allMessagesCovered(group, handling.handledMessageIds!)) {
        handling.ownerReplied = true;
        handling.handledAt = now;
        addUniqueStrings(handling.signals, [signal]);
      } else {
        // オーナー返信より後の新しいトリガーメッセージが残っている場合は未返信を維持
        return false;
      }
    } else {
      addUniqueStrings(
        handling.handledMessageIds!,
        group.messages.map((m) => m.message.id),
      );
      handling.ownerReplied = true;
      handling.handledAt = now;
      addUniqueStrings(handling.signals, [signal]);
    }

    this.stats.handledByOwner += 1;
    this.resetGroupQuietTimer(group, now);
    this.persist();
    if (this.started) {
      this.processDue();
    }
    this.schedule();
    return true;
  }

  /**
   * Plan A: オーナーのリアクション・スレッド作成・スレッド内返信を検知した際、保留グループを保持したまま
   * 対応状態を記録・昇格し、静穏デバウンスタイマーを再延長する。
   */
  markActivityHandled(opts: {
    conversationKey: string;
    targetMessageId: string;
    type: 'owner_replied' | 'owner_reacted';
    signal: string;
    scope?: ReactionCancelScope;
    atMs?: number;
  }): boolean {
    const group = this.pending.get(opts.conversationKey);
    if (!group || group.messages.length === 0) return false;

    const targetMsg = group.messages.find((m) => m.message.id === opts.targetMessageId);
    if (!targetMsg) {
      return false;
    }

    const now = opts.atMs ?? this.clock.now();
    const cancelScope = opts.scope ?? this.reactionCancelScope;
    const handling = this.ensureGroupHandling(group);

    let coveredIds: string[];
    if (cancelScope === 'conversation') {
      coveredIds = group.messages.map((m) => m.message.id);
    } else if (cancelScope === 'message_only') {
      coveredIds = [opts.targetMessageId];
    } else {
      const targetSortKey = eventSortKey(targetMsg);
      coveredIds = group.messages
        .filter((m) => eventSortKey(m) <= targetSortKey)
        .map((m) => m.message.id);
    }

    if (coveredIds.length === 0) return false;

    addUniqueStrings(handling.handledMessageIds!, coveredIds);
    const allCovered = cancelScope === 'conversation' || this.allMessagesCovered(group, handling.handledMessageIds!);

    if (allCovered) {
      if (opts.type === 'owner_replied') {
        handling.ownerReplied = true;
      } else {
        handling.ownerReacted = true;
      }
      handling.handledAt = now;
      addUniqueStrings(handling.signals, [opts.signal]);
    } else {
      addUniqueStrings(handling.signals, [`${opts.signal}_partial`]);
    }

    this.stats.handledByActivity += 1;
    this.stats.handledByOwner += 1;
    this.resetGroupQuietTimer(group, now);
    this.persist();
    if (this.started) {
      this.processDue();
    }
    this.schedule();
    return true;
  }

  /**
   * Plan A: parentId 未知のスレッド内返信等で全保留グループから起点メッセージを探して対応記録する。
   */
  markActivityHandledByTargetMessageId(opts: {
    targetMessageId: string;
    type: 'owner_replied' | 'owner_reacted';
    signal: string;
    scope?: ReactionCancelScope;
    atMs?: number;
  }): number {
    let updated = 0;
    for (const convKey of [...this.pending.keys()]) {
      if (
        this.markActivityHandled({
          conversationKey: convKey,
          targetMessageId: opts.targetMessageId,
          type: opts.type,
          signal: opts.signal,
          scope: opts.scope,
          atMs: opts.atMs,
        })
      ) {
        updated += 1;
      }
    }
    return updated;
  }

  /**
   * Plan A: 同ロール他メンバーの対応を検知した際、ロール宛て保留を削除せず `peer_handled` を記録し、
   * 静穏デバウンスタイマーを再延長する（個人メンションや DM が未対応のまま残る場合は `unreplied` を維持）。
   */
  markPeerHandledRoleMentions(opts: PeerCancelOptions & { atMs?: number }): number {
    if (!opts.responderAuthorId || opts.responderRoleIds.length === 0) {
      return 0;
    }
    const group = this.pending.get(opts.conversationKey);
    if (!group || group.messages.length === 0) return 0;

    const responderRoleSet = new Set(opts.responderRoleIds);
    const isEligiblePeerCancel = (m: NormalizedMessageEvent): boolean => {
      const meta = group.itemMeta?.[m.message.id];
      if (!meta || meta.reason !== 'role_mention' || !meta.peerCancelable) {
        return false;
      }
      if (!m.message.authorId || m.message.authorId === opts.responderAuthorId) {
        return false;
      }
      const matched = meta.matchedRoleIds ?? [];
      return matched.some((rid) => responderRoleSet.has(rid));
    };

    const matchedIds = new Set<string>();
    if (opts.targetMessageId) {
      const targetMsg = group.messages.find((m) => m.message.id === opts.targetMessageId);
      if (!targetMsg || !isEligiblePeerCancel(targetMsg)) {
        return 0;
      }
      matchedIds.add(targetMsg.message.id);
      if (opts.includeEarlierFromSameAuthor !== false && targetMsg.message.authorId) {
        const targetSortKey = eventSortKey(targetMsg);
        for (const m of group.messages) {
          if (
            m.message.id !== targetMsg.message.id &&
            m.message.authorId === targetMsg.message.authorId &&
            eventSortKey(m) <= targetSortKey &&
            isEligiblePeerCancel(m)
          ) {
            matchedIds.add(m.message.id);
          }
        }
      }
    } else {
      for (const m of group.messages) {
        if (!isEligiblePeerCancel(m)) continue;
        if (opts.beforeSortKey && eventSortKey(m) >= opts.beforeSortKey) continue;
        matchedIds.add(m.message.id);
      }
    }

    if (matchedIds.size === 0) return 0;

    const now = opts.atMs ?? this.clock.now();
    const handling = this.ensureGroupHandling(group);
    const matchedList = [...matchedIds];
    addUniqueStrings(handling.peerHandledMessageIds!, matchedList);
    addUniqueStrings(handling.handledMessageIds!, matchedList);

    if (this.allMessagesCovered(group, handling.handledMessageIds!)) {
      handling.peerHandled = true;
      handling.handledAt = now;
      addUniqueStrings(handling.signals, ['peer_handled']);
    } else {
      addUniqueStrings(handling.signals, ['peer_handled_partial']);
    }

    this.stats.handledByPeer += matchedList.length;
    this.resetGroupQuietTimer(group, now);
    this.persist();
    if (this.started) {
      this.processDue();
    }
    this.schedule();
    return matchedList.length;
  }

  /**
   * Plan A: parentId 未知のスレッド内発言・スレッド作成時に全保留グループへ peer_handled を記録する。
   */
  markPeerHandledRoleMentionsByTargetMessageId(
    opts: Omit<PeerCancelOptions, 'conversationKey' | 'targetMessageId'> & {
      targetMessageId: string;
      atMs?: number;
    },
  ): number {
    let totalMatched = 0;
    for (const convKey of [...this.pending.keys()]) {
      totalMatched += this.markPeerHandledRoleMentions({
        ...opts,
        conversationKey: convKey,
        includeEarlierFromSameAuthor: false,
      });
    }
    return totalMatched;
  }

  private recomputeGroupAfterRemoval(group: PendingGroup): void {
    if (group.messages.length === 0) {
      this.pending.delete(group.conversationKey);
      return;
    }

    const oldMeta = group.itemMeta ?? {};
    const nextMeta: Record<string, PendingMessageMeta> = {};
    let bestReason: ForwardReason = oldMeta[group.messages[0]!.message.id]?.reason ?? group.reason;
    let firstSeenAt = Infinity;
    let lastSeenAt = -Infinity;
    let minDelayMs = Infinity;

    for (const m of group.messages) {
      const meta = oldMeta[m.message.id] ?? {
        reason: group.reason,
        enqueuedAt: group.lastSeenAt,
        delayMs: group.delayMs,
        peerCancelable: false,
      };
      nextMeta[m.message.id] = meta;
      if (REASON_PRIORITY[meta.reason] > REASON_PRIORITY[bestReason]) {
        bestReason = meta.reason;
      }
      if (meta.enqueuedAt < firstSeenAt) firstSeenAt = meta.enqueuedAt;
      if (meta.enqueuedAt > lastSeenAt) lastSeenAt = meta.enqueuedAt;
      if (meta.delayMs < minDelayMs) minDelayMs = meta.delayMs;
    }

    group.itemMeta = nextMeta;
    group.reason = bestReason;
    if (Number.isFinite(firstSeenAt)) group.firstSeenAt = firstSeenAt;
    if (Number.isFinite(lastSeenAt)) group.lastSeenAt = lastSeenAt;
    if (Number.isFinite(minDelayMs)) group.delayMs = minDelayMs;

    const recalculatedDue = group.lastSeenAt + group.delayMs;
    const cappedDue =
      group.maxDeadline !== null ? Math.min(recalculatedDue, group.maxDeadline) : recalculatedDue;
    if (group.restoredAfterRestart) {
      group.deadline = Math.max(group.deadline, cappedDue);
    } else {
      group.deadline = cappedDue;
    }

    if (group.handling) {
      const remainingIdSet = new Set(group.messages.map((m) => m.message.id));
      if (group.handling.handledMessageIds) {
        group.handling.handledMessageIds = group.handling.handledMessageIds.filter((id) => remainingIdSet.has(id));
      }
      if (group.handling.peerHandledMessageIds) {
        group.handling.peerHandledMessageIds = group.handling.peerHandledMessageIds.filter((id) =>
          remainingIdSet.has(id),
        );
      }
    }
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
        const nowMs = this.clock.now();
        const waitedMs = Math.max(nowMs - targetGroup.firstSeenAt, 0);
        const handlingMeta = resolveWebhookHandlingMeta(targetGroup.handling);
        this.stats.dispatchedBatches += 1;
        if (handlingMeta.status === 'unreplied') {
          this.stats.dispatchedUnreplied += 1;
        } else {
          this.stats.dispatchedHandled += 1;
        }
        if (targetGroup.maxDeadline !== null && nowMs >= targetGroup.maxDeadline && nowMs - targetGroup.lastSeenAt < targetGroup.delayMs) {
          this.stats.flushedByMaxWait += 1;
        }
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
