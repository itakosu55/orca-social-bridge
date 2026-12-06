// Google Chat 外部 Webhook 専用 HTTP リスナー（メイン bridge-daemon ポートとは完全分離・ループバック限定）
// 公開エンドポイントは単一の `POST /webhooks/google-chat/<GOOGLE_CHAT_WEBHOOK_PATH_SECRET>` のみ。
// `/health` を含む他の全パス・全メソッドは即座に 404 または 405 で拒否する。

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  createSafeLogger,
  systemClock,
  type Clock,
  type GoogleChatOrcaWebhookPayload,
  type SafeLogger,
} from '@orca-social-bridge/core';
import {
  createWebhookDeliverer,
  extractSecretValuesForRedaction,
  type WebhookDeliverer,
} from '@orca-social-bridge/orca-sink';
import { ConfigError } from './config.js';
import type { GoogleChatMentionFetcher } from './google-chat-mention-fetcher.js';
import {
  firstNonEmptyString,
  GoogleChatPendingQueue,
  normalizeGoogleChatPayload,
  type GoogleChatPendingQueueOptions,
} from './google-chat-pending-queue.js';

const WEBHOOK_PATH_PREFIX = '/webhooks/google-chat/';
const DEFAULT_MAX_BODY_BYTES = 64 * 1024; // 64 KiB
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const MIN_PATH_SECRET_LENGTH = 16;

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function timingSafeSecretEqual(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  return timingSafeEqual(sha256Digest(candidate), sha256Digest(expected));
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

export function isSupportedGoogleChatWebhookContentType(rawContentType: unknown): boolean {
  const rawCt = typeof rawContentType === 'string' ? rawContentType : '';
  if (rawCt.trim() === '') return true;
  const mediaType = rawCt.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType === 'application/json' || mediaType === 'text/plain') return true;
  return /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('payload_too_large');
  }
}

async function readBoundedJsonObject(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim() !== '') {
    const declaredLen = Number(contentLengthHeader);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.resume();
      return { ok: false, status: 413, error: 'payload_too_large' };
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.destroy();
        throw new PayloadTooLargeError();
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return { ok: false, status: 413, error: 'payload_too_large' };
    }
    return { ok: false, status: 400, error: 'invalid_request_body' };
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return { ok: false, status: 400, error: 'empty_body' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'invalid_json_object' };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}

export interface GoogleChatWebhookServerOptions {
  host?: string;
  port?: number;
  pathSecret: string;
  bodyToken?: string;
  debounceMs?: number;
  maxWaitMs?: number;
  maxMessagesPerBatch?: number;
  dedupeTtlMs?: number;
  orcaWebhookUrl?: string;
  orcaWebhookSecret?: string;
  dryRun?: boolean;
  webhookMaxAttempts?: number;
  maxBodyBytes?: number;
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
  clock?: Clock;
  logger?: SafeLogger;
  deliver?: WebhookDeliverer<GoogleChatOrcaWebhookPayload>;
  fetch?: typeof fetch;
  beforeDispatch?: GoogleChatPendingQueueOptions['beforeDispatch'];
  precheckEnabled?: boolean;
  mentionFetcher?: GoogleChatMentionFetcher;
  onWebhookPayload?: (payload: GoogleChatOrcaWebhookPayload) => void;
}

export interface GoogleChatWebhookServerStats {
  enabled: true;
  host: string;
  port: number;
  pendingCount: number;
  pendingConversations: number;
  enqueued: number;
  deduplicated: number;
  dispatchedBatches: number;
  delivered: number;
  failed: number;
  rateLimited: number;
  authRejected: number;
  precheckEnabled: boolean;
  cancelledByOwnerReply: number;
  cancelledByOwnerReaction: number;
  precheckErrors: number;
  pingEnabled: boolean;
  pingRequests: number;
  pingFetchedMessages: number;
  pingEnqueuedMessages: number;
  pingErrors: number;
}

export interface GoogleChatWebhookServerHandle {
  readonly server: Server;
  readonly queue: GoogleChatPendingQueue;
  readonly logger: SafeLogger;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  whenIdle(): Promise<void>;
  getStats(): GoogleChatWebhookServerStats;
}

/**
 * Google Chat 外部 Webhook 専用の独立 HTTP リスナーと待機キューを構築する。
 */
