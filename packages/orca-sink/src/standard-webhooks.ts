// Standard Webhooks 仕様準拠の署名生成・検証ユーティリティ（Node 標準 node:crypto のみ使用）
// 仕様: https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
// シークレット文字列・デコード鍵・署名値はエラーやログへ一切出力しないこと。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const STANDARD_WEBHOOK_SECRET_PREFIX = 'whsec_';
export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

export interface StandardWebhookHeaders {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
}

export interface CreateStandardWebhookHeadersOptions {
  /** ORCA_WEBHOOK_SECRET 生文字列、またはデコード済み HMAC 鍵バイト列 */
  secret: string | Buffer;
  /** HTTP POST で送信する完全一致のペイロード本体 */
  rawBody: string | Buffer;
  /** 1 送信イベントにつき一意な webhook-id（省略時は自動生成） */
  webhookId?: string;
  /** Unix エポック秒（省略時は現在時刻） */
  timestampSec?: number;
}

export type WebhookHeaderMap =
  | StandardWebhookHeaders
  | Record<string, string | string[] | undefined>
  | Headers;

export interface VerifyStandardWebhookOptions {
  /** 検証に用いるシークレット文字列またはデコード済み HMAC 鍵 */
  secret: string | Buffer;
  /** 受信した HTTP ヘッダ（大文字・小文字を区別しない） */
  headers: WebhookHeaderMap;
  /** 受信した完全一致の生のボディ（UTF-8 文字列またはバイト列） */
  rawBody: string | Buffer;
  /** タイムスタンプ許容誤差（秒）。既定 300 秒。null を指定すると時刻差検証を省略 */
  toleranceSec?: number | null;
  /** 検証時の現在時刻（Unix エポック秒・テスト用） */
  nowSec?: number;
}

export type VerifyStandardWebhookResult =
  | { ok: true; webhookId: string; webhookTimestamp: number }
  | { ok: false; error: string };

const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * 厳密な標準 Base64 文字列（パディング含め 4 の倍数かつ正規ラウンドトリップ一致）かを判定する。
 */
export function isStrictBase64(value: string): boolean {
  if (value.length < 4 || value.length % 4 !== 0) {
    return false;
  }
  if (!STRICT_BASE64_PATTERN.test(value)) {
    return false;
  }
  const decoded = Buffer.from(value, 'base64');
  return decoded.byteLength > 0 && decoded.toString('base64') === value;
}

/**
 * `whsec_` プレフィックス除去後の Base64 文字列を厳密検証してデコードする。
 * パディング省略形式も正規表現・ラウンドトリップで厳密に検証し、不正文字は拒否する。
 */
function decodePrefixedBase64Secret(encoded: string): Buffer {
  if (encoded.length === 0) {
    throw new Error('Webhook シークレットの形式が不正です（whsec_ 以降が空です）');
  }
  if (!STRICT_BASE64_PATTERN.test(encoded)) {
    throw new Error('Webhook シークレットの形式が不正です（whsec_ 以降が有効な Base64 ではありません）');
  }

  let normalized = encoded;
  if (encoded.includes('=')) {
    if (encoded.length % 4 !== 0) {
      throw new Error('Webhook シークレットの形式が不正です（whsec_ 以降の Base64 パディングが不正です）');
    }
  } else {
    const mod = encoded.length % 4;
    if (mod === 1) {
      throw new Error('Webhook シークレットの形式が不正です（whsec_ 以降の Base64 長が不正です）');
    }
    if (mod > 0) {
      normalized = encoded + '='.repeat(4 - mod);
    }
  }

  const decoded = Buffer.from(normalized, 'base64');
  if (decoded.byteLength === 0 || decoded.toString('base64') !== normalized) {
    throw new Error('Webhook シークレットの形式が不正です（whsec_ 以降が有効な Base64 ではありません）');
  }
  return decoded;
}

/**
 * `ORCA_WEBHOOK_SECRET` 文字列を HMAC-SHA256 鍵バイト列へデコードする。
 * - 未設定・空文字・空白のみ: `null` を返す（署名無効）
 * - `whsec_` プレフィックスあり: プレフィックスを除去して Base64 デコード（Standard Webhooks 標準仕様）
 * - `whsec_` なし: 厳密な Base64 文字列なら Base64 デコード、それ以外は UTF-8 バイト列として扱う
 */
export function decodeWebhookSecret(rawSecret: string | undefined): Buffer | null {
  if (typeof rawSecret !== 'string') {
    return null;
  }
  const trimmed = rawSecret.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)) {
    const encoded = trimmed.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length);
    return decodePrefixedBase64Secret(encoded);
  }

  if (isStrictBase64(trimmed)) {
    return Buffer.from(trimmed, 'base64');
  }

  return Buffer.from(trimmed, 'utf8');
}

/**
 * ログ伏せ字化（SafeLogger）へ登録すべきシークレット派生表現を抽出する。
 * 元のシークレット文字列およびデコード済み Base64 表現を返し、誤出力を多層防御する。
 */
export function extractSecretValuesForRedaction(rawSecret: string | undefined): string[] {
  if (typeof rawSecret !== 'string') {
    return [];
  }
  const trimmed = rawSecret.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const values = new Set<string>([trimmed]);
  if (trimmed.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)) {
    const suffix = trimmed.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length);
    if (suffix.length >= 4) {
      values.add(suffix);
    }
  }

  try {
    const key = decodeWebhookSecret(trimmed);
    if (key && key.byteLength > 0) {
      const b64 = key.toString('base64');
      if (b64.length >= 4) {
        values.add(b64);
      }
      const hex = key.toString('hex');
      if (hex.length >= 4) {
        values.add(hex);
      }
    }
  } catch {
    // 形式不正なシークレットでも生文字列自体のマスク登録は維持する
  }

  return [...values];
}

