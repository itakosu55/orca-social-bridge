// Gmail MIME パート解析・HTML サニタイズ／プレーンテキスト変換・添付メタデータ抽出

import {
  decodeRfc2047Header,
  safeTruncate,
  sanitizeAttachmentFilename,
  type GmailHeaderEntry,
  type GmailOrcaWebhookAttachmentItem,
} from '@orca-social-bridge/core';

export const DEFAULT_GMAIL_BODY_MAX_CHARS = 4000;

export interface GmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeaderEntry[];
  body?: {
    attachmentId?: string;
    size?: number;
    data?: string;
  };
  parts?: GmailMessagePart[];
}

export function getGmailHeaderValue(
  headers: readonly GmailHeaderEntry[] | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const target = name.trim().toLowerCase();
  for (const h of headers) {
    if (typeof h.name === 'string' && h.name.trim().toLowerCase() === target && typeof h.value === 'string') {
      const trimmed = decodeRfc2047Header(h.value).trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function extractCharsetFromContentType(contentType: string | null): string {
  if (!contentType) return 'utf-8';
  const match = /charset\s*=\s*["']?([A-Za-z0-9._-]+)["']?/i.exec(contentType);
  return match?.[1]?.trim() || 'utf-8';
}

/**
 * Gmail API の Base64URL (`part.body.data`) を指定 charset（既定 UTF-8）でデコードする。
 */
export function decodeBase64Url(data: string, charset = 'utf-8'): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const bytes = Buffer.from(padded, 'base64');
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  yen: '¥',
  euro: '€',
  bull: '•',
  middot: '·',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

/**
 * HTML エンティティ（名前付き・10 進数値・16 進数値）を安全に復号する。
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      if (Number.isInteger(cp) && cp >= 0x20 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
        return String.fromCodePoint(cp);
      }
      return '';
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      if (Number.isInteger(cp) && cp >= 0x20 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
        return String.fromCodePoint(cp);
      }
      return '';
    }
    const mapped = NAMED_ENTITIES[entity.toLowerCase()];
    return mapped ?? full;
  });
}

function normalizePlainText(text: string): string {
  const unifiedNewlines = text.replace(/\r\n?/g, '\n');
  // 制御文字を除去（改行とタブのみ許容し、タブはスペースへ正規化）
  const noControl = unifiedNewlines
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[\t\u00a0]+/g, ' ');
  const normalizedLines = noControl
    .split('\n')
    .map((line) => line.replace(/ {2,}/g, ' ').trim());
  return normalizedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * `<script>`・`<style>`・`<noscript>`・`<head>`・コメント・HTML タグを除去し、
 * エンティティ復号・空白正規化したプレーンテキストへ変換する。
 */
export function htmlToPlainText(html: string): string {
  if (!html || typeof html !== 'string') return '';

  let cleaned = html
    // script / style / noscript / head / svg / template ブロック丸ごと除去
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  // ブロック・改行系タグを改行へ変換してから残りのタグを剥離
  cleaned = cleaned
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*hr\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|tr|h[1-6]|blockquote|section|article|header|footer|pre)\s*>/gi, '\n')
    .replace(/<\s*(p|div|li|tr|h[1-6]|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '');

  // タグ剥離後にエンティティ復号（`&lt;script&gt;` 等がタグとして再解釈されない安全順序）
  const decoded = decodeHtmlEntities(cleaned);
  return normalizePlainText(decoded);
}

function isExplicitAttachmentPart(part: GmailMessagePart): boolean {
  const filename = typeof part.filename === 'string' ? part.filename.trim() : '';
  const disposition = getGmailHeaderValue(part.headers, 'Content-Disposition')?.toLowerCase() ?? '';
  if (disposition.startsWith('attachment')) {
    return true;
  }
  return filename.length > 0;
}

function collectBodyParts(
  part: GmailMessagePart | undefined,
  plainTexts: string[],
  htmlTexts: string[],
): void {
  if (!part) return;
  const mimeType = (part.mimeType ?? '').trim().toLowerCase();

  if (part.body?.data && !isExplicitAttachmentPart(part)) {
    const contentType = getGmailHeaderValue(part.headers, 'Content-Type');
    const charset = extractCharsetFromContentType(contentType);
    const decoded = decodeBase64Url(part.body.data, charset);
    if (mimeType === 'text/plain') {
      plainTexts.push(decoded);
    } else if (mimeType === 'text/html') {
      htmlTexts.push(decoded);
    }
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      collectBodyParts(child, plainTexts, htmlTexts);
    }
  }
}

/**
 * Gmail メッセージの MIME ツリーから `text/plain` 優先・`text/html` サニタイズフォールバックで本文を抽出し、
 * 上限文字数で安全に切り詰める。
 */
export function extractGmailBodyText(
  payload: GmailMessagePart | undefined,
  snippet?: string,
  maxChars = DEFAULT_GMAIL_BODY_MAX_CHARS,
): string {
  const plainTexts: string[] = [];
  const htmlTexts: string[] = [];

  collectBodyParts(payload, plainTexts, htmlTexts);

  const joinedPlain = normalizePlainText(plainTexts.join('\n\n'));
  if (joinedPlain.length > 0) {
    return safeTruncate(joinedPlain, maxChars);
  }

  const joinedHtml = htmlTexts.map((h) => htmlToPlainText(h)).filter(Boolean).join('\n\n');
  const normalizedHtml = normalizePlainText(joinedHtml);
  if (normalizedHtml.length > 0) {
    return safeTruncate(normalizedHtml, maxChars);
  }

  if (typeof snippet === 'string' && snippet.trim().length > 0) {
    return safeTruncate(normalizePlainText(decodeHtmlEntities(snippet)), maxChars);
  }

  return '';
}

function collectAttachments(
  part: GmailMessagePart | undefined,
  out: GmailOrcaWebhookAttachmentItem[],
): void {
  if (!part) return;
  const rawFilename = typeof part.filename === 'string' ? part.filename.trim() : '';
  const disposition = getGmailHeaderValue(part.headers, 'Content-Disposition')?.toLowerCase() ?? '';
  const hasAttachmentId = Boolean(part.body?.attachmentId);

  if (rawFilename.length > 0 || (disposition.startsWith('attachment') && hasAttachmentId)) {
    const filename = sanitizeAttachmentFilename(rawFilename || 'attachment');
    const mimeType = (part.mimeType ?? 'application/octet-stream').trim().toLowerCase() || 'application/octet-stream';
    const rawSize = part.body?.size;
    const size =
      typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
        ? Math.floor(rawSize)
        : 0;
    out.push({ filename, mimeType, size });
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      collectAttachments(child, out);
    }
  }
}

/**
 * 添付ファイルのバイナリは保存・取得せず、メタデータ（`filename`, `mimeType`, `size`）のみ抽出する。
 */
export function extractGmailAttachments(
  payload: GmailMessagePart | undefined,
): GmailOrcaWebhookAttachmentItem[] {
  const out: GmailOrcaWebhookAttachmentItem[] = [];
  collectAttachments(payload, out);
  return out;
}
