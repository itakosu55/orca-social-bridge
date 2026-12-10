import type {
  WebhookDeliverRequest,
  WebhookDeliverResult,
  WebhookSinkPort,
} from '@orca-social-bridge/application';
import {
  describeSafeWebhookTarget,
  sanitizeErrorMessage,
} from '@orca-social-bridge/application';
import type { SafeLogger } from '@orca-social-bridge/core';
import {
  createStandardWebhookHeaders,
  decodeWebhookSecret,
  extractSecretValuesForRedaction,
} from '@orca-social-bridge/orca-sink';

const MAX_RESPONSE_SNIPPET_CHARS = 240;
const SAFE_JSON_ERROR_KEYS = ['error', 'code', 'reason', 'message', 'detail'] as const;

function extractUrlSecretTokens(rawUrl: string): string[] {
  const tokens = new Set<string>();
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password && parsed.password.length >= 4) tokens.add(parsed.password);
    for (const seg of parsed.pathname.split('/').filter(Boolean)) {
      // Preserve public Orca hook IDs (wh_*) and common route label 'hooks'; redact opaque tokens >= 6 chars
      if (seg === 'hooks' || /^wh_[A-Za-z0-9_-]+$/.test(seg)) continue;
      if (seg.length >= 6) tokens.add(seg);
    }
    for (const val of parsed.searchParams.values()) {
      if (val.length >= 4) tokens.add(val);
    }
  } catch {
    // Ignore malformed URL
  }
  return [...tokens].sort((a, b) => b.length - a.length);
}

function redactResponseText(input: string, request: WebhookDeliverRequest): string {
  let cleaned = input.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';

  if (request.url) {
    cleaned = cleaned.split(request.url).join('[REDACTED_URL]');
    for (const urlToken of extractUrlSecretTokens(request.url)) {
      cleaned = cleaned.split(urlToken).join('[REDACTED]');
    }
  }
  for (const redacted of extractSecretValuesForRedaction(request.signingSecret)) {
    if (redacted.length >= 4) {
      cleaned = cleaned.split(redacted).join('[REDACTED]');
    }
  }
  return sanitizeErrorMessage(cleaned).replace(/\s+/g, ' ').trim();
}

function sanitizeResponseDetail(rawText: string, request: WebhookDeliverRequest): string | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  let candidate = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const safeObj: Record<string, string | number | boolean> = {};
      for (const key of SAFE_JSON_ERROR_KEYS) {
        const val = obj[key];
        if (typeof val === 'string') {
          safeObj[key] = redactResponseText(val, request);
        } else if (typeof val === 'number' || typeof val === 'boolean') {
          safeObj[key] = val;
        }
      }
      if (Object.keys(safeObj).length > 0) {
        candidate = JSON.stringify(safeObj);
      }
    }
  } catch {
    // Non-JSON response body: fall through to redaction
  }

  const cleaned = redactResponseText(candidate, request);
  if (!cleaned) return undefined;
  if (cleaned.length > MAX_RESPONSE_SNIPPET_CHARS) {
    return `${cleaned.slice(0, MAX_RESPONSE_SNIPPET_CHARS - 3)}...`;
  }
  return cleaned;
}

async function readSafeErrorResponseDetail(
  res: Response,
  request: WebhookDeliverRequest,
): Promise<string | undefined> {
  if (typeof res.text !== 'function') {
    return undefined;
  }
  try {
    const raw = await res.text();
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      return undefined;
    }
    return sanitizeResponseDetail(raw, request);
  } catch {
    return undefined;
  }
}

export interface MultiBotOrcaWebhookSinkOptions {
  dryRun?: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
  nowMs?: () => number;
  generateWebhookId?: () => string;
  logger?: SafeLogger;
}

/**
 * Multi-bot WebhookSinkPort implementation dispatching v2 ThinTriggerPayload
 * envelopes with Standard Webhooks HMAC-SHA256 signatures.
 */
export class MultiBotOrcaWebhookSink implements WebhookSinkPort {
  private readonly dryRun: boolean;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly nowMsFn: () => number;
  private readonly generateWebhookIdFn?: () => string;
  private readonly logger?: SafeLogger;

  constructor(options: MultiBotOrcaWebhookSinkOptions = {}) {
    this.dryRun = Boolean(options.dryRun);
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 15_000);
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.nowMsFn = options.nowMs ?? (() => Date.now());
    this.generateWebhookIdFn = options.generateWebhookId;
    this.logger = options.logger;
  }

  async deliver(request: WebhookDeliverRequest): Promise<WebhookDeliverResult> {
    const startMs = this.nowMsFn();

    if (this.logger) {
      this.logger.registerSecret(request.url);
      for (const redacted of extractSecretValuesForRedaction(request.signingSecret)) {
        this.logger.registerSecret(redacted);
      }
    }

    if (this.dryRun) {
      return {
        ok: true,
        statusCode: 200,
        latencyMs: Math.max(0, this.nowMsFn() - startMs),
      };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Invalid protocol');
      }
    } catch {
      return {
        ok: false,
        error: `Invalid webhook URL for ref "${request.webhookRef}"`,
        retryable: false,
        latencyMs: Math.max(0, this.nowMsFn() - startMs),
      };
    }

    const rawBody = JSON.stringify(request.payload);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-idempotency-key': request.idempotencyKey,
    };

    const secretKey = decodeWebhookSecret(request.signingSecret);
    if (secretKey) {
      const sigHeaders = createStandardWebhookHeaders({
        secret: secretKey,
        rawBody,
        webhookId: this.generateWebhookIdFn ? this.generateWebhookIdFn() : undefined,
        timestampSec: Math.floor(this.nowMsFn() / 1000),
      });
      headers['webhook-id'] = sigHeaders['webhook-id'];
      headers['webhook-timestamp'] = sigHeaders['webhook-timestamp'];
      headers['webhook-signature'] = sigHeaders['webhook-signature'];
    }

    try {
      const res = await this.fetchFn(parsedUrl.toString(), {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const latencyMs = Math.max(0, this.nowMsFn() - startMs);

      if (res.ok) {
        return {
          ok: true,
          statusCode: res.status,
          latencyMs,
        };
      }

      const responseDetail = await readSafeErrorResponseDetail(res, request);
      const safeTarget = describeSafeWebhookTarget(parsedUrl.toString());
      const errorMsg = responseDetail ? `HTTP ${res.status}: ${responseDetail}` : `HTTP ${res.status}`;
      this.logger?.warn(
        `v2 Webhook 配送失敗 (ref=${request.webhookRef}, target=${safeTarget}, signed=${Boolean(secretKey)}, ${errorMsg})`,
      );
      const retryable = res.status === 429 || res.status >= 500;
      return {
        ok: false,
        statusCode: res.status,
        error: errorMsg,
        ...(responseDetail ? { responseDetail } : {}),
        retryable,
        latencyMs,
      };
    } catch (err) {
      const latencyMs = Math.max(0, this.nowMsFn() - startMs);
      const safeErr = sanitizeErrorMessage(err);
      const safeTarget = describeSafeWebhookTarget(parsedUrl.toString());
      this.logger?.warn(
        `v2 Webhook 通信エラー (ref=${request.webhookRef}, target=${safeTarget}, signed=${Boolean(secretKey)}, ${safeErr})`,
      );
      return {
        ok: false,
        error: safeErr,
        retryable: true,
        latencyMs,
      };
    }
  }
}
