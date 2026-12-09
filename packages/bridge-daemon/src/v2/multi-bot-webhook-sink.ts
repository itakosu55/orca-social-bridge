import type {
  WebhookDeliverRequest,
  WebhookDeliverResult,
  WebhookSinkPort,
} from '@orca-social-bridge/application';
import { sanitizeErrorMessage } from '@orca-social-bridge/application';
import type { SafeLogger } from '@orca-social-bridge/core';
import {
  createStandardWebhookHeaders,
  decodeWebhookSecret,
  extractSecretValuesForRedaction,
} from '@orca-social-bridge/orca-sink';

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

      const retryable = res.status === 429 || res.status >= 500;
      return {
        ok: false,
        statusCode: res.status,
        error: `HTTP ${res.status}`,
        retryable,
        latencyMs,
      };
    } catch (err) {
      const latencyMs = Math.max(0, this.nowMsFn() - startMs);
      return {
        ok: false,
        error: sanitizeErrorMessage(err),
        retryable: true,
        latencyMs,
      };
    }
  }
}
