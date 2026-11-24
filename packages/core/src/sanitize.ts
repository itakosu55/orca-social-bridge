// 機密情報（トークン・Cookie・認証情報など）の除去・マスクおよびテキスト安全化ユーティリティ

const SENSITIVE_QUERY_KEY_PATTERN =
  /^(token|access_token|refresh_token|auth|authorization|key|api_key|apikey|secret|session|session_id|cookie|sig|signature|password|passwd|ticket|code|ex|is|hm)$/i;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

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
