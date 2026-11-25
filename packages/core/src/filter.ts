// 転送対象判定フィルタおよび待機時間オーバーライド解決（SNS 非依存の純粋関数）
// 方針:
// - すべての捕捉メッセージはローカル履歴ストア（SQLite + FTS5）へ常に保存する
// - Orca Bot への Webhook 転送対象は「リアルタイム新着（deliveryMode='realtime' && eventType='message_create'）」
//   かつ「自分以外」かつ「明示除外・Bot 除外を通過」かつ「DM（グループ DM 含む）/ 許可サーバーメンション / 明示許可チャンネル」に限定する
// - サーバーメンションは既定オプトイン（mentionGuildMode='allowlist', allowedGuildIds=[]）とする
// - 自分自身のリアルタイム新着送信を検知した場合は、対象会話の保留中バッチを自動キャンセルする

import type { ForwardReason, NormalizedMessageEvent } from './schema.js';

export type MentionGuildMode = 'allowlist' | 'all';
export type ReactionCancelScope = 'up_to_message' | 'message_only' | 'conversation';

export interface TimingOverridesConfig {
  byReason?: Partial<Record<ForwardReason, number>>;
  byGuildId?: Record<string, number>;
  byChannelId?: Record<string, number>;
}

export interface TimingConfig {
  /** 最後の通知対象メッセージから Webhook 発火までの待機時間（ms）。既定 1,800,000（30 分） */
  unrepliedDelayMs: number;
  /** 連投時の強制上限（ms）。0 は上限なし（純粋 Sliding Window） */
  maxWaitMs: number;
  /** 再起動・スリープ復帰時にこれ以上古い保留を破棄する上限（ms）。0 は無制限。既定 24 時間 */
  pendingMaxAgeMs: number;
  /** 再起動・スリープ復帰時に超過済み保留を即発火せず待機する猶予時間（ms）。既定 15 秒 */
  startupGraceMs: number;
  /** 複数保留時の部分リアクション／スレッド作成キャンセル範囲 */
  reactionCancelScope: ReactionCancelScope;
  overrides?: TimingOverridesConfig;
}

export const DEFAULT_TIMING_CONFIG: TimingConfig = {
  unrepliedDelayMs: 1_800_000,
  maxWaitMs: 0,
  pendingMaxAgeMs: 86_400_000,
  startupGraceMs: 15_000,
  reactionCancelScope: 'up_to_message',
  overrides: {},
};

export interface FilterConfig {
  /** DM の新着を転送するか（既定: true） */
  includeDms: boolean;
  /** グループ DM（Discord type=3 等）を DM として転送するか（既定: true） */
  includeGroupDms: boolean;
  /** DM 通知から除外するチャンネル ID / conversationKey 一覧 */
  dmExcludeChannelIds: readonly string[];
  /** 自分宛てメンション・自分への返信を転送するか（既定: true） */
  includeMentions: boolean;
  /** サーバーメンションの許可モード（既定: 'allowlist' = オプトイン制） */
  mentionGuildMode: MentionGuildMode;
  /** 自分の発言への返信もメンション扱いとして転送するか（既定: true） */
  includeMentionReplies: boolean;
  /** mentionGuildMode='allowlist' 時にメンション通知を許可するサーバー ID 一覧 */
  allowedGuildIds: readonly string[];
  /** 明示的に通知対象へ含めるチャンネル ID / conversationKey 一覧 */
  allowedChannelIds: readonly string[];
  /** 通知から強制除外するサーバー ID 一覧（常に許可より優先） */
  excludeGuildIds: readonly string[];
  /** 通知から強制除外するチャンネル ID / 親チャンネル ID / conversationKey 一覧 */
  excludeChannelIds: readonly string[];
  /** 通知から強制除外する送信者 ID 一覧 */
  excludeAuthorIds: readonly string[];
  /** Bot 送信メッセージを通知対象から除外するか（既定: true） */
  ignoreBots: boolean;
  /** ignoreBots=true でも例外的に通知を許可する特定 Bot のユーザー ID 一覧 */
  allowedBotAuthorIds: readonly string[];
  /** 任意: アダプタ側で selfUserId が未取得のときに補完する自分のユーザー ID 一覧 */
  selfUserIds: readonly string[];
}

