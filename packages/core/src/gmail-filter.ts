// Gmail 3層ノイズ対策フィルタ・設定スキーマ・ヘッダ解析（純粋ロジック）

import type { GmailForwardReason } from './schema.js';

export interface GmailFilterConfig {
  version: number;
  // 1. 入口 (Allowlist)
  allowedSenders: string[];
  allowedDomains: string[];
  allowedRecipients: string[];
  allowedLabels: string[];
  immediateLabels: string[];
  immediateSenders: string[];
  immediateDomains: string[];
  includePersonalDirect: boolean;

  // 2. 自動ノイズ除外 (Denylist / メタデータ判定)
  blockedSenders: string[];
  blockedDomains: string[];
  blockedLabels: string[];
  noReplyPrefixes: string[];
  blockedCategories: string[];
  allowlistSendersBypassNoise: boolean;
  excludeNoiseOnDomainOrRecipientMatch: boolean;

  // 3. タイミング・キャンセル判定
  delayMinutes?: number;
  maxWaitMinutes?: number;
  deliverHandled?: boolean;
  cancelOnArchive: boolean;
  cancelOnRead: boolean;
  ownerEmails: string[];
}

export const DEFAULT_GMAIL_NO_REPLY_PREFIXES: readonly string[] = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'notifications',
  'notification',
  'bounce',
  'bounces',
  'postmaster',
];

export const DEFAULT_GMAIL_BLOCKED_CATEGORIES: readonly string[] = [
  'CATEGORY_PROMOTIONS',
  'CATEGORY_SOCIAL',
  'CATEGORY_FORUMS',
];

export const DEFAULT_GMAIL_FILTER_CONFIG: GmailFilterConfig = {
  version: 1,
  allowedSenders: [],
  allowedDomains: [],
  allowedRecipients: [],
  allowedLabels: ['Orca/Inbox'],
  immediateLabels: ['Orca/Urgent'],
  immediateSenders: [],
  immediateDomains: [],
  includePersonalDirect: false,
  blockedSenders: [],
  blockedDomains: [],
  blockedLabels: [],
  noReplyPrefixes: [...DEFAULT_GMAIL_NO_REPLY_PREFIXES],
  blockedCategories: [...DEFAULT_GMAIL_BLOCKED_CATEGORIES],
  allowlistSendersBypassNoise: true,
  excludeNoiseOnDomainOrRecipientMatch: true,
  cancelOnArchive: true,
  cancelOnRead: false,
  ownerEmails: [],
};

export function createDefaultGmailFilterConfig(): GmailFilterConfig {
  return structuredClone(DEFAULT_GMAIL_FILTER_CONFIG);
}

function parseStringArray(raw: unknown, fieldName: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`${fieldName} は文字列配列で指定してください`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const val = raw[i];
    if (typeof val !== 'string') {
      throw new Error(`${fieldName}[${i}] は文字列で指定してください`);
    }
    const trimmed = val.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function parseOptionalBool(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    throw new Error(`${fieldName} は真偽値（boolean）で指定してください`);
  }
  return raw;
}

/**
 * `data/gmail-filter-config.json` 等の JSON オブジェクトを検証・正規化して `GmailFilterConfig` を返す。
 */
