// 転送対象判定フィルタ（SNS 非依存の純粋関数）
// 方針:
// - すべての捕捉メッセージはローカル履歴ストアへ保存する
// - Orca Bot への Webhook 転送対象は「リアルタイム新着（deliveryMode='realtime' && eventType='message_create'）」
//   かつ「自分以外」かつ「DM / 自分宛てメンション / 明示許可チャンネル」に限定する
// - 自分自身のリアルタイム新着送信を検知した場合は、対象会話の保留中バッチを自動キャンセルする

import type { ForwardReason, NormalizedMessageEvent } from './schema.js';

export interface FilterConfig {
  /** DM の新着を転送するか（既定: true） */
  includeDms: boolean;
  /** 自分宛てメンション・自分への返信を転送するか（既定: true） */
  includeMentions: boolean;
  /** Bot 送信メッセージを通知対象から除外するか（既定: true） */
  ignoreBots: boolean;
  /** 明示的に通知対象へ含めるチャンネル ID / conversationKey 一覧 */
  allowedChannelIds: readonly string[];
  /** 任意: アダプタ側で selfUserId が未取得のときに補完する自分のユーザー ID 一覧 */
  selfUserIds: readonly string[];
}

export const DEFAULT_FILTER_CONFIG: FilterConfig = {
  includeDms: true,
  includeMentions: true,
  ignoreBots: true,
  allowedChannelIds: [],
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
export function resolveMentionsSelf(event: NormalizedMessageEvent, selfUserIds: readonly string[]): boolean {
  if (event.message.mentionsSelf) {
    return true;
  }
  if (selfUserIds.length === 0) {
    return false;
  }
  if (event.message.mentionedUserIds.some((uid) => selfUserIds.includes(uid))) {
    return true;
  }
  if (event.message.repliedToUserId && selfUserIds.includes(event.message.repliedToUserId)) {
    return true;
  }
  return false;
}

/**
 * 指定イベントのチャンネル（または親チャンネル／conversationKey）が許可リストに含まれるか判定する。
 */
export function isAllowedChannel(event: NormalizedMessageEvent, allowedChannelIds: readonly string[]): boolean {
  if (allowedChannelIds.length === 0) {
    return false;
  }
  if (allowedChannelIds.includes(event.channel.id)) {
    return true;
  }
  if (event.channel.parentId && allowedChannelIds.includes(event.channel.parentId)) {
    return true;
  }
  if (allowedChannelIds.includes(event.conversationKey)) {
    return true;
  }
  return false;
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

  // REST 履歴取得（backfill）・検索結果（search）・編集イベントは文脈ストア保存のみ（Webhook 通知は発火しない）
  if (event.deliveryMode !== 'realtime' || event.eventType !== 'message_create') {
    return {
      action: 'store_only',
      reason: null,
      detail: 'リアルタイム新着（message_create）以外のため履歴保存のみ',
    };
  }

  // オーナー自身の送信は通知対象外とし、同一会話の保留中デバウンスを自動キャンセルする
  if (resolveIsSelf(event, effective.selfUserIds)) {
    return {
      action: 'cancel_pending',
      reason: null,
      detail: 'オーナー自身の返信を検知したため保留中バッチをキャンセル',
    };
  }

  // Bot 発言の除外（既定 ON）
  if (effective.ignoreBots && event.message.authorIsBot) {
    return {
      action: 'store_only',
      reason: null,
      detail: 'Bot 送信メッセージのため履歴保存のみ',
    };
  }

  // 転送条件 1: DM
  if (effective.includeDms && event.scope === 'dm') {
    return {
      action: 'forward',
      reason: 'dm',
      detail: 'DM のリアルタイム新着メッセージ',
    };
  }

  // 転送条件 2: 自分宛てメンション／返信
  if (effective.includeMentions && resolveMentionsSelf(event, effective.selfUserIds)) {
    return {
      action: 'forward',
      reason: 'mention',
      detail: '自分宛てメンションまたは返信',
    };
  }

  // 転送条件 3: 明示許可リストチャンネル
  if (isAllowedChannel(event, effective.allowedChannelIds)) {
    return {
      action: 'forward',
      reason: 'allowed_channel',
      detail: '明示指定チャンネル（allowlist）のリアルタイム新着メッセージ',
    };
  }

  return {
    action: 'store_only',
    reason: null,
    detail: '転送対象外（通常チャンネル）のため履歴保存のみ',
  };
}