export function createGoogleChatWebhookServer(
  opts: GoogleChatWebhookServerOptions,
): GoogleChatWebhookServerHandle {
  const host = (opts.host ?? '127.0.0.1').trim();
  const requestedPort = opts.port ?? 48732;
  const pathSecret = (opts.pathSecret ?? '').trim();
  if (pathSecret.length < MIN_PATH_SECRET_LENGTH) {
    throw new ConfigError(
      `GOOGLE_CHAT_WEBHOOK_PATH_SECRET は ${MIN_PATH_SECRET_LENGTH} 文字以上で指定してください`,
    );
  }
  if (/[/\\?#\s]/.test(pathSecret)) {
    throw new ConfigError(
      'GOOGLE_CHAT_WEBHOOK_PATH_SECRET に空白や URL 区切り文字（/ ? # \\）は使用できません',
    );
  }

  const bodyToken = opts.bodyToken?.trim() || undefined;
  const orcaWebhookUrl = opts.orcaWebhookUrl?.trim() ?? '';
  const orcaWebhookSecret = opts.orcaWebhookSecret?.trim() ?? '';
  const maxBodyBytes = Math.max(1024, opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const rateLimitMaxRequests = Math.max(1, opts.rateLimitMaxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS);
  const rateLimitWindowMs = Math.max(1000, opts.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS);
  const clock = opts.clock ?? systemClock;

  const secretRedactions = [
    pathSecret,
    ...(bodyToken ? [bodyToken] : []),
    ...(orcaWebhookUrl ? [orcaWebhookUrl] : []),
    ...extractSecretValuesForRedaction(orcaWebhookSecret),
  ].filter((s) => s.length > 0);

  const logger = opts.logger ?? createSafeLogger(secretRedactions);
  for (const s of secretRedactions) {
    logger.registerSecret(s);
  }

  const deliver =
    opts.deliver ??
    createWebhookDeliverer<GoogleChatOrcaWebhookPayload>({
      url: orcaWebhookUrl,
      secret: orcaWebhookSecret,
      dryRun: Boolean(opts.dryRun),
      maxAttempts: opts.webhookMaxAttempts,
      logger,
      fetch: opts.fetch,
      now: opts.clock ? () => opts.clock!.now() : undefined,
    });

  let boundPort = requestedPort;
  let delivered = 0;
  let failed = 0;
  let rateLimited = 0;
  let authRejected = 0;
  const requestTimestamps: number[] = [];

  const queue = new GoogleChatPendingQueue({
    debounceMs: opts.debounceMs,
    maxWaitMs: opts.maxWaitMs,
    maxMessagesPerBatch: opts.maxMessagesPerBatch,
    dedupeTtlMs: opts.dedupeTtlMs,
    clock,
    logger,
    beforeDispatch: opts.beforeDispatch,
    onDispatch: async (payload) => {
      opts.onWebhookPayload?.(payload);
      const result = await deliver(payload);
      if (result === 'sent' || result === 'dry-run') {
        delivered += 1;
      } else {
        failed += 1;
      }
    },
  });

  function checkRateLimit(now: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const cutoff = now - rateLimitWindowMs;
    while (requestTimestamps.length > 0 && requestTimestamps[0]! <= cutoff) {
      requestTimestamps.shift();
    }
    if (requestTimestamps.length >= rateLimitMaxRequests) {
      const oldest = requestTimestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + rateLimitWindowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    requestTimestamps.push(now);
    return { allowed: true };
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? 'GET').toUpperCase();
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname;

        // 公開ポートでは /webhooks/google-chat/<secret> 以外の全パスを即 404 拒否（/health も公開しない）
        if (!pathname.startsWith(WEBHOOK_PATH_PREFIX)) {
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }

        // パスシークレット照合より先にメソッドを検証し、404/405 差異によるシークレット推測を防ぐ
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' });
          return;
        }

        const candidateSecret = pathname.slice(WEBHOOK_PATH_PREFIX.length);
        if (
          !candidateSecret ||
          candidateSecret.includes('/') ||
          !timingSafeSecretEqual(candidateSecret, pathSecret)
        ) {
          authRejected += 1;
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }

        // インメモリレート制限
        const now = clock.now();
        const rate = checkRateLimit(now);
        if (!rate.allowed) {
          rateLimited += 1;
          sendJson(
            res,
            429,
            { ok: false, error: 'rate_limit_exceeded' },
            { 'retry-after': String(rate.retryAfterSec) },
          );
          return;
        }

        // Content-Type 検証（GWS Studio の text/plain やヘッダー未指定、application/json / *+json を受理）
        if (!isSupportedGoogleChatWebhookContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' });
          return;
        }

        // 64KB 上限付き JSON 読み込み
        const bodyRes = await readBoundedJsonObject(req, maxBodyBytes);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          return;
        }

        const rawObj = bodyRes.value;
        // token / secret は第 2 認証にのみ使用し、即座にペイロードから剥離する
        const candidateBodyToken =
          typeof rawObj.token === 'string' && rawObj.token.length > 0
            ? rawObj.token
            : typeof rawObj.secret === 'string' && rawObj.secret.length > 0
              ? rawObj.secret
              : '';
        const { token: _droppedToken, secret: _droppedSecret, ...sanitizedRaw } = rawObj;

        if (bodyToken) {
          if (!candidateBodyToken || !timingSafeSecretEqual(candidateBodyToken, bodyToken)) {
            authRejected += 1;
            logger.warn('Google Chat Webhook の第 2 認証（ボディトークン）に失敗しました');
            sendJson(res, 401, { ok: false, error: 'unauthorized' });
            return;
          }
        }

        const hasText =
          firstNonEmptyString(
            [sanitizedRaw.message, sanitizedRaw.text, sanitizedRaw.content],
            4000,
          ) !== null;
        const explicitMode =
          typeof sanitizedRaw.mode === 'string'
            ? sanitizedRaw.mode.trim().toLowerCase()
            : undefined;
        const isPingMode =
          explicitMode === 'ping' || (!hasText && Boolean(opts.mentionFetcher));

        if (isPingMode) {
          if (!opts.mentionFetcher) {
            sendJson(res, 503, { ok: false, error: 'google_chat_oauth_not_configured' });
            return;
          }
          const spaceObj =
            sanitizedRaw.space &&
            typeof sanitizedRaw.space === 'object' &&
            !Array.isArray(sanitizedRaw.space)
              ? (sanitizedRaw.space as Record<string, unknown>)
              : null;
          const hintSpaceId =
            firstNonEmptyString([sanitizedRaw.spaceId, spaceObj?.id], 200) ?? undefined;
          const hintSpaceName =
            firstNonEmptyString(
              [sanitizedRaw.spaceName, spaceObj?.displayName, spaceObj?.name],
              200,
            ) ?? undefined;
          const hint =
            hintSpaceId || hintSpaceName
              ? { spaceId: hintSpaceId, spaceName: hintSpaceName }
              : undefined;
          void opts.mentionFetcher.triggerPing(hint, (event) => queue.enqueue(event));
          sendJson(res, 202, {
            ok: true,
            mode: 'ping',
            accepted: true,
          });
          return;
        }

        const normalized = normalizeGoogleChatPayload(sanitizedRaw, now);
        if (!normalized.ok) {
          sendJson(res, 400, { ok: false, error: normalized.error });
          return;
        }

        const enqueueResult = queue.enqueue(normalized.value);
        sendJson(res, 202, {
          ok: true,
          queued: enqueueResult === 'added',
          ...(enqueueResult === 'duplicate' ? { duplicate: true } : {}),
          conversationKey: normalized.value.conversationKey,
        });
      } catch (err) {
        logger.error('Google Chat Webhook リクエスト処理中に予期せぬ例外が発生しました', err);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'internal_error' });
        }
      }
    })();
  });

  function getStats(): GoogleChatWebhookServerStats {
    const qStats = queue.getStats();
    const pingStats = opts.mentionFetcher?.getStats() ?? {
      pingRequests: 0,
      pingFetchedMessages: 0,
      pingEnqueuedMessages: 0,
      pingErrors: 0,
    };
    return {
      enabled: true,
      host,
      port: boundPort,
      pendingCount: qStats.pendingMessages,
      pendingConversations: qStats.pendingConversations,
      enqueued: qStats.enqueued,
      deduplicated: qStats.deduplicated,
      dispatchedBatches: qStats.dispatchedBatches,
      delivered,
      failed,
      rateLimited,
      authRejected,
      precheckEnabled: Boolean(opts.precheckEnabled ?? opts.beforeDispatch),
      cancelledByOwnerReply: qStats.cancelledByOwnerReply,
      cancelledByOwnerReaction: qStats.cancelledByOwnerReaction,
      precheckErrors: qStats.precheckErrors,
      pingEnabled: Boolean(opts.mentionFetcher),
      pingRequests: pingStats.pingRequests,
      pingFetchedMessages: pingStats.pingFetchedMessages,
      pingEnqueuedMessages: pingStats.pingEnqueuedMessages,
      pingErrors: pingStats.pingErrors,
    };
  }

  async function whenIdle(): Promise<void> {
    while (true) {
      await opts.mentionFetcher?.whenIdle();
      await queue.whenIdle();
      if ((!opts.mentionFetcher || opts.mentionFetcher.isIdle()) && queue.isIdle()) {
        break;
      }
    }
  }

  return {
    server,
    queue,
    logger,
    async start() {
      queue.start();
      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          server.once('error', rejectListen);
          server.listen(requestedPort, host, () => {
            server.off('error', rejectListen);
            resolveListen();
          });
        });
      } catch (err) {
        queue.stop();
        throw err;
      }
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
      const displayHost = host.includes(':') ? `[${host}]` : host;
      return {
        host,
        port: boundPort,
        url: `http://${displayHost}:${boundPort}`,
      };
    },
    async stop() {
      queue.stop();
      await whenIdle();
      server.closeAllConnections?.();
      if (server.listening) {
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        });
      }
    },
    whenIdle,
    getStats,
  };
}