export function parseGmailFilterConfig(raw: unknown): GmailFilterConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Gmail フィルタ設定は JSON オブジェクトである必要があります');
  }
  const obj = raw as Record<string, unknown>;
  const defaults = createDefaultGmailFilterConfig();

  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error('Gmail フィルタ設定の version は 1 のみ対応しています');
  }

  let delayMinutes: number | undefined;
  if (obj.delayMinutes !== undefined) {
    if (typeof obj.delayMinutes !== 'number' || !Number.isFinite(obj.delayMinutes) || obj.delayMinutes < 0) {
      throw new Error('delayMinutes は 0 以上の数値で指定してください');
    }
    delayMinutes = obj.delayMinutes;
  }

  let maxWaitMinutes: number | undefined;
  if (obj.maxWaitMinutes !== undefined) {
    if (typeof obj.maxWaitMinutes !== 'number' || !Number.isFinite(obj.maxWaitMinutes) || obj.maxWaitMinutes < 0) {
      throw new Error('maxWaitMinutes は 0 以上の数値で指定してください');
    }
    maxWaitMinutes = obj.maxWaitMinutes;
  }

  const deliverHandled = parseOptionalBool(obj.deliverHandled, 'deliverHandled');

  return {
    version: 1,
    allowedSenders: (parseStringArray(obj.allowedSenders, 'allowedSenders') ?? defaults.allowedSenders).map(
      (s) => s.toLowerCase(),
    ),
    allowedDomains: (parseStringArray(obj.allowedDomains, 'allowedDomains') ?? defaults.allowedDomains).map(
      (s) => normalizeDomainPattern(s),
    ),
    allowedRecipients: (
      parseStringArray(obj.allowedRecipients, 'allowedRecipients') ?? defaults.allowedRecipients
    ).map((s) => (s.includes('@') ? s.toLowerCase() : normalizeDomainPattern(s))),
    allowedLabels: parseStringArray(obj.allowedLabels, 'allowedLabels') ?? defaults.allowedLabels,
    immediateLabels: parseStringArray(obj.immediateLabels, 'immediateLabels') ?? defaults.immediateLabels,
    immediateSenders: (
      parseStringArray(obj.immediateSenders, 'immediateSenders') ?? defaults.immediateSenders
    ).map((s) => s.toLowerCase()),
    immediateDomains: (
      parseStringArray(obj.immediateDomains, 'immediateDomains') ?? defaults.immediateDomains
    ).map((s) => normalizeDomainPattern(s)),
    includePersonalDirect:
      parseOptionalBool(obj.includePersonalDirect, 'includePersonalDirect') ?? defaults.includePersonalDirect,
    blockedSenders: (parseStringArray(obj.blockedSenders, 'blockedSenders') ?? defaults.blockedSenders).map(
      (s) => s.toLowerCase(),
    ),
    blockedDomains: (parseStringArray(obj.blockedDomains, 'blockedDomains') ?? defaults.blockedDomains).map(
      (s) => normalizeDomainPattern(s),
    ),
    blockedLabels: parseStringArray(obj.blockedLabels, 'blockedLabels') ?? defaults.blockedLabels,
    noReplyPrefixes: (
      parseStringArray(obj.noReplyPrefixes, 'noReplyPrefixes') ?? defaults.noReplyPrefixes
    ).map((s) => s.toLowerCase().replace(/@+$/, '')),
    blockedCategories: (
      parseStringArray(obj.blockedCategories, 'blockedCategories') ?? defaults.blockedCategories
    ).map((s) => s.toUpperCase()),
    allowlistSendersBypassNoise:
      parseOptionalBool(obj.allowlistSendersBypassNoise, 'allowlistSendersBypassNoise') ??
      defaults.allowlistSendersBypassNoise,
    excludeNoiseOnDomainOrRecipientMatch:
      parseOptionalBool(
        obj.excludeNoiseOnDomainOrRecipientMatch,
        'excludeNoiseOnDomainOrRecipientMatch',
      ) ?? defaults.excludeNoiseOnDomainOrRecipientMatch,
    ...(delayMinutes !== undefined ? { delayMinutes } : {}),
    ...(maxWaitMinutes !== undefined ? { maxWaitMinutes } : {}),
    ...(deliverHandled !== undefined ? { deliverHandled } : {}),
    cancelOnArchive: parseOptionalBool(obj.cancelOnArchive, 'cancelOnArchive') ?? defaults.cancelOnArchive,
    cancelOnRead: parseOptionalBool(obj.cancelOnRead, 'cancelOnRead') ?? defaults.cancelOnRead,
    ownerEmails: (parseStringArray(obj.ownerEmails, 'ownerEmails') ?? defaults.ownerEmails).map((s) =>
      s.toLowerCase(),
    ),
  };
}

export function normalizeDomainPattern(pattern: string): string {
  return pattern.trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
}

export function extractEmailDomain(email: string): string {
  const atIdx = email.lastIndexOf('@');
  if (atIdx < 0) return '';
  return email.slice(atIdx + 1).trim().toLowerCase();
}

export function matchesDomainPattern(domain: string, pattern: string): boolean {
  const normDomain = domain.trim().toLowerCase();
  const normPattern = normalizeDomainPattern(pattern);
  if (!normDomain || !normPattern) return false;
  return normDomain === normPattern || normDomain.endsWith(`.${normPattern}`);
}

