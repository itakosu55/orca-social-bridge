// 全文検索クエリの安全な構文解析（FTS5 trigram + 1〜2文字 LIKE フォールバック振分）
// ユーザー入力や外部テキストに含まれる FTS5 構文文字（- / * / : / OR / NOT 等）による
// 構文エラー・インジェクションを構造的に防止する。

import { safeTruncate } from './sanitize.js';

export type SearchQueryMode = 'filter_only' | 'fts5_trigram' | 'like_fallback' | 'hybrid';

export interface ParsedSearchQuery {
  effectiveQuery: string;
  mode: SearchQueryMode;
  terms: string[];
  ftsTerms: string[];
  likeTerms: string[];
  /** FTS5 MATCH バインド用式（空の場合は null） */
  ftsMatchExpression: string | null;
  /** LIKE バインド用パターン配列（ESCAPE '\' 前提） */
  likePatterns: string[];
}

const MAX_QUERY_CHARS = 200;
const MAX_TERMS = 10;

/**
 * SQLite の `LIKE ... ESCAPE '\'` 用に特殊文字（\ % _）をエスケープする。
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * 部分一致検索用の `%...%` LIKE パターンを生成する。
 */
export function buildContainsLikePattern(value: string): string {
  return `%${escapeLikePattern(value)}%`;
}

/**
 * FTS5 のダブルクォートリテラルとして安全にエスケープする。
 */
export function quoteFts5Literal(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * 検索文字列をフレーズ（"..."）および半角・全角スペース区切りトークンへ分解し、
 * Unicode コードポイント長 3 以上を FTS5 trigram、1〜2 文字を LIKE へ振り分ける。
 */
export function parseSearchQuery(rawQuery?: string | null): ParsedSearchQuery {
  if (typeof rawQuery !== 'string') {
    return {
      effectiveQuery: '',
      mode: 'filter_only',
      terms: [],
      ftsTerms: [],
      likeTerms: [],
      ftsMatchExpression: null,
      likePatterns: [],
    };
  }

  const trimmed = safeTruncate(rawQuery.trim(), MAX_QUERY_CHARS).replace(/…$/, '').trim();
  if (trimmed.length === 0) {
    return {
      effectiveQuery: '',
      mode: 'filter_only',
      terms: [],
      ftsTerms: [],
      likeTerms: [],
      ftsMatchExpression: null,
      likePatterns: [],
    };
  }

  const terms: string[] = [];
  const seen = new Set<string>();

  // "..." フレーズ または 空白（半角・全角）以外の連続文字列を抽出
  const tokenRegex = /"([^"]+)"|([^\s\u3000]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(trimmed)) !== null && terms.length < MAX_TERMS) {
    const rawTerm = (match[1] ?? match[2] ?? '').trim();
    if (!rawTerm) continue;
    const dedupeKey = rawTerm.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    terms.push(rawTerm);
  }

  const ftsTerms: string[] = [];
  const likeTerms: string[] = [];

  for (const term of terms) {
    const codePointLength = Array.from(term).length;
    if (codePointLength >= 3) {
      ftsTerms.push(term);
    } else if (codePointLength >= 1) {
      likeTerms.push(term);
    }
  }

  let mode: SearchQueryMode = 'filter_only';
  if (ftsTerms.length > 0 && likeTerms.length > 0) {
    mode = 'hybrid';
  } else if (ftsTerms.length > 0) {
    mode = 'fts5_trigram';
  } else if (likeTerms.length > 0) {
    mode = 'like_fallback';
  }

  const ftsMatchExpression =
    ftsTerms.length > 0 ? ftsTerms.map((t) => quoteFts5Literal(t)).join(' AND ') : null;
  const likePatterns = likeTerms.map((t) => buildContainsLikePattern(t));

  return {
    effectiveQuery: trimmed,
    mode,
    terms,
    ftsTerms,
    likeTerms,
    ftsMatchExpression,
    likePatterns,
  };
}
