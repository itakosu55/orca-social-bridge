// 機密情報（トークン・Cookie・認証情報など）の除去・マスクおよびテキスト安全化ユーティリティ

const SENSITIVE_QUERY_KEY_PATTERN =
  /^(token|access_token|refresh_token|auth|authorization|key|api_key|apikey|secret|session|session_id|cookie|sig|signature|password|passwd|ticket|code|ex|is|hm)$/i;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DISCORD_ATTACHMENT_CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

/**
 * Discord 添付ファイルダウンロード URL が厳格なホワイトリスト（HTTPS かつ cdn.discordapp.com / media.discordapp.net）に
 * 一致するか検証し、正規化 URL 文字列を返す。それ以外は null を返す（SSRF 防止）。
 */
export function validateDiscordAttachmentUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    if (!DISCORD_ATTACHMENT_CDN_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * パス構成要素（channelId / messageId / attachmentId 等）を安全な単一ディレクトリ／ファイル名断片へサニタイズする。
 */
export function sanitizeSafePathSegment(raw: unknown, fallback = 'unknown', maxLength = 80): string {
  if (typeof raw !== 'string') return fallback;
  let cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength);
  }
  return cleaned;
}

/**
 * 添付ファイル名をパストラバーサル（.. / / \）・制御文字除去の上で安全なファイル名へサニタイズする。
 */
export function sanitizeAttachmentFilename(raw: unknown, maxLength = 120): string {
  if (typeof raw !== 'string') return 'attachment';
  let cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.\s]+/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'attachment';
  }
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx > 0 && cleaned.length - dotIdx <= 16) {
    const ext = cleaned.slice(dotIdx);
    const stemMax = Math.max(1, maxLength - ext.length);
    return `${cleaned.slice(0, stemMax)}${ext}`;
  }
  return cleaned.slice(0, maxLength);
}

/**
 * URL 内の認証情報（userinfo や機密クエリパラメータ）をマスクして安全な表示用文字列を返す。
 */
export function sanitizeUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return '';
  }

  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '[REDACTED]';
      parsed.password = '[REDACTED]';
    }

    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    const qIndex = rawUrl.indexOf('?');
    return qIndex >= 0 ? `${rawUrl.slice(0, qIndex)}?[REDACTED_QUERY]` : rawUrl;
  }
}

/**
 * サロゲートペア（絵文字等）を壊さずに長すぎるテキストを切り詰める。
 */
export function safeTruncate(value: unknown, maxLength = 500): string {
  if (typeof value !== 'string') {
    return '';
  }
  if (maxLength <= 0) {
    return '';
  }
  if (value.length <= maxLength) {
    return value;
  }
  const chars = Array.from(value);
  if (chars.length <= maxLength) {
    return value;
  }
  return `${chars.slice(0, maxLength).join('')}…`;
}

/**
 * テキスト中の既知の機密文字列および一般的な Authorization Bearer トークンを伏せ字化する。
 */
export function maskSecretsInText(text: string, secrets: readonly string[] = []): string {
  let masked = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      masked = masked.split(secret).join('[REDACTED]');
    }
  }
  // Bearer トークン・Standard Webhooks シークレット／署名形式の誤出力を防ぐ
  masked = masked.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  masked = masked.replace(/\bwhsec_[A-Za-z0-9+/=_-]{4,}/g, 'whsec_[REDACTED]');
  masked = masked.replace(/\bv1,[A-Za-z0-9+/]{16,}={0,2}(?=[\s"'`)\]},;]|$)/g, 'v1,[REDACTED]');
  return masked;
}

/**
 * URL がループバックアドレス（127.0.0.1 / localhost / [::1]）かつ http(s) か判定する。
 */
export function isLoopbackUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface SafeLogger {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
  registerSecret(secret: string): void;
}

/**
 * 登録された機密値を自動で伏せ字化する標準エラー出力ロガーを作成する。
 * MCP サーバーや CLI で stdout（プロトコル出力）を汚さないよう stderr へ出力する。
 */
export function createSafeLogger(
  initialSecrets: readonly string[] = [],
  writeLine: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
): SafeLogger {
  const secrets = new Set<string>(initialSecrets.filter((s) => s.length >= 4));

  const format = (level: 'INFO' | 'WARN' | 'ERROR', message: string, meta?: unknown): string => {
    const ts = new Date().toISOString();
    const safeMsg = maskSecretsInText(message, [...secrets]);
    if (meta === undefined) {
      return `${ts} [${level}] ${safeMsg}`;
    }
    let serialized: string;
    try {
      serialized = meta instanceof Error ? meta.message : JSON.stringify(meta);
    } catch {
      serialized = String(meta);
    }
    const safeMeta = maskSecretsInText(serialized, [...secrets]);
    return `${ts} [${level}] ${safeMsg} ${safeMeta}`;
  };

  return {
    registerSecret(secret: string): void {
      if (secret.length >= 4) {
        secrets.add(secret);
      }
    },
    info(message: string, meta?: unknown): void {
      writeLine(format('INFO', message, meta));
    },
    warn(message: string, meta?: unknown): void {
      writeLine(format('WARN', message, meta));
    },
    error(message: string, meta?: unknown): void {
      writeLine(format('ERROR', message, meta));
    },
  };
}