function decodeQuotedPrintableWord(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '_') {
      bytes.push(0x20);
    } else if (ch === '=' && i + 2 < text.length && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

/**
 * RFC 2047 の encoded-word (`=?UTF-8?B?...?=` / `=?ISO-2022-JP?B?...?=` 等) を安全に復号する。
 */
export function decodeRfc2047Header(raw: string): string {
  if (!raw || !raw.includes('=?')) return raw;
  // 隣接する encoded-word 間の空白は RFC 2047 に従い除去する
  const collapsed = raw.replace(/\?=\s+=\?/g, '?==?');
  return collapsed.replace(
    /=\?([A-Za-z0-9._-]+)\?([BbQq])\?([^?]*)\?=/g,
    (full, charset: string, encoding: string, payload: string) => {
      try {
        const bytes =
          encoding.toUpperCase() === 'B'
            ? Buffer.from(payload, 'base64')
            : decodeQuotedPrintableWord(payload);
        try {
          return new TextDecoder(charset).decode(bytes);
        } catch {
          return new TextDecoder('utf-8').decode(bytes);
        }
      } catch {
        return full;
      }
    },
  );
}

export interface ParsedEmailAddress {
  name: string | null;
  email: string;
}

const EMAIL_ADDR_REGEX = /^[^\s<>@,;"'()[\]]+@[^\s<>@,;"'()[\]]+\.[^\s<>@,;"'()[\]]+$/;

function splitTopLevelAddressTokens(headerValue: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let angleDepth = 0;

  for (let i = 0; i < headerValue.length; i += 1) {
    const ch = headerValue[i]!;
    if (ch === '"' && headerValue[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === '<') angleDepth += 1;
      else if (ch === '>' && angleDepth > 0) angleDepth -= 1;
      else if (ch === ',' && angleDepth === 0) {
        if (current.trim()) tokens.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

/**
 * `From`, `To`, `Cc`, `Delivered-To`, `X-Forwarded-To`, `X-Forwarded-For`, `Resent-From` 等から
 * 表示名・メールアドレスの組を抽出する。
 */
export function parseEmailAddresses(headerValue: string | null | undefined): ParsedEmailAddress[] {
  if (!headerValue || typeof headerValue !== 'string') return [];
  const decoded = decodeRfc2047Header(headerValue).trim();
  if (!decoded) return [];

  const results: ParsedEmailAddress[] = [];
  const seenEmails = new Set<string>();

  for (const segment of splitTopLevelAddressTokens(decoded)) {
    const angleMatch = /^(.*?)<([^<>]+)>\s*$/.exec(segment);
    if (angleMatch) {
      const rawName = angleMatch[1]!.trim().replace(/^"+|"+$/g, '').replace(/\\"/g, '"').trim();
      const candidateEmail = angleMatch[2]!.trim().toLowerCase();
      if (EMAIL_ADDR_REGEX.test(candidateEmail) && !seenEmails.has(candidateEmail)) {
        seenEmails.add(candidateEmail);
        results.push({
          name: rawName.length > 0 ? rawName : null,
          email: candidateEmail,
        });
      }
      continue;
    }

    // `X-Forwarded-For` のように空白区切り等で複数アドレスが並ぶケースにも対応
    const bareMatches = segment.match(/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g);
    if (bareMatches) {
      for (const m of bareMatches) {
        const email = m.toLowerCase();
        if (!seenEmails.has(email)) {
          seenEmails.add(email);
          results.push({ name: null, email });
        }
      }
    }
  }

  return results;
}

export function isNoReplyAddress(email: string, prefixes: readonly string[]): boolean {
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return false;
  const localPart = email.slice(0, atIdx).trim().toLowerCase();
  for (const rawPrefix of prefixes) {
    const p = rawPrefix.trim().toLowerCase().replace(/@+$/, '');
    if (!p) continue;
    if (
      localPart === p ||
      localPart.startsWith(`${p}+`) ||
      localPart.startsWith(`${p}-`) ||
      localPart.startsWith(`${p}_`) ||
      localPart.startsWith(`${p}.`)
    ) {
      return true;
    }
  }
  return false;
}

export interface GmailHeaderEntry {
  name?: string;
  value?: string;
}

export interface GmailMessageMetadata {
  messageId: string;
  threadId: string;
  labelIds: string[];
  /** ラベル ID から解決済みの表示ラベル名（未解決時は ID をそのまま入れてよい） */
  labelNames: string[];
  headers: GmailHeaderEntry[];
}

export interface GmailNoiseEvaluation {
  isNoisy: boolean;
  signals: string[];
}

export interface GmailFilterDecision {
  matched: boolean;
  excluded: boolean;
  immediate: boolean;
  reason: GmailForwardReason | null;
  matchedRules: string[];
  excludeReason?: string;
  noiseSignals: string[];
}

function getHeaderValues(headers: readonly GmailHeaderEntry[], targetName: string): string[] {
  const lowerTarget = targetName.toLowerCase();
  const values: string[] = [];
  for (const h of headers) {
    if (typeof h.name === 'string' && h.name.trim().toLowerCase() === lowerTarget && typeof h.value === 'string') {
      const trimmed = h.value.trim();
      if (trimmed) values.push(trimmed);
    }
  }
  return values;
}

function getFirstHeaderValue(headers: readonly GmailHeaderEntry[], targetName: string): string | null {
  const vals = getHeaderValues(headers, targetName);
  return vals.length > 0 ? vals[0]! : null;
}

export function detectGmailNoiseSignals(
  msg: GmailMessageMetadata,
  config: GmailFilterConfig,
  fromEmail: string | null,
): GmailNoiseEvaluation {
  const signals: string[] = [];
  const labelIdSet = new Set(msg.labelIds.map((l) => l.toUpperCase()));

  for (const cat of config.blockedCategories) {
    const upperCat = cat.trim().toUpperCase();
    if (upperCat && labelIdSet.has(upperCat)) {
      signals.push(`category:${upperCat}`);
    }
  }

  const listUnsubscribe = getFirstHeaderValue(msg.headers, 'List-Unsubscribe');
  if (listUnsubscribe) {
    signals.push('header:List-Unsubscribe');
  }

  for (const autoSubmitted of getHeaderValues(msg.headers, 'Auto-Submitted')) {
    if (autoSubmitted.toLowerCase() !== 'no') {
      signals.push(`header:Auto-Submitted=${autoSubmitted}`);
      break;
    }
  }

  for (const precedence of getHeaderValues(msg.headers, 'Precedence')) {
    const lower = precedence.toLowerCase();
    if (lower === 'bulk' || lower === 'list' || lower === 'junk') {
      signals.push(`header:Precedence=${lower}`);
      break;
    }
  }

  if (fromEmail && isNoReplyAddress(fromEmail, config.noReplyPrefixes)) {
    signals.push(`sender:noreply=${fromEmail}`);
  }

  return {
    isNoisy: signals.length > 0,
    signals,
  };
}

const RECIPIENT_HEADER_NAMES = [
  'To',
  'Cc',
  'Delivered-To',
  'X-Forwarded-To',
  'X-Forwarded-For',
  'Resent-From',
  'X-Original-To',
] as const;

export interface EvaluateGmailMessageRuntime {
  ownerEmails: readonly string[];
}

/**
 * 3 層ノイズ対策・優先順位ルールに従って 1 通の Gmail メッセージを評価する。
 *
 * 優先順位:
 * 1. `blocked*` 一致 / `TRASH`・`SPAM`・`DRAFT` / オーナー自身の送信 → 除外
 * 2. `allowedLabels` / `immediateLabels` 一致 → 自動ノイズ除外をバイパスして許可
 * 3. `allowedSenders` / `immediateSenders` 一致 → 原則許可（`allowlistSendersBypassNoise` 既定 true）
 * 4. `allowedDomains` / `immediateDomains` / `allowedRecipients` 一致 → 原則許可（`excludeNoiseOnDomainOrRecipientMatch` 既定 true でバルク・自動配信を除外）
 * 5. `includePersonalDirect=true` の場合のみ、`CATEGORY_PERSONAL` かつ `To:` にオーナー宛かつノイズなしを許可
 */
export function evaluateGmailMessage(
  msg: GmailMessageMetadata,
  config: GmailFilterConfig,
  runtime: EvaluateGmailMessageRuntime,
): GmailFilterDecision {
  const upperLabelIds = new Set(msg.labelIds.map((l) => l.toUpperCase()));
  const lowerLabelCandidates = new Set<string>([
    ...msg.labelIds.map((l) => l.trim().toLowerCase()),
    ...msg.labelNames.map((l) => l.trim().toLowerCase()),
  ]);

  const ownerEmailSet = new Set<string>(
    [...config.ownerEmails, ...runtime.ownerEmails].map((e) => e.trim().toLowerCase()).filter(Boolean),
  );

  const fromParsed = parseEmailAddresses(getFirstHeaderValue(msg.headers, 'From'));
  const fromEmail = fromParsed[0]?.email ?? null;
  const fromDomain = fromEmail ? extractEmailDomain(fromEmail) : '';

  // 1a. ゴミ箱・迷惑メール・下書きは常に除外
  if (upperLabelIds.has('TRASH') || upperLabelIds.has('SPAM') || upperLabelIds.has('DRAFT')) {
    return {
      matched: false,
      excluded: true,
      immediate: false,
      reason: null,
      matchedRules: [],
      excludeReason: 'trash_or_spam_or_draft',
      noiseSignals: [],
    };
  }

  // 1b. オーナー自身の送信メールは常に除外
  if (upperLabelIds.has('SENT') || (fromEmail !== null && ownerEmailSet.has(fromEmail))) {
    return {
      matched: false,
      excluded: true,
      immediate: false,
      reason: null,
      matchedRules: [],
      excludeReason: 'owner_sent',
      noiseSignals: [],
    };
  }

  // 1c. 明示的 Denylist（blockedLabels / blockedSenders / blockedDomains）が最優先
  for (const blockedLabel of config.blockedLabels) {
    if (lowerLabelCandidates.has(blockedLabel.trim().toLowerCase())) {
      return {
        matched: false,
        excluded: true,
        immediate: false,
        reason: null,
        matchedRules: [],
        excludeReason: `blocked_label:${blockedLabel}`,
        noiseSignals: [],
      };
    }
  }
  if (fromEmail && config.blockedSenders.some((s) => s.toLowerCase() === fromEmail)) {
    return {
      matched: false,
      excluded: true,
      immediate: false,
      reason: null,
      matchedRules: [],
      excludeReason: `blocked_sender:${fromEmail}`,
      noiseSignals: [],
    };
  }
  if (fromDomain && config.blockedDomains.some((d) => matchesDomainPattern(fromDomain, d))) {
    return {
      matched: false,
      excluded: true,
      immediate: false,
      reason: null,
      matchedRules: [],
      excludeReason: `blocked_domain:${fromDomain}`,
      noiseSignals: [],
    };
  }

  // Allowlist / Immediate マッチ収集
  const matchedRules: string[] = [];
  const addRule = (rule: string) => {
    if (!matchedRules.includes(rule)) matchedRules.push(rule);
  };

  let matchedImmediateLabel = false;
  let matchedAllowedLabel = false;
  for (const labelName of config.immediateLabels) {
    if (lowerLabelCandidates.has(labelName.trim().toLowerCase())) {
      matchedImmediateLabel = true;
      addRule(`label:${labelName.trim()}`);
    }
  }
  for (const labelName of config.allowedLabels) {
    if (lowerLabelCandidates.has(labelName.trim().toLowerCase())) {
      matchedAllowedLabel = true;
      addRule(`label:${labelName.trim()}`);
    }
  }

  let matchedImmediateSender = false;
  let matchedAllowedSender = false;
  if (fromEmail) {
    for (const s of config.immediateSenders) {
      if (s.trim().toLowerCase() === fromEmail) {
        matchedImmediateSender = true;
        addRule(`sender:${fromEmail}`);
      }
    }
    for (const s of config.allowedSenders) {
      if (s.trim().toLowerCase() === fromEmail) {
        matchedAllowedSender = true;
        addRule(`sender:${fromEmail}`);
      }
    }
  }

  let matchedImmediateDomain = false;
  let matchedAllowedDomain = false;
  if (fromDomain) {
    for (const d of config.immediateDomains) {
      if (matchesDomainPattern(fromDomain, d)) {
        matchedImmediateDomain = true;
        addRule(`domain:${normalizeDomainPattern(d)}`);
      }
    }
    for (const d of config.allowedDomains) {
      if (matchesDomainPattern(fromDomain, d)) {
        matchedAllowedDomain = true;
        addRule(`domain:${normalizeDomainPattern(d)}`);
      }
    }
  }

  // To, Cc, Delivered-To, X-Forwarded-To, X-Forwarded-For, Resent-From, X-Original-To 検査
  const recipientEmails: string[] = [];
  const recipientSeen = new Set<string>();
  for (const hdrName of RECIPIENT_HEADER_NAMES) {
    for (const hdrVal of getHeaderValues(msg.headers, hdrName)) {
      for (const parsed of parseEmailAddresses(hdrVal)) {
        if (!recipientSeen.has(parsed.email)) {
          recipientSeen.add(parsed.email);
          recipientEmails.push(parsed.email);
        }
      }
    }
  }

  let matchedAllowedRecipient = false;
  for (const pattern of config.allowedRecipients) {
    const trimmed = pattern.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed.includes('@')) {
      if (recipientSeen.has(trimmed)) {
        matchedAllowedRecipient = true;
        addRule(`recipient:${trimmed}`);
      }
    } else {
      const normPattern = normalizeDomainPattern(trimmed);
      if (recipientEmails.some((email) => matchesDomainPattern(extractEmailDomain(email), normPattern))) {
        matchedAllowedRecipient = true;
        addRule(`recipient:${normPattern}`);
      }
    }
  }

  const immediate = matchedImmediateLabel || matchedImmediateSender || matchedImmediateDomain;
  const noise = detectGmailNoiseSignals(msg, config, fromEmail);

  // 2. allowedLabels / immediateLabels 一致 -> 自動ノイズ除外をバイパスして許可
  if (matchedImmediateLabel || matchedAllowedLabel) {
    return {
      matched: true,
      excluded: false,
      immediate,
      reason: immediate ? 'gmail_immediate' : 'gmail_label',
      matchedRules,
      noiseSignals: noise.signals,
    };
  }

  // 3. allowedSenders / immediateSenders 一致 -> 原則許可
  if (matchedImmediateSender || matchedAllowedSender) {
    if (!config.allowlistSendersBypassNoise && noise.isNoisy) {
      return {
        matched: false,
        excluded: true,
        immediate: false,
        reason: null,
        matchedRules: [],
        excludeReason: `noise_filtered:${noise.signals.join(',')}`,
        noiseSignals: noise.signals,
      };
    }
    return {
      matched: true,
      excluded: false,
      immediate,
      reason: immediate ? 'gmail_immediate' : 'gmail_allowlist',
      matchedRules,
      noiseSignals: noise.signals,
    };
  }

  // 4. allowedDomains / immediateDomains / allowedRecipients 一致
  if (matchedImmediateDomain || matchedAllowedDomain || matchedAllowedRecipient) {
    if (config.excludeNoiseOnDomainOrRecipientMatch && noise.isNoisy) {
      return {
        matched: false,
        excluded: true,
        immediate: false,
        reason: null,
        matchedRules: [],
        excludeReason: `noise_filtered:${noise.signals.join(',')}`,
        noiseSignals: noise.signals,
      };
    }
    return {
      matched: true,
      excluded: false,
      immediate,
      reason: immediate ? 'gmail_immediate' : 'gmail_allowlist',
      matchedRules,
      noiseSignals: noise.signals,
    };
  }

  // 5. includePersonalDirect（将来拡張オプション）
  if (config.includePersonalDirect && upperLabelIds.has('CATEGORY_PERSONAL') && !noise.isNoisy) {
    const toAddresses = getHeaderValues(msg.headers, 'To').flatMap((v) => parseEmailAddresses(v));
    const isAddressedToOwner = toAddresses.some((a) => ownerEmailSet.has(a.email));
    if (isAddressedToOwner) {
      return {
        matched: true,
        excluded: false,
        immediate: false,
        reason: 'gmail_personal',
        matchedRules: ['personal_direct'],
        noiseSignals: [],
      };
    }
  }

  return {
    matched: false,
    excluded: true,
    immediate: false,
    reason: null,
    matchedRules: [],
    excludeReason: 'not_in_allowlist',
    noiseSignals: noise.signals,
  };
}
