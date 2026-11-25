// Snowflake ベースの連続取得カバレッジ区間導出・マージ・欠損期間（possibleGaps）評価ロジック
// ブラウザ・Node 双方で利用可能な純粋関数群。

import type {
  CoverageGap,
  CoverageIntervalRecord,
  CoverageObservation,
  OnlineSessionRecord,
} from './schema.js';
import {
  isSnowflakeId,
  MIN_SNOWFLAKE_SORT_KEY,
  snowflakeToSortKey,
  sortKeyToSnowflake,
  sortKeyToTimestampIso,
  timestampMsToSnowflake,
} from './snowflake.js';

/** クロックずれによる偽マージを防ぐための安全マージン（2 秒） */
const OBSERVED_HEAD_SAFETY_MARGIN_MS = 2000;

export interface RawCoverageInterval {
  startSortKey: string;
  endSortKey: string;
  startMessageId: string | null;
  endMessageId: string | null;
  includesBeginning: boolean;
  sourceKind: string;
  observedAt: string;
}

function maxSortKey(a: string, b: string): string {
  return a >= b ? a : b;
}

function minSortKey(a: string, b: string): string {
  return a <= b ? a : b;
}

/**
 * REST GET /channels/{id}/messages の観測メタ情報から連続カバレッジ区間を導出する。
 * 検索 API（/messages/search）や非 Snowflake 環境の不正入力に対しては null を返す。
 */
export function deriveIntervalFromObservation(obs: CoverageObservation): RawCoverageInterval | null {
  const observedMs = Date.parse(obs.observedAt);
  const safeObservedMs = Number.isNaN(observedMs)
    ? Date.now() - OBSERVED_HEAD_SAFETY_MARGIN_MS
    : observedMs - OBSERVED_HEAD_SAFETY_MARGIN_MS;
  const observedHeadSf = timestampMsToSnowflake(safeObservedMs, false);
  const observedHeadKey = snowflakeToSortKey(observedHeadSf);

  const hasOldest = isSnowflakeId(obs.oldestMessageId);
  const hasNewest = isSnowflakeId(obs.newestMessageId);
  const hasAnchor = isSnowflakeId(obs.anchorMessageId);

  if (obs.queryKind === 'latest') {
    const includesBeginning = obs.returnedCount < obs.requestedLimit;
    if (obs.returnedCount === 0) {
      return {
        startSortKey: MIN_SNOWFLAKE_SORT_KEY,
        endSortKey: observedHeadKey,
        startMessageId: null,
        endMessageId: null,
        includesBeginning: true,
        sourceKind: 'rest_latest',
        observedAt: obs.observedAt,
      };
    }
    if (!hasOldest || !hasNewest) return null;
    const startKey = includesBeginning ? MIN_SNOWFLAKE_SORT_KEY : snowflakeToSortKey(obs.oldestMessageId!);
    const endKey = maxSortKey(snowflakeToSortKey(obs.newestMessageId!), observedHeadKey);
    return {
      startSortKey: startKey,
      endSortKey: endKey,
      startMessageId: obs.oldestMessageId,
      endMessageId: obs.newestMessageId,
      includesBeginning,
      sourceKind: 'rest_latest',
      observedAt: obs.observedAt,
    };
  }

  if (obs.queryKind === 'before') {
    if (!hasAnchor) return null;
    const anchorKey = snowflakeToSortKey(obs.anchorMessageId!);
    const includesBeginning = obs.returnedCount < obs.requestedLimit;
    if (obs.returnedCount === 0) {
      return {
        startSortKey: MIN_SNOWFLAKE_SORT_KEY,
        endSortKey: anchorKey,
        startMessageId: null,
        endMessageId: obs.anchorMessageId,
        includesBeginning: true,
        sourceKind: 'rest_before',
        observedAt: obs.observedAt,
      };
    }
    if (!hasOldest) return null;
    const startKey = includesBeginning ? MIN_SNOWFLAKE_SORT_KEY : snowflakeToSortKey(obs.oldestMessageId!);
    return {
      startSortKey: minSortKey(startKey, anchorKey),
      endSortKey: anchorKey,
      startMessageId: obs.oldestMessageId,
      endMessageId: obs.anchorMessageId,
      includesBeginning,
      sourceKind: 'rest_before',
      observedAt: obs.observedAt,
    };
  }

  if (obs.queryKind === 'after') {
    if (!hasAnchor) return null;
    const anchorKey = snowflakeToSortKey(obs.anchorMessageId!);
    const reachedHead = obs.returnedCount < obs.requestedLimit;
    if (obs.returnedCount === 0) {
      return {
        startSortKey: anchorKey,
        endSortKey: maxSortKey(anchorKey, observedHeadKey),
        startMessageId: obs.anchorMessageId,
        endMessageId: obs.anchorMessageId,
        includesBeginning: false,
        sourceKind: 'rest_after',
        observedAt: obs.observedAt,
      };
    }
    if (!hasNewest) return null;
    const newestKey = snowflakeToSortKey(obs.newestMessageId!);
    const endKey = reachedHead ? maxSortKey(newestKey, observedHeadKey) : newestKey;
    return {
      startSortKey: minSortKey(anchorKey, newestKey),
      endSortKey: maxSortKey(anchorKey, endKey),
      startMessageId: obs.anchorMessageId,
      endMessageId: obs.newestMessageId,
      includesBeginning: false,
      sourceKind: 'rest_after',
      observedAt: obs.observedAt,
    };
  }

  if (obs.queryKind === 'around') {
    // 周辺ジャンプ取得（around=C&limit=50 等）は [oldest, newest] の連続窓を記録（先頭到達は保守的に false）
    if (obs.returnedCount === 0 || !hasOldest || !hasNewest) return null;
    const oldestKey = snowflakeToSortKey(obs.oldestMessageId!);
    const newestKey = snowflakeToSortKey(obs.newestMessageId!);
    return {
      startSortKey: minSortKey(oldestKey, newestKey),
      endSortKey: maxSortKey(oldestKey, newestKey),
      startMessageId: obs.oldestMessageId,
      endMessageId: obs.newestMessageId,
      includesBeginning: false,
      sourceKind: 'rest_around',
      observedAt: obs.observedAt,
    };
  }

  return null;
}

