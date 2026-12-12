import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createSafeLogger, type SafeLogger } from '@orca-social-bridge/core';
import {
  DEFAULT_REMOTE_MCP_MAX_RESPONSE_BYTES,
  DEFAULT_SUPPORTED_PROTOCOL_VERSIONS,
  McpHistoryServer,
  READ_ONLY_MCP_TOOL_NAMES,
  type JsonRpcResponse,
  type McpDataProvider,
} from '@orca-social-bridge/orca-sink';
import {
  CloudflareAccessJwtVerifier,
  type CloudflareAccessJwks,
} from './cloudflare-access-jwt.js';
import { ConfigError, type RemoteMcpAuthMode } from './config.js';
import type { McpClientRegistry } from './v2/mcp-registry.js';
import { isAllowedHostHeader, timingSafeCompareStrings } from './v2/security-middleware.js';
import type { SseBroadcastHub } from './v2/sse-hub.js';

const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 120;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_JSON_RPC_BATCH_SIZE = 20;
const FAILED_TOKEN_CACHE_TTL_MS = 60_000;
const FAILED_TOKEN_CACHE_MAX_ENTRIES = 1024;
const MIN_GATEWAY_TOKEN_LENGTH = 16;
const REMOTE_CLIENT_ID_RE = /^remote:[a-z0-9_-]{1,32}$/;
const BARE_CLIENT_SLUG_RE = /^[a-z0-9_-]{1,25}$/;

export interface RemoteMcpServerOptions {
  host?: string;
  port?: number;
  authMode: RemoteMcpAuthMode;
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
  allowedEmails?: readonly string[];
  jwksCacheTtlMs?: number;
  jwksFetch?: typeof fetch;
  jwksProvider?: () => Promise<CloudflareAccessJwks>;
  gatewayToken?: string;
  allowedHosts?: readonly string[];
  maxResponseBytes?: number;
  maxRequestBytes?: number;
  rateLimitMaxRequests?: number;
  preAuthRateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
  dataProvider: McpDataProvider;
  mcpRegistry?: McpClientRegistry;
  sseHub?: SseBroadcastHub;
  nowMs?: () => number;
  logger?: SafeLogger;
}

export interface RemoteMcpServerStats {
  enabled: boolean;
  host: string;
  port: number;
  authMode: RemoteMcpAuthMode;
  totalRequests: number;
  authRejected: number;
  rateLimited: number;
  toolCalls: number;
  toolErrors: number;
}

export interface RemoteMcpServerHandle {
  readonly server: Server;
  readonly logger: SafeLogger;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  getStats(): RemoteMcpServerStats;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('payload_too_large');
  }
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

function isSupportedJsonContentType(rawContentType: unknown): boolean {
  const rawCt = typeof rawContentType === 'string' ? rawContentType : '';
  const mediaType = rawCt.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mediaType) return false;
  if (mediaType === 'application/json') return true;
  return /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType);
}

async function readBoundedJsonPayload(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  | { ok: true; value: Record<string, unknown> | unknown[] }
  | { ok: false; status: number; error: string; jsonRpcCode?: number }
> {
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
    return { ok: false, status: 400, error: 'invalid_request_body', jsonRpcCode: -32700 };
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return { ok: false, status: 400, error: 'empty_body', jsonRpcCode: -32700 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: 'invalid_json', jsonRpcCode: -32700 };
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { ok: false, status: 400, error: 'empty_json_rpc_batch', jsonRpcCode: -32600 };
    }
    if (parsed.length > MAX_JSON_RPC_BATCH_SIZE) {
      return { ok: false, status: 400, error: 'json_rpc_batch_too_large', jsonRpcCode: -32600 };
    }
    return { ok: true, value: parsed };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, status: 400, error: 'invalid_json_rpc_object', jsonRpcCode: -32600 };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}

function classifyClientHint(rawHint: string): string | null {
  const lower = rawHint.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('claude') || lower.includes('anthropic')) return 'remote:claude';
  if (lower.includes('chatgpt') || lower.includes('openai')) return 'remote:chatgpt';
  if (lower.includes('gemini') || lower.includes('vertex') || lower.includes('bard')) {
    return 'remote:gemini';
  }
  if (lower.includes('muse')) return 'remote:muse';
  return null;
}