/**
 * 1 回の送信イベントにつき一意な Standard Webhooks 用 `webhook-id`（`msg_<random>`）を生成する。
 */
export function generateWebhookId(): string {
  return `msg_${randomBytes(16).toString('base64url')}`;
}

/**
 * Standard Webhooks v1 署名値（`v1,<base64>`）を算出する。
 * 署名対象は `${webhookId}.${timestampSec}.${rawBody}` の UTF-8 バイト列。
 */
export function computeStandardWebhookSignature(
  secretKey: Buffer,
  webhookId: string,
  timestampSec: number,
  rawBody: string | Buffer,
): string {
  if (secretKey.byteLength === 0) {
    throw new Error('Webhook 署名鍵が空です');
  }
  if (!webhookId || /\s/.test(webhookId) || webhookId.includes('.')) {
    throw new Error('webhook-id の形式が不正です');
  }
  if (!Number.isInteger(timestampSec) || timestampSec < 0) {
    throw new Error('webhook-timestamp は 0 以上の整数秒で指定してください');
  }

  const hmac = createHmac('sha256', secretKey);
  hmac.update(`${webhookId}.${timestampSec}.`, 'utf8');
  if (Buffer.isBuffer(rawBody)) {
    hmac.update(rawBody);
  } else {
    hmac.update(rawBody, 'utf8');
  }

  return `v1,${hmac.digest('base64')}`;
}

/**
 * Standard Webhooks の 3 ヘッダ（`webhook-id`, `webhook-timestamp`, `webhook-signature`）を生成する。
 */
export function createStandardWebhookHeaders(
  opts: CreateStandardWebhookHeadersOptions,
): StandardWebhookHeaders {
  const secretKey = Buffer.isBuffer(opts.secret) ? opts.secret : decodeWebhookSecret(opts.secret);
  if (!secretKey || secretKey.byteLength === 0) {
    throw new Error('Webhook シークレットが未設定のため署名ヘッダを生成できません');
  }

  const webhookId = opts.webhookId ?? generateWebhookId();
  const timestampSec = opts.timestampSec ?? Math.floor(Date.now() / 1000);
  const signature = computeStandardWebhookSignature(secretKey, webhookId, timestampSec, opts.rawBody);

  return {
    'webhook-id': webhookId,
    'webhook-timestamp': String(timestampSec),
    'webhook-signature': signature,
  };
}

function getHeaderValue(
  headers: WebhookHeaderMap,
  name: string,
  joinWith: string,
): string | undefined {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const val = headers.get(name);
    return val ?? undefined;
  }

  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target || v === undefined) {
      continue;
    }
    if (Array.isArray(v)) {
      return v.join(joinWith);
    }
    return v;
  }
  return undefined;
}

/**
 * 受信した HTTP ヘッダと生ボディを Standard Webhooks 仕様に従い定数時間比較（timingSafeEqual）で検証する。
 * 鍵ローテーション時の空白区切り複数署名（例: `v1,<sig1> v1,<sig2>`）にも対応する。
 */
export function verifyStandardWebhookSignature(
  opts: VerifyStandardWebhookOptions,
): VerifyStandardWebhookResult {
  let secretKey: Buffer | null;
  try {
    secretKey = Buffer.isBuffer(opts.secret) ? opts.secret : decodeWebhookSecret(opts.secret);
  } catch {
    return { ok: false, error: 'Webhook シークレットの形式が不正です' };
  }
  if (!secretKey || secretKey.byteLength === 0) {
    return { ok: false, error: 'Webhook シークレットが設定されていません' };
  }

  const webhookId = getHeaderValue(opts.headers, 'webhook-id', '')?.trim() ?? '';
  if (!webhookId || /\s/.test(webhookId) || webhookId.includes('.')) {
    return { ok: false, error: 'webhook-id ヘッダが不足または不正です' };
  }

  const rawTs = getHeaderValue(opts.headers, 'webhook-timestamp', '')?.trim() ?? '';
  if (!/^\d+$/.test(rawTs)) {
    return { ok: false, error: 'webhook-timestamp ヘッダが不足または不正です' };
  }
  const webhookTimestamp = Number(rawTs);
  if (!Number.isSafeInteger(webhookTimestamp) || webhookTimestamp < 0) {
    return { ok: false, error: 'webhook-timestamp の数値範囲が不正です' };
  }

  const toleranceSec = opts.toleranceSec === undefined ? DEFAULT_WEBHOOK_TOLERANCE_SEC : opts.toleranceSec;
  if (toleranceSec !== null) {
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - webhookTimestamp) > toleranceSec) {
      return { ok: false, error: 'webhook-timestamp が許容時刻範囲外です' };
    }
  }

  const rawSigHeader = getHeaderValue(opts.headers, 'webhook-signature', ' ')?.trim() ?? '';
  if (!rawSigHeader) {
    return { ok: false, error: 'webhook-signature ヘッダが不足しています' };
  }

  const expectedSignature = computeStandardWebhookSignature(
    secretKey,
    webhookId,
    webhookTimestamp,
    opts.rawBody,
  );
  const expectedBuf = Buffer.from(expectedSignature, 'utf8');

  const tokens = rawSigHeader.split(/\s+/).filter((t) => t.length > 0);
  let matched = false;
  for (const token of tokens) {
    if (!token.startsWith('v1,')) {
      continue;
    }
    const candidateBuf = Buffer.from(token, 'utf8');
    if (candidateBuf.byteLength === expectedBuf.byteLength && timingSafeEqual(candidateBuf, expectedBuf)) {
      matched = true;
    }
  }

  if (!matched) {
    return { ok: false, error: 'webhook-signature の検証に失敗しました' };
  }

  return { ok: true, webhookId, webhookTimestamp };
}
