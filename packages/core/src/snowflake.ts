// Discord Snowflake (64bit 符号なし整数) ⇔ 辞書順ソートキー変換・ジャンプ URL 生成ユーティリティ
// ブラウザ拡張からも安全に利用できるよう Node 依存を持たない純粋実装とする。

import type { ConversationScope } from './schema.js';

/** Discord Snowflake のエポック（2015-01-01T00:00:00.000Z） */
export const DISCORD_EPOCH_MS = 1420070400000n;

/** 先頭到達区間（最古メッセージより前）を表現する下限ソートキー */
export const MIN_SNOWFLAKE_SORT_KEY = 'sf:00000000000000000000';

const SNOWFLAKE_PATTERN = /^\d{15,22}$/;

/**
 * 文字列が Discord 互換の数値 Snowflake ID か判定する。
 */
export function isSnowflakeId(value: string | null | undefined): value is string {
  return typeof value === 'string' && SNOWFLAKE_PATTERN.test(value);
}

/**
 * Snowflake ID を 20 桁ゼロ埋め辞書順ソートキーへ変換する。
 * SQLite の TEXT 比較で 64bit 数値順と完全一致し、JS の 53bit 浮動小数点精度劣化を回避する。
 */
export function snowflakeToSortKey(snowflakeId: string): string {
  return `sf:${snowflakeId.padStart(20, '0')}`;
}

/**
 * Snowflake ソートキーから先頭ゼロを除いた元の Snowflake ID 文字列へ戻す。
 */
export function sortKeyToSnowflake(sortKey: string): string | null {
  if (!sortKey.startsWith('sf:')) return null;
  const digits = sortKey.slice(3).replace(/^0+/, '');
  return digits.length > 0 ? digits : '0';
}

/**
 * メッセージ ID とタイムスタンプからマルチ SNS 共通のソートキーを構築する。
 * - Snowflake 形式の ID: `sf:<20桁ゼロ埋め>`
 * - 非 Snowflake ID（LINE やテスト用 ID 等）: `ts:<ISO-8601 UTC>:<id>`
 */
export function buildMessageSortKey(
  messageId: string,
  timestampIso?: string | null,
  capturedAtIso?: string,
): { sortKey: string; isSnowflake: boolean } {
  if (isSnowflakeId(messageId)) {
    return {
      sortKey: snowflakeToSortKey(messageId),
      isSnowflake: true,
    };
  }

  const rawTs = timestampIso ?? capturedAtIso ?? '';
  let normalizedTs = '0000-00-00T00:00:00.000Z';
  if (rawTs) {
    const parsed = Date.parse(rawTs);
    if (!Number.isNaN(parsed)) {
      normalizedTs = new Date(parsed).toISOString();
    } else {
      normalizedTs = rawTs;
    }
  }

  return {
    sortKey: `ts:${normalizedTs}:${messageId}`,
    isSnowflake: false,
  };
}

/**
 * Unix ミリ秒から Discord Snowflake 境界値を生成する。
 * `upperBound = true` のときは同一ミリ秒内の最大下位ビット（0x3fffff）を立てる。
 */
export function timestampMsToSnowflake(timestampMs: number, upperBound = false): string {
  const safeMs = BigInt(Math.max(0, Math.floor(timestampMs)));
  if (safeMs <= DISCORD_EPOCH_MS) {
    return '0';
  }
  const shifted = (safeMs - DISCORD_EPOCH_MS) << 22n;
  return (upperBound ? shifted | 0x3fffffn : shifted).toString(10);
}

/**
 * Discord Snowflake ID から作成時刻（ISO-8601 UTC）を逆算する。
 */
export function snowflakeToTimestampIso(snowflakeId: string): string | null {
  if (!isSnowflakeId(snowflakeId)) return null;
  try {
    const ms = Number((BigInt(snowflakeId) >> 22n) + DISCORD_EPOCH_MS);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

/**
 * ソートキー（Snowflake または ts:...）から概算 ISO 時刻を取得する。
 */
export function sortKeyToTimestampIso(sortKey: string): string | null {
  if (sortKey === MIN_SNOWFLAKE_SORT_KEY) return null;
  if (sortKey.startsWith('sf:')) {
    const sf = sortKeyToSnowflake(sortKey);
    return sf && sf !== '0' ? snowflakeToTimestampIso(sf) : null;
  }
  if (sortKey.startsWith('ts:')) {
    // ts:2026-11-24T12:00:00.000Z:id
    const isoCandidate = sortKey.slice(3, 27);
    return Number.isNaN(Date.parse(isoCandidate)) ? null : isoCandidate;
  }
  return null;
}

/**
 * Discord のチャンネルまたは特定メッセージへのジャンプ URL を安全に生成する。
 * Guild 不明かつ DM 未確定（scope === 'unknown'）の場合は誤リンク防止のため null を返す。
 */
export function buildDiscordJumpUrl(opts: {
  guildId?: string | null;
  scope?: ConversationScope | null;
  channelId: string;
  messageId?: string | null;
}): string | null {
  const channelId = opts.channelId.trim();
  if (!channelId) return null;

  let guildSegment: string | null = null;
  if (typeof opts.guildId === 'string' && opts.guildId.trim().length > 0) {
    guildSegment = opts.guildId.trim();
  } else if (opts.scope === 'dm' || opts.scope === 'group') {
    guildSegment = '@me';
  }

  if (!guildSegment) {
    return null;
  }

  const msgId = typeof opts.messageId === 'string' && opts.messageId.trim().length > 0 ? opts.messageId.trim() : null;
  return msgId
    ? `https://discord.com/channels/${guildSegment}/${channelId}/${msgId}`
    : `https://discord.com/channels/${guildSegment}/${channelId}`;
}