export function resolveRemoteClientId(
  req: IncomingMessage,
  rpcPayload?: Record<string, unknown>,
): string {
  const explicitRaw = req.headers['x-remote-client-id'];
  const explicitStr = typeof explicitRaw === 'string' ? explicitRaw.trim().toLowerCase() : '';
  if (explicitStr) {
    if (REMOTE_CLIENT_ID_RE.test(explicitStr)) {
      return explicitStr;
    }
    const classifiedExplicit = classifyClientHint(explicitStr);
    if (classifiedExplicit) {
      return classifiedExplicit;
    }
    if (BARE_CLIENT_SLUG_RE.test(explicitStr)) {
      return `remote:${explicitStr}`;
    }
  }

  if (rpcPayload && rpcPayload.method === 'initialize') {
    const params = rpcPayload.params;
    if (params && typeof params === 'object' && !Array.isArray(params)) {
      const clientInfo = (params as { clientInfo?: unknown }).clientInfo;
      if (clientInfo && typeof clientInfo === 'object' && !Array.isArray(clientInfo)) {
        const clientName = (clientInfo as { name?: unknown }).name;
        if (typeof clientName === 'string') {
          const classified = classifyClientHint(clientName);
          if (classified) return classified;
        }
      }
    }
  }

  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
  const classifiedUa = classifyClientHint(ua);
  if (classifiedUa) return classifiedUa;

  return 'remote:unknown';
}

/**
 * Creates a dedicated, loopback-bound Read-Only MCP HTTP listener completely isolated
 * from the main `:48731` management/control-plane port.
 */