/**
 * 同一会話内の複数カバレッジ区間を重複・境界接触（next.start <= curr.end）で統合する。
 */
export function mergeCoverageIntervals(intervals: readonly RawCoverageInterval[]): RawCoverageInterval[] {
  if (intervals.length === 0) return [];

  const sorted = [...intervals].sort((a, b) => {
    const startCmp = a.startSortKey.localeCompare(b.startSortKey);
    if (startCmp !== 0) return startCmp;
    return a.endSortKey.localeCompare(b.endSortKey);
  });

  const merged: RawCoverageInterval[] = [];
  for (const item of sorted) {
    const normalized: RawCoverageInterval = {
      ...item,
      startSortKey: item.includesBeginning ? MIN_SNOWFLAKE_SORT_KEY : item.startSortKey,
    };
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push(normalized);
      continue;
    }

    // 重複または境界一致（例: [m1, B] と [B, m2]）なら 1 区間へ統合
    if (normalized.startSortKey <= prev.endSortKey) {
      const nextIncludesBeginning = prev.includesBeginning || normalized.includesBeginning;
      const nextStartKey = nextIncludesBeginning
        ? MIN_SNOWFLAKE_SORT_KEY
        : minSortKey(prev.startSortKey, normalized.startSortKey);
      const pickStartMsg =
        prev.startMessageId && normalized.startMessageId
          ? snowflakeToSortKey(prev.startMessageId) <= snowflakeToSortKey(normalized.startMessageId)
            ? prev.startMessageId
            : normalized.startMessageId
          : prev.startMessageId ?? normalized.startMessageId;

      const pickEndMsg =
        prev.endMessageId && normalized.endMessageId
          ? snowflakeToSortKey(prev.endMessageId) >= snowflakeToSortKey(normalized.endMessageId)
            ? prev.endMessageId
            : normalized.endMessageId
          : prev.endMessageId ?? normalized.endMessageId;

      const nextEndKey = maxSortKey(prev.endSortKey, normalized.endSortKey);
      prev.startSortKey = nextStartKey;
      prev.endSortKey = nextEndKey;
      prev.startMessageId = pickStartMsg;
      prev.endMessageId = pickEndMsg;
      prev.includesBeginning = nextIncludesBeginning;
      prev.sourceKind = prev.sourceKind === normalized.sourceKind ? prev.sourceKind : 'merged';
      prev.observedAt = prev.observedAt >= normalized.observedAt ? prev.observedAt : normalized.observedAt;
    } else {
      merged.push(normalized);
    }
  }

  return merged;
}

/**
 * ギャップなしのオンラインセッション区間を Snowflake ソートキー区間へ変換する。
 */
export function onlineSessionsToCoverageIntervals(
  sessions: readonly OnlineSessionRecord[],
): RawCoverageInterval[] {
  const result: RawCoverageInterval[] = [];
  for (const s of sessions) {
    if (s.hadDecodeGap) continue;
    const startMs = Date.parse(s.startedAt);
    const endIso = s.endedAt ?? s.lastSeenAt;
    const endMs = Date.parse(endIso);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) continue;

    const startSf = timestampMsToSnowflake(startMs, false);
    const endSf = timestampMsToSnowflake(endMs, true);
    result.push({
      startSortKey: snowflakeToSortKey(startSf),
      endSortKey: snowflakeToSortKey(endSf),
      startMessageId: null,
      endMessageId: null,
      includesBeginning: false,
      sourceKind: 'ws_online',
      observedAt: endIso,
    });
  }
  return mergeCoverageIntervals(result);
}

