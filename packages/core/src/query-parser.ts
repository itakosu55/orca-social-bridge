// 全文検索クエリの安全な構文解析（FTS5 trigram + 2文字 bigram FTS5 + 1文字 LIKE 振分、OR / -除外対応）
// ユーザー入力や外部テキストに含まれる FTS5 構文文字（- / * / : / OR / NOT 等）による
// 構文エラー・インジェクションを構造的に防止する。

import { safeTruncate } from './sanitize.js';
import type { SearchQueryMode } from './schema.js';

export type { SearchQueryMode } from './schema.js';

export type SearchTermEngine = 'trigram' | 'bigram' | 'like';

export interface SearchTermToken {
  text: string;
  codePointLength: number;
  engine: SearchTermEngine;
}

export interface SearchOrClause {
  terms: SearchTermToken[];
  ftsTerms: string[];
  bigramTerms: string[];
  likeTerms: string[];
  ftsMatchExpression: string | null;
  bigramMatchExpression: string | null;
  likePatterns: string[];
}

export interface ParsedSearchQuery {
  effectiveQuery: string;
  mode: SearchQueryMode;
  /** 正の検索語（全 OR 節の集約・重複除去済み） */
  terms: string[];
  ftsTerms: string[];
  bigramTerms: string[];
  likeTerms: string[];
  /** -term / -"phrase" による除外語 */
  excludeTerms: string[];
  excludeFtsTerms: string[];
  excludeBigramTerms: string[];
  excludeLikeTerms: string[];
  excludeTokens: SearchTermToken[];
  /** OR で結合される AND 節の配列（空 = フィルタのみまたは除外のみ） */
  orClauses: SearchOrClause[];
  /** 単一 trigram AND 節、または全節が trigram の場合の FTS5 MATCH 式 */
  ftsMatchExpression: string | null;
  /** 単一 bigram AND 節、または全節が bigram の場合の bigram FTS5 MATCH 式 */
  bigramMatchExpression: string | null;
  /** LIKE バインド用パターン配列（ESCAPE '\' 前提） */
  likePatterns: string[];
}

const MAX_QUERY_CHARS = 200;
const MAX_TERMS = 12;
const BIGRAM_ELIGIBLE_RE = /^[\p{L}\p{N}]{2}$/u;
const BIGRAM_RUN_RE = /[\p{L}\p{N}]+/gu;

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
 * 2文字検索語が bigram FTS5 (unicode61) でインデックス・照合可能かを判定する。
 * 記号を含む 2文字語（例: C#, ?!, ->）は LIKE へフォールバックする。
 */
export function isBigramEligibleTerm(term: string): boolean {
  return BIGRAM_ELIGIBLE_RE.test(term);
}

/**
 * 各テキストフィールドから独立に文字 bigram（2文字連結）を抽出し、スペース区切り文字列を生成する。
 * フィールド間や区切り記号を跨いだ偽陽性 bigram を作らないよう、[\p{L}\p{N}]+ 単位で分割する。
 */