export const DEFAULT_FILTER_CONFIG: FilterConfig = {
  includeDms: true,
  includeGroupDms: true,
  dmExcludeChannelIds: [],
  includeMentions: true,
  mentionGuildMode: 'allowlist',
  includeMentionReplies: true,
  allowedGuildIds: [],
  allowedChannelIds: [],
  excludeGuildIds: [],
  excludeChannelIds: [],
  excludeAuthorIds: [],
  ignoreBots: true,
  allowedBotAuthorIds: [],
  selfUserIds: [],
};

export interface FilterDecision {
  action: 'forward' | 'cancel_pending' | 'store_only';
  reason: ForwardReason | null;
  detail: string;
}

/**
 * メッセージが「オーナー（自分）自身」による送信かを判定する。
 */
export function resolveIsSelf(event: NormalizedMessageEvent, selfUserIds: readonly string[]): boolean {
  if (event.message.isSelf) {
    return true;
  }
  if (event.message.authorId && selfUserIds.includes(event.message.authorId)) {
    return true;
  }
  return false;
}

/**
 * メッセージが「自分宛てメンションまたは自分の発言への返信」かを判定する。
 */
export function resolveMentionsSelf(
  event: NormalizedMessageEvent,
  selfUserIds: readonly string[],
  includeReplies = true,
): boolean {
  if (event.message.mentionsSelf) {
    if (includeReplies) return true;
    // 返信をメンション扱いしない設定の場合、明示的メンション配列またはテキストメンションがあれば許可し、純粋返信のみ除外する
    const isPureReply =
      event.message.referenceType === 'reply' &&
      event.message.repliedToUserId !== null &&
      event.message.mentionedUserIds.length === 0;
    if (!isPureReply) {
      return true;
    }
  }
  if (selfUserIds.length === 0) {
    return false;
  }
  if (event.message.mentionedUserIds.some((uid) => selfUserIds.includes(uid))) {
    return true;
  }
  if (includeReplies && event.message.repliedToUserId && selfUserIds.includes(event.message.repliedToUserId)) {
    return true;
  }
  return false;
}

/**
 * チャンネル ID・親チャンネル ID・conversationKey のいずれかが指定 ID リストに含まれるか判定する。
 */
export function matchesChannelOrParent(event: NormalizedMessageEvent, ids: readonly string[]): boolean {
  if (ids.length === 0) {
    return false;
  }
  if (ids.includes(event.channel.id)) {
    return true;
  }
  if (event.channel.parentId && ids.includes(event.channel.parentId)) {
    return true;
  }
  if (ids.includes(event.conversationKey)) {
    return true;
  }
  return false;
}

/**
 * 指定イベントのチャンネル（または親チャンネル／conversationKey）が許可リストに含まれるか判定する。
 */
export function isAllowedChannel(event: NormalizedMessageEvent, allowedChannelIds: readonly string[]): boolean {
  return matchesChannelOrParent(event, allowedChannelIds);
}

/**
 * イベントと通知理由に対する待機時間（ms）を優先順位（channelId > guildId > reason > default）で解決する。
 */
export function resolveDelayMs(
  event: NormalizedMessageEvent,
  reason: ForwardReason,
  timing: Pick<TimingConfig, 'unrepliedDelayMs' | 'overrides'> = DEFAULT_TIMING_CONFIG,
): number {
  const overrides = timing.overrides;
  const byChannel = overrides?.byChannelId;
  if (byChannel) {
    const candidates = [event.channel.id, event.conversationKey, event.channel.parentId].filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
    for (const key of candidates) {
      const val = byChannel[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        return Math.floor(val);
      }
    }
  }

  const byGuild = overrides?.byGuildId;
  if (byGuild && event.guild?.id) {
    const val = byGuild[event.guild.id];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.floor(val);
    }
  }

  const byReason = overrides?.byReason;
  if (byReason) {
    const val = byReason[reason];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.floor(val);
    }
  }

  return Math.max(0, Math.floor(timing.unrepliedDelayMs));
}

/**
 * 正規化イベントに対する転送／キャンセル／保存のみの方針を返す。
 */