/**
 * RawCoverageInterval を API / MCP 応答用の CoverageIntervalRecord へ整形する。
 */
export function toCoverageIntervalRecord(item: RawCoverageInterval): CoverageIntervalRecord {
  const startTs =
    item.startMessageId && isSnowflakeId(item.startMessageId)
      ? sortKeyToTimestampIso(snowflakeToSortKey(item.startMessageId))
      : sortKeyToTimestampIso(item.startSortKey);
  const endTs =
    item.endMessageId && isSnowflakeId(item.endMessageId)
      ? sortKeyToTimestampIso(snowflakeToSortKey(item.endMessageId))
      : sortKeyToTimestampIso(item.endSortKey);

  return {
    startSortKey: item.startSortKey,
    endSortKey: item.endSortKey,
    startMessageId: item.startMessageId,
    endMessageId: item.endMessageId,
    startTimestamp: startTs,
    endTimestamp: endTs,
    includesBeginning: item.includesBeginning,
    sourceKind: item.sourceKind,
    observedAt: item.observedAt,
  };
}

/**
 * チャンネル個別の REST カバレッジ区間とグローバルな WS オンラインセッションを統合し、
 * 有効な連続区間一覧と欠損候補（possibleGaps）を算出する。
 */
export function evaluateEffectiveCoverage(opts: {
  channelIntervals: readonly RawCoverageInterval[];
  onlineSessions: readonly OnlineSessionRecord[];
  reachedBeginning: boolean;
  nowIso?: string;
}): {
  effectiveIntervals: RawCoverageInterval[];
  possibleGaps: CoverageGap[];
  hasActiveOnlineSession: boolean;
} {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const wsIntervals = onlineSessionsToCoverageIntervals(opts.onlineSessions);
  const hasActiveOnlineSession = opts.onlineSessions.some((s) => s.endedAt === null && !s.hadDecodeGap);

  const effectiveIntervals = mergeCoverageIntervals([...opts.channelIntervals, ...wsIntervals]);
  const possibleGaps: CoverageGap[] = [];

  if (effectiveIntervals.length === 0) {
    possibleGaps.push({
      from: null,
      to: nowIso,
      reason: 'no_coverage',
    });
    return { effectiveIntervals, possibleGaps, hasActiveOnlineSession };
  }

  const first = effectiveIntervals[0]!;
  if (!opts.reachedBeginning && !first.includesBeginning) {
    possibleGaps.push({
      from: null,
      to: sortKeyToTimestampIso(first.startSortKey),
      reason: 'before_earliest_capture',
    });
  }

  for (let i = 0; i < effectiveIntervals.length - 1; i += 1) {
    const curr = effectiveIntervals[i]!;
    const next = effectiveIntervals[i + 1]!;
    possibleGaps.push({
      from: sortKeyToTimestampIso(curr.endSortKey),
      to: sortKeyToTimestampIso(next.startSortKey),
      reason: 'between_intervals',
    });
  }

  // デコード欠損があったオンラインセッションを明示的に報告
  for (const s of opts.onlineSessions) {
    if (s.hadDecodeGap) {
      possibleGaps.push({
        from: s.startedAt,
        to: s.endedAt ?? s.lastSeenAt,
        reason: 'decode_gap',
      });
    }
  }

  const last = effectiveIntervals[effectiveIntervals.length - 1]!;
  const lastEndTs = sortKeyToTimestampIso(last.endSortKey);
  if (!hasActiveOnlineSession && lastEndTs) {
    const gapMs = Date.parse(nowIso) - Date.parse(lastEndTs);
    if (Number.isFinite(gapMs) && gapMs > 60_000) {
      possibleGaps.push({
        from: lastEndTs,
        to: nowIso,
        reason: 'ws_offline',
      });
    }
  }

  return { effectiveIntervals, possibleGaps, hasActiveOnlineSession };
}

/**
 * 指定 sortKey を包含する連続カバレッジ区間を検索する。
 */
export function findIntervalContainingSortKey(
  sortKey: string,
  intervals: readonly RawCoverageInterval[],
): RawCoverageInterval | null {
  for (const interval of intervals) {
    if (interval.startSortKey <= sortKey && sortKey <= interval.endSortKey) {
      return interval;
    }
  }
  return null;
}

/**
 * チャンネル区間レコードの終端 Snowflake ID を安全に取得するヘルパ。
 */
export function extractIntervalBounds(interval: RawCoverageInterval): {
  startMessageId: string | null;
  endMessageId: string | null;
  startTimestamp: string | null;
  endTimestamp: string | null;
} {
  return {
    startMessageId: interval.startMessageId ?? (interval.includesBeginning ? null : sortKeyToSnowflake(interval.startSortKey)),
    endMessageId: interval.endMessageId ?? sortKeyToSnowflake(interval.endSortKey),
    startTimestamp: sortKeyToTimestampIso(interval.startSortKey),
    endTimestamp: sortKeyToTimestampIso(interval.endSortKey),
  };
}