export function extractBigramText(fields: readonly (string | null | undefined)[]): string {
  const bigrams: string[] = [];
  for (const field of fields) {
    if (typeof field !== 'string' || field.length === 0) continue;
    BIGRAM_RUN_RE.lastIndex = 0;
    let runMatch: RegExpExecArray | null;
    while ((runMatch = BIGRAM_RUN_RE.exec(field)) !== null) {
      const chars = Array.from(runMatch[0]);
      if (chars.length < 2) continue;
      for (let i = 0; i < chars.length - 1; i++) {
        bigrams.push(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return bigrams.join(' ');
}

function classifyTerm(text: string): SearchTermToken {
  const codePointLength = Array.from(text).length;
  let engine: SearchTermEngine;
  if (codePointLength >= 3) {
    engine = 'trigram';
  } else if (codePointLength === 2 && isBigramEligibleTerm(text)) {
    engine = 'bigram';
  } else {
    engine = 'like';
  }
  return { text, codePointLength, engine };
}

function buildClause(tokens: readonly SearchTermToken[]): SearchOrClause {
  const ftsTerms: string[] = [];
  const bigramTerms: string[] = [];
  const likeTerms: string[] = [];

  for (const t of tokens) {
    if (t.engine === 'trigram') ftsTerms.push(t.text);
    else if (t.engine === 'bigram') bigramTerms.push(t.text);
    else likeTerms.push(t.text);
  }

  return {
    terms: [...tokens],
    ftsTerms,
    bigramTerms,
    likeTerms,
    ftsMatchExpression:
      ftsTerms.length > 0 ? ftsTerms.map((t) => quoteFts5Literal(t)).join(' AND ') : null,
    bigramMatchExpression:
      bigramTerms.length > 0 ? bigramTerms.map((t) => quoteFts5Literal(t)).join(' AND ') : null,
    likePatterns: likeTerms.map((t) => buildContainsLikePattern(t)),
  };
}

function emptyParsedQuery(effectiveQuery = ''): ParsedSearchQuery {
  return {
    effectiveQuery,
    mode: 'filter_only',
    terms: [],
    ftsTerms: [],
    bigramTerms: [],
    likeTerms: [],
    excludeTerms: [],
    excludeFtsTerms: [],
    excludeBigramTerms: [],
    excludeLikeTerms: [],
    excludeTokens: [],
    orClauses: [],
    ftsMatchExpression: null,
    bigramMatchExpression: null,
    likePatterns: [],
  };
}

/**
 * 検索文字列をフレーズ（"..." / -"..."）、OR（大文字キーワード）、-除外語、
 * および半角・全角スペース区切りトークンへ分解し、
 * Unicode コードポイント長 3 以上を FTS5 trigram、2文字英数・CJK 語を bigram FTS5、
 * 1文字（および記号混在 2文字）を LIKE へ振り分ける。
 */
export function parseSearchQuery(rawQuery?: string | null): ParsedSearchQuery {
  if (typeof rawQuery !== 'string') {
    return emptyParsedQuery('');
  }

  const trimmed = safeTruncate(rawQuery.trim(), MAX_QUERY_CHARS).replace(/…$/, '').trim();
  if (trimmed.length === 0) {
    return emptyParsedQuery('');
  }

  // -"phrase" / "phrase" / 非空白トークンを順に抽出
  const tokenRegex = /-"([^"]*)"|"([^"]*)"|([^\s\u3000]+)/g;
  const clausesRaw: SearchTermToken[][] = [[]];
  let currentSeen = new Set<string>();
  const excludeTokens: SearchTermToken[] = [];
  const excludeSeen = new Set<string>();
  let totalTokenCount = 0;

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(trimmed)) !== null && totalTokenCount < MAX_TERMS) {
    const negQuoted = match[1];
    const posQuoted = match[2];
    const bare = match[3];

    if (bare !== undefined) {
      if (bare === 'OR') {
        const currentClause = clausesRaw[clausesRaw.length - 1]!;
        if (currentClause.length > 0) {
          clausesRaw.push([]);
          currentSeen = new Set<string>();
        }
        continue;
      }

      if (bare.startsWith('-')) {
        const stripped = bare.slice(1).trim();
        if (!stripped || stripped === '""') continue;
        const key = stripped.toLowerCase();
        if (!excludeSeen.has(key)) {
          excludeSeen.add(key);
          excludeTokens.push(classifyTerm(stripped));
          totalTokenCount += 1;
        }
        continue;
      }

      const rawTerm = bare.trim();
      if (!rawTerm) continue;
      const key = rawTerm.toLowerCase();
      if (!currentSeen.has(key)) {
        currentSeen.add(key);
        clausesRaw[clausesRaw.length - 1]!.push(classifyTerm(rawTerm));
        totalTokenCount += 1;
      }
      continue;
    }

    if (negQuoted !== undefined) {
      const rawTerm = negQuoted.trim();
      if (!rawTerm) continue;
      const key = rawTerm.toLowerCase();
      if (!excludeSeen.has(key)) {
        excludeSeen.add(key);
        excludeTokens.push(classifyTerm(rawTerm));
        totalTokenCount += 1;
      }
      continue;
    }

    if (posQuoted !== undefined) {
      const rawTerm = posQuoted.trim();
      if (!rawTerm) continue;
      const key = rawTerm.toLowerCase();
      if (!currentSeen.has(key)) {
        currentSeen.add(key);
        clausesRaw[clausesRaw.length - 1]!.push(classifyTerm(rawTerm));
        totalTokenCount += 1;
      }
    }
  }

  const orClauses = clausesRaw.filter((c) => c.length > 0).map(buildClause);

  if (orClauses.length === 0 && excludeTokens.length === 0) {
    return emptyParsedQuery('');
  }

  const terms: string[] = [];
  const ftsTerms: string[] = [];
  const bigramTerms: string[] = [];
  const likeTerms: string[] = [];
  const seenPos = new Set<string>();

  for (const clause of orClauses) {
    for (const tok of clause.terms) {
      const key = tok.text.toLowerCase();
      if (seenPos.has(key)) continue;
      seenPos.add(key);
      terms.push(tok.text);
      if (tok.engine === 'trigram') ftsTerms.push(tok.text);
      else if (tok.engine === 'bigram') bigramTerms.push(tok.text);
      else likeTerms.push(tok.text);
    }
  }

  const excludeTerms = excludeTokens.map((t) => t.text);
  const excludeFtsTerms = excludeTokens.filter((t) => t.engine === 'trigram').map((t) => t.text);
  const excludeBigramTerms = excludeTokens.filter((t) => t.engine === 'bigram').map((t) => t.text);
  const excludeLikeTerms = excludeTokens.filter((t) => t.engine === 'like').map((t) => t.text);

  const usedEngines = new Set<SearchTermEngine>();
  for (const clause of orClauses) {
    for (const t of clause.terms) usedEngines.add(t.engine);
  }
  for (const t of excludeTokens) {
    usedEngines.add(t.engine);
  }

  let mode: SearchQueryMode = 'filter_only';
  if (usedEngines.size > 1) {
    mode = 'hybrid';
  } else if (usedEngines.has('trigram')) {
    mode = 'fts5_trigram';
  } else if (usedEngines.has('bigram')) {
    mode = 'fts5_bigram';
  } else if (usedEngines.has('like')) {
    mode = 'like_fallback';
  }

  let ftsMatchExpression: string | null = null;
  if (orClauses.length === 1) {
    ftsMatchExpression = orClauses[0]!.ftsMatchExpression;
  } else if (
    orClauses.length > 1 &&
    orClauses.every((c) => c.ftsTerms.length > 0 && c.bigramTerms.length === 0 && c.likeTerms.length === 0)
  ) {
    ftsMatchExpression = orClauses
      .map((c) => (c.ftsTerms.length > 1 ? `(${c.ftsMatchExpression})` : c.ftsMatchExpression!))
      .join(' OR ');
  }

  let bigramMatchExpression: string | null = null;
  if (orClauses.length === 1) {
    bigramMatchExpression = orClauses[0]!.bigramMatchExpression;
  } else if (
    orClauses.length > 1 &&
    orClauses.every((c) => c.bigramTerms.length > 0 && c.ftsTerms.length === 0 && c.likeTerms.length === 0)
  ) {
    bigramMatchExpression = orClauses
      .map((c) => (c.bigramTerms.length > 1 ? `(${c.bigramMatchExpression})` : c.bigramMatchExpression!))
      .join(' OR ');
  }

  const likePatterns =
    orClauses.length === 1 ? orClauses[0]!.likePatterns : likeTerms.map((t) => buildContainsLikePattern(t));

  return {
    effectiveQuery: trimmed,
    mode,
    terms,
    ftsTerms,
    bigramTerms,
    likeTerms,
    excludeTerms,
    excludeFtsTerms,
    excludeBigramTerms,
    excludeLikeTerms,
    excludeTokens,
    orClauses,
    ftsMatchExpression,
    bigramMatchExpression,
    likePatterns,
  };
}