export function createRemoteMcpServer(options: RemoteMcpServerOptions): RemoteMcpServerHandle {
  const host = (options.host ?? '127.0.0.1').trim();
  if (host !== '127.0.0.1') {
    throw new ConfigError(
      `セキュリティポリシーにより REMOTE_MCP_HOST は 127.0.0.1 のみ許可されています（指定値: ${host}）`,
    );
  }

  const requestedPort = options.port ?? 48733;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new ConfigError(`REMOTE_MCP_PORT の範囲が不正です: ${requestedPort}`);
  }

  const authMode = options.authMode;
  const gatewayToken = options.gatewayToken?.trim() ?? '';
  let jwtVerifier: CloudflareAccessJwtVerifier | null = null;

  if (authMode === 'cloudflare_access') {
    jwtVerifier = new CloudflareAccessJwtVerifier({
      teamDomain: options.cfAccessTeamDomain ?? '',
      audience: options.cfAccessAud ?? '',
      allowedEmails: options.allowedEmails ?? [],
      jwksCacheTtlMs: options.jwksCacheTtlMs,
      fetch: options.jwksFetch,
      jwksProvider: options.jwksProvider,
      nowMs: options.nowMs,
    });
  } else if (authMode === 'gateway_token') {
    if (gatewayToken.length < MIN_GATEWAY_TOKEN_LENGTH) {
      throw new ConfigError(
        `REMOTE_MCP_AUTH_MODE=gateway_token の場合は REMOTE_MCP_GATEWAY_TOKEN に ${MIN_GATEWAY_TOKEN_LENGTH} 文字以上のシークレットを設定してください`,
      );
    }
  } else {
    throw new ConfigError(`未対応の REMOTE_MCP_AUTH_MODE です: ${String(authMode)}`);
  }

  const logger =
    options.logger ?? createSafeLogger(gatewayToken ? [gatewayToken] : []);
  if (gatewayToken) {
    logger.registerSecret(gatewayToken);
  }

  // Strip syncCleNow at provider boundary as defense-in-depth alongside McpHistoryServer allowlist.
  const readOnlyProvider: McpDataProvider = {
    listConversations: (o) => options.dataProvider.listConversations(o),
    getRecentMessages: (k, o) => options.dataProvider.getRecentMessages(k, o),
    getMessageContext: (k, m, o) => options.dataProvider.getMessageContext(k, m, o),
    searchMessages: (o) => options.dataProvider.searchMessages(o),
    getChannelCoverage: (k, o) => options.dataProvider.getChannelCoverage(k, o),
    listSpaces: (o) => options.dataProvider.listSpaces(o),
    listActiveConversations: (o) => options.dataProvider.listActiveConversations(o),
    getMessagesInRange: (o) => options.dataProvider.getMessagesInRange(o),
    listCleCourses: (o) => options.dataProvider.listCleCourses(o),
    listCleAssignments: (o) => options.dataProvider.listCleAssignments(o),
  };

  const maxResponseBytes = Math.max(
    1024,
    options.maxResponseBytes ?? DEFAULT_REMOTE_MCP_MAX_RESPONSE_BYTES,
  );
  const mcpServer = new McpHistoryServer(readOnlyProvider, {
    allowedTools: READ_ONLY_MCP_TOOL_NAMES,
    stripLocalPaths: true,
    maxResponseBytes,
    supportedProtocolVersions: DEFAULT_SUPPORTED_PROTOCOL_VERSIONS,
  });

  const allowedHosts = options.allowedHosts ?? [];
  const maxRequestBytes = Math.max(1024, options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES);
  const rateLimitMaxRequests = Math.max(
    1,
    options.rateLimitMaxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  );
  const preAuthRateLimitMaxRequests = Math.max(
    1,
    options.preAuthRateLimitMaxRequests ?? Math.max(rateLimitMaxRequests * 4, 240),
  );
  const rateLimitWindowMs = Math.max(1000, options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS);
  const nowMsFn = options.nowMs ?? (() => Date.now());

  let boundPort = requestedPort;
  let totalRequests = 0;
  let authRejected = 0;
  let rateLimited = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  const failedAuthTimestamps: number[] = [];
  const authenticatedTimestamps: number[] = [];
  const failedTokenCache = new Map<string, number>();

  function hashTokenForCache(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  function isCachedFailedToken(tokenHash: string, nowMs: number): boolean {
    const exp = failedTokenCache.get(tokenHash);
    if (exp === undefined) return false;
    if (exp <= nowMs) {
      failedTokenCache.delete(tokenHash);
      return false;
    }
    return true;
  }

  function rememberFailedToken(tokenHash: string, nowMs: number): void {
    if (failedTokenCache.size >= FAILED_TOKEN_CACHE_MAX_ENTRIES) {
      const firstKey = failedTokenCache.keys().next().value;
      if (firstKey !== undefined) {
        failedTokenCache.delete(firstKey);
      }
    }
    failedTokenCache.set(tokenHash, nowMs + FAILED_TOKEN_CACHE_TTL_MS);
  }

  function checkSlidingWindowLimit(
    timestamps: number[],
    maxRequests: number,
    nowMs: number,
  ): { allowed: boolean; retryAfterSec: number } {
    const cutoff = nowMs - rateLimitWindowMs;
    while (timestamps.length > 0 && timestamps[0]! <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= maxRequests) {
      const oldest = timestamps[0]!;
      const retryAfterMs = Math.max(1000, oldest + rateLimitWindowMs - nowMs);
      return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
    }
    timestamps.push(nowMs);
    return { allowed: true, retryAfterSec: 0 };
  }

  async function processSingleRpcItem(
    req: IncomingMessage,
    rawItem: unknown,
  ): Promise<JsonRpcResponse | null> {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return mcpServer.handleMessage(rawItem);
    }

    const rawPayload = rawItem as Record<string, unknown>;
    const rpcMethod =
      typeof rawPayload.method === 'string' && rawPayload.method.trim().length > 0
        ? rawPayload.method.trim()
        : 'unknown';
    const clientId = resolveRemoteClientId(req, rawPayload);

    try {
      options.mcpRegistry?.recordRequest(clientId, rpcMethod);
    } catch (metricErr) {
      logger.warn('Remote MCP リクエスト記録に失敗しました', metricErr);
    }

    if (rpcMethod === 'tools/call') {
      const params =
        rawPayload.params &&
        typeof rawPayload.params === 'object' &&
        !Array.isArray(rawPayload.params)
          ? (rawPayload.params as Record<string, unknown>)
          : {};
      const toolName = typeof params.name === 'string' ? params.name : 'unknown';
      const startMs = nowMsFn();
      const rpcResponse = await mcpServer.handleMessage(rawPayload);
      const latencyMs = Math.max(0, nowMsFn() - startMs);
      const resultObj = rpcResponse?.result as { isError?: unknown } | undefined;
      const isError = Boolean(rpcResponse?.error || resultObj?.isError);

      toolCalls += 1;
      if (isError) {
        toolErrors += 1;
      }

      try {
        await options.mcpRegistry?.recordToolCall({
          botId: clientId,
          toolName,
          latencyMs,
          isError,
        });
        options.sseHub?.broadcast('metrics', {
          pipeline: 'mcp',
          botId: clientId,
          toolName,
          latencyMs,
          isError,
        });
      } catch (metricErr) {
        logger.warn('Remote MCP テレメトリ記録に失敗しました', metricErr);
      }

      return rpcResponse;
    }

    return mcpServer.handleMessage(rawPayload);
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        totalRequests += 1;

        if (!isAllowedHostHeader(req.headers.host, boundPort > 0 ? boundPort : undefined, allowedHosts)) {
          sendJson(res, 403, { ok: false, error: 'forbidden_host' });
          return;
        }

        const url = new URL(req.url ?? '/', `http://${host}:${boundPort || 48733}`);
        if (url.pathname !== '/mcp') {
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }

        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'POST') {
          sendJson(
            res,
            405,
            { ok: false, error: 'method_not_allowed' },
            { allow: 'POST' },
          );
          return;
        }

        // Authenticate before consuming any rate-limit quota; failures only count in the isolated failed-auth bucket.
        const handleAuthFailure = (reason: string): void => {
          authRejected += 1;
          const failRate = checkSlidingWindowLimit(
            failedAuthTimestamps,
            preAuthRateLimitMaxRequests,
            nowMsFn(),
          );
          if (!failRate.allowed) {
            rateLimited += 1;
            sendJson(
              res,
              429,
              { ok: false, error: 'rate_limit_exceeded' },
              { 'retry-after': String(failRate.retryAfterSec) },
            );
            return;
          }
          logger.warn(`Remote MCP 認証に失敗しました (reason=${reason})`);
          sendJson(res, 401, { ok: false, error: 'unauthorized' });
        };

        if (authMode === 'cloudflare_access' && jwtVerifier) {
          const rawJwtHeader = req.headers['cf-access-jwt-assertion'];
          const rawJwt = typeof rawJwtHeader === 'string' ? rawJwtHeader.trim() : '';
          if (!rawJwt) {
            handleAuthFailure('missing_jwt');
            return;
          }
          const jwtHash = hashTokenForCache(rawJwt);
          if (isCachedFailedToken(jwtHash, nowMsFn())) {
            handleAuthFailure('cached_invalid_jwt');
            return;
          }
          const verifyRes = await jwtVerifier.verifyToken(rawJwt);
          if (!verifyRes.ok) {
            if (verifyRes.error !== 'jwks_fetch_failed') {
              rememberFailedToken(jwtHash, nowMsFn());
            }
            handleAuthFailure(verifyRes.error);
            return;
          }
        } else if (authMode === 'gateway_token') {
          const rawTokenHeader = req.headers['x-remote-mcp-gateway-token'];
          const rawToken = typeof rawTokenHeader === 'string' ? rawTokenHeader.trim() : '';
          if (!rawToken || !timingSafeCompareStrings(rawToken, gatewayToken)) {
            handleAuthFailure('invalid_gateway_token');
            return;
          }
        }

        // Count authenticated MCP quota only after auth succeeds (isolated from auth failures).
        const authRate = checkSlidingWindowLimit(
          authenticatedTimestamps,
          rateLimitMaxRequests,
          nowMsFn(),
        );
        if (!authRate.allowed) {
          rateLimited += 1;
          sendJson(
            res,
            429,
            { ok: false, error: 'rate_limit_exceeded' },
            { 'retry-after': String(authRate.retryAfterSec) },
          );
          return;
        }

        if (!isSupportedJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' });
          return;
        }

        const bodyRes = await readBoundedJsonPayload(req, maxRequestBytes);
        if (!bodyRes.ok) {
          if (bodyRes.jsonRpcCode !== undefined) {
            sendJson(res, bodyRes.status, {
              jsonrpc: '2.0',
              id: null,
              error: { code: bodyRes.jsonRpcCode, message: bodyRes.error },
            });
          } else {
            sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          }
          return;
        }

        if (Array.isArray(bodyRes.value)) {
          const batchResponses: JsonRpcResponse[] = [];
          for (const item of bodyRes.value) {
            const singleRes = await processSingleRpcItem(req, item);
            if (singleRes) {
              batchResponses.push(singleRes);
            }
          }
          if (batchResponses.length === 0) {
            res.writeHead(202, {
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
            res.end();
            return;
          }
          sendJson(res, 200, batchResponses);
          return;
        }

        const rpcResponse = await processSingleRpcItem(req, bodyRes.value);
        if (!rpcResponse) {
          res.writeHead(202, {
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end();
          return;
        }
        sendJson(res, 200, rpcResponse);
      } catch (err) {
        logger.error('Remote MCP リクエスト処理中に予期せぬ例外が発生しました', err);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'internal_error' });
        }
      }
    })();
  });

  function getStats(): RemoteMcpServerStats {
    return {
      enabled: true,
      host,
      port: boundPort,
      authMode,
      totalRequests,
      authRejected,
      rateLimited,
      toolCalls,
      toolErrors,
    };
  }

  return {
    server,
    logger,
    async start() {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(requestedPort, host, () => {
          server.off('error', rejectListen);
          resolveListen();
        });
      });
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
      return {
        host,
        port: boundPort,
        url: `http://${host}:${boundPort}/mcp`,
      };
    },
    async stop() {
      server.closeAllConnections?.();
      if (server.listening) {
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        });
      }
    },
    getStats,
  };
}