export function evaluateMessageEvent(
  event: NormalizedMessageEvent,
  config: Partial<FilterConfig> = {},
): FilterDecision {
  const effective: FilterConfig = {
    ...DEFAULT_FILTER_CONFIG,
    ...config,
  };

  // 1. REST 履歴取得（backfill）・検索結果（search）・編集イベントは文脈ストア保存のみ（Webhook 通知は発火しない）
  if (event.deliveryMode !== 'realtime' || event.eventType !== 'message_create') {
    return {
      action: 'store_only',
      reason: null,
      detail: 'リアルタイム新着（message_create）以外のため履歴保存のみ',
    };
  }

  // 2. オーナー自身の送信は通知対象外とし、同一会話の保留中タイマーを自動キャンセルする
  if (resolveIsSelf(event, effective.selfUserIds)) {
    return {
      action: 'cancel_pending',
      reason: null,
      detail: 'オーナー自身の返信を検知したため保留中バッチをキャンセル',
    };
  }

  // 3. 明示除外（送信者・チャンネル・サーバー）は常に許可ルールより優先する
  if (event.message.authorId && effective.excludeAuthorIds.includes(event.message.authorId)) {
    return {
      action: 'store_only',
      reason: null,
      detail: '除外指定ユーザー（excludeAuthorIds）のため履歴保存のみ',
    };
  }
  if (matchesChannelOrParent(event, effective.excludeChannelIds)) {
    return {
      action: 'store_only',
      reason: null,
      detail: '除外指定チャンネル（excludeChannelIds）のため履歴保存のみ',
    };
  }
  if (event.guild?.id && effective.excludeGuildIds.includes(event.guild.id)) {
    return {
      action: 'store_only',
      reason: null,
      detail: '除外指定サーバー（excludeGuildIds）のため履歴保存のみ',
    };
  }

  // 4. Bot 発言の除外（既定 ON、allowedBotAuthorIds のみ例外許可）
  if (effective.ignoreBots && event.message.authorIsBot) {
    const isAllowedBot = Boolean(
      event.message.authorId && effective.allowedBotAuthorIds.includes(event.message.authorId),
    );
    if (!isAllowedBot) {
      return {
        action: 'store_only',
        reason: null,
        detail: 'Bot 送信メッセージのため履歴保存のみ',
      };
    }
  }

  // 5. DM / グループ DM
  const isDmTarget = event.scope === 'dm' || (event.scope === 'group' && effective.includeGroupDms);
  if (effective.includeDms && isDmTarget && !matchesChannelOrParent(event, effective.dmExcludeChannelIds)) {
    return {
      action: 'forward',
      reason: 'dm',
      detail: event.scope === 'group' ? 'グループ DM のリアルタイム新着メッセージ' : 'DM のリアルタイム新着メッセージ',
    };
  }

  // 6. サーバーメンション・自分への返信（既定は allowlist オプトイン）
  if (
    effective.includeMentions &&
    resolveMentionsSelf(event, effective.selfUserIds, effective.includeMentionReplies)
  ) {
    if (event.scope === 'guild') {
      const guildAllowed =
        effective.mentionGuildMode === 'all' ||
        Boolean(event.guild?.id && effective.allowedGuildIds.includes(event.guild.id));
      if (guildAllowed) {
        return {
          action: 'forward',
          reason: 'mention',
          detail: '許可サーバーでの自分宛てメンションまたは返信',
        };
      }
    } else if (event.scope === 'unknown' && effective.mentionGuildMode === 'all') {
      return {
        action: 'forward',
        reason: 'mention',
        detail: '自分宛てメンションまたは返信',
      };
    }
  }

  // 7. 明示許可リストチャンネル（サーバー全体がオプトイン外でも通過）
  if (isAllowedChannel(event, effective.allowedChannelIds)) {
    return {
      action: 'forward',
      reason: 'allowed_channel',
      detail: '明示指定チャンネル（allowedChannels）のリアルタイム新着メッセージ',
    };
  }

  // 8. 上記以外はローカル DB 保存のみ
  return {
    action: 'store_only',
    reason: null,
    detail: '転送対象外（通常チャンネルまたはオプトイン外サーバー）のため履歴保存のみ',
  };
}
