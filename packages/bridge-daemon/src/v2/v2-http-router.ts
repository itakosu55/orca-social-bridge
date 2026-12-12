import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import {
  BOT_DIRECTORY_CONFIG_KEY,
  collectVaultWebhookBots,
  DebounceWindow,
  extractDeliverTargetsFromRoutingTable,
  extractOrcaHookIdFromUrl,
  isValidOptInBotId,
  parseBotDirectoryConfig,
  parseReviewConfig,
  parseRoutingTable,
  parseWebhookBotOptInConfig,
  parseWebhookTargetsConfig,
  resolveBotDisplayName,
  resolveCanonicalBotId,
  resolveEffectiveWebhookBotOptIn,
  REVIEW_CONFIG_KEY,
  StorageRetentionPolicySchema,
  WEBHOOK_BOTS_CONFIG_KEY,
  WEBHOOK_TARGETS_CONFIG_KEY,
  type BotDirectoryEntry,
  type RoutingTable,
  type ThinTriggerPayload,
  type WebhookTargetBinding,
} from '@orca-social-bridge/domain';
import {
  DailyReviewService,
  OptimisticConcurrencyError,
  PollingScheduler,
  ReviewGuardError,
  SecretLeakageError,
  toBucketHour,
  type DeliveryEventType,
  type EvaluateRoutingDryRunUseCase,
  type FlushDueOutboxUseCase,
  type InMemoryDomainEventBus,
  type ManageConfigUseCase,
  type OutboxBatchStatus,
  type ReconcileOutboxRoutingUseCase,
  type ReplayOutboxBatchUseCase,
} from '@orca-social-bridge/application';
import {
  maskSecretValue,
  runStorageMaintenance,
  SqliteOutboxRepository,
  SqliteStoragePolicyRepository,
  SqliteTelemetryRepository,
  UnifiedSqliteCommunicationRepository,
  webhookSigningSecretKey,
  webhookUrlSecretKey,
  type FileSecretVault,
} from '@orca-social-bridge/infra-sqlite';
import type { CrawlPolicy, SqliteHistoryStore } from '@orca-social-bridge/core';
import { decodeWebhookSecret, McpHistoryServer, type McpToolProfile } from '@orca-social-bridge/orca-sink';
import type { ExtensionHeartbeatTracker } from '../adapters/extension-heartbeat.js';
import type { SourceManifestRegistry } from '../adapters/manifest-registry.js';
import type { AuthLifecycleManager } from './auth-lifecycle.js';
import type { McpClientRegistry } from './mcp-registry.js';
import { MultiBotOrcaWebhookSink } from './multi-bot-webhook-sink.js';
import type { OrcaTopologyInspector } from './orca-topology-inspector.js';
import { parseHostHeader, type LocalWebSecurityMiddleware } from './security-middleware.js';
import type { SseBroadcastHub } from './sse-hub.js';

export interface WebhookTestRecord {
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  error?: string;
  testedAt: string;
}

export interface V2HttpContext {
  security: LocalWebSecurityMiddleware;
  eventBus: InMemoryDomainEventBus;
  secretVault: FileSecretVault;
  outboxRepo: SqliteOutboxRepository;
  telemetryRepo: SqliteTelemetryRepository;
  manifestRegistry: SourceManifestRegistry;
  pollingScheduler: PollingScheduler;
  extensionHeartbeat: ExtensionHeartbeatTracker;
  mcpHistoryServer: McpHistoryServer;
  mcpReviewerServer?: McpHistoryServer;
  mcpRegistry: McpClientRegistry;
  topologyInspector: OrcaTopologyInspector;
  sseHub: SseBroadcastHub;
  manageConfig: ManageConfigUseCase;
  dryRunUseCase: EvaluateRoutingDryRunUseCase;
  flushOutboxUseCase: FlushDueOutboxUseCase;
  replayOutboxUseCase: ReplayOutboxBatchUseCase;
  reconcileOutboxRoutingUseCase?: ReconcileOutboxRoutingUseCase;
  dailyReviewService?: DailyReviewService;
  historyStore?: SqliteHistoryStore;
  db?: DatabaseSync;
  dbFile?: string | null;
  commRepo?: UnifiedSqliteCommunicationRepository;
  storagePolicyRepo?: SqliteStoragePolicyRepository;
  authLifecycle?: AuthLifecycleManager;
  getUptimeSec?: () => number;
  testWebhookSink?: MultiBotOrcaWebhookSink;
  v2WebhookFetch?: typeof fetch;
  nowMs?: () => number;
}

const MAX_V2_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_ROUTING_TABLE: RoutingTable = {
  version: 1,
  defaultAction: { type: 'store_only', reason: 'default' },
  rules: [],
};

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

async function readJsonBody(
  req: IncomingMessage,
  allowEmpty = false,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_V2_BODY_BYTES) {
      return { ok: false, status: 413, error: 'request_body_too_large' };
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    if (allowEmpty) return { ok: true, value: {} };
    return { ok: false, status: 400, error: 'empty_request_body' };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
}

function safeDecodePathParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function isValidSecretKey(key: string): boolean {
  return /^[a-zA-Z0-9._:-]{1,128}$/.test(key);
}

export class V2HttpRouter {
  private readonly webhookTests = new Map<string, WebhookTestRecord>();
  private readonly nowMsFn: () => number;
  private readonly liveTestSink: MultiBotOrcaWebhookSink;

  constructor(private readonly ctx: V2HttpContext) {
    this.nowMsFn = ctx.nowMs ?? (() => Date.now());
    this.liveTestSink =
      ctx.testWebhookSink ??
      new MultiBotOrcaWebhookSink({
        dryRun: false,
        fetch: ctx.v2WebhookFetch,
        nowMs: this.nowMsFn,
      });
  }

  /**
   * Attempts to handle `/mcp`, `/v1/extension/heartbeat`, and `/v2/*` routes.
   * Returns `true` if handled, `false` to fall through to legacy v1 routing.
   */
  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = url.pathname;

    // 1. Handle CORS preflight without wildcard CORS
    if (
      method === 'OPTIONS' &&
      (path.startsWith('/v2/') || path === '/mcp' || path === '/mcp/review' || path === '/v1/extension/heartbeat')
    ) {
      res.writeHead(204, this.ctx.security.getCorsPreflightHeaders(req));
      res.end();
      return true;
    }

    for (const [k, v] of Object.entries(this.ctx.security.getExtensionCorsHeaders(req))) {
      res.setHeader(k, v);
    }

    // 2. Public v2 auth endpoints (Host check already verified by caller; CSRF checked here)
    if ((path === '/v2/auth/status' || path === '/v2/auth/session') && method === 'GET') {
      const auth = this.ctx.security.authenticateRequest(req);
      const hostCtx = this.ctx.security.resolveWebAuthnHostContext(req);
      const passkeyCountForHost =
        this.ctx.authLifecycle && hostCtx.rpId
          ? this.ctx.authLifecycle.countPasskeysForRpId(hostCtx.rpId)
          : 0;
      sendJson(res, 200, {
        ok: true,
        authenticated: auth.authenticated,
        method: auth.method,
        ...(auth.authenticated && auth.method === 'session'
          ? { authMethod: auth.authMethod, expiresAt: auth.expiresAt }
          : {}),
        passkeySupportedHost: hostCtx.passkeySupportedHost,
        rpId: hostCtx.rpId,
        passkeyAvailable: hostCtx.passkeySupportedHost && passkeyCountForHost > 0,
        passkeyCountForHost,
        ...(hostCtx.suggestedLocalUrl ? { suggestedLocalUrl: hostCtx.suggestedLocalUrl } : {}),
      });
      return true;
    }

    if (path === '/v2/auth/passkey/login/options' && method === 'POST') {
      const auth = this.ctx.security.authenticateRequest(req);
      const csrf = this.ctx.security.validateCsrf(req, auth, { allowAnonymousSameOrigin: true });
      if (!csrf.ok) {
        sendJson(res, csrf.status, { ok: false, error: csrf.error });
        return true;
      }
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const hostCtx = this.ctx.security.resolveWebAuthnHostContext(req);
      const resOpts = await this.ctx.authLifecycle.createPasskeyLoginOptions(hostCtx);
      if (!resOpts.ok) {
        sendJson(res, resOpts.status, { ok: false, error: resOpts.error });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        challengeId: resOpts.challengeId,
        options: resOpts.options,
      });
      return true;
    }

    if (path === '/v2/auth/passkey/login/verify' && method === 'POST') {
      const auth = this.ctx.security.authenticateRequest(req);
      const csrf = this.ctx.security.validateCsrf(req, auth, { allowAnonymousSameOrigin: true });
      if (!csrf.ok) {
        sendJson(res, csrf.status, { ok: false, error: csrf.error });
        return true;
      }
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      const hostCtx = this.ctx.security.resolveWebAuthnHostContext(req);
      const verifyRes = await this.ctx.authLifecycle.verifyPasskeyLogin(hostCtx, bodyRes.value);
      if (!verifyRes.ok) {
        sendJson(res, verifyRes.status, { ok: false, error: verifyRes.error });
        return true;
      }
      const sessionRes = this.ctx.security.issueSessionForMethod('passkey', {
        secure: this.ctx.security.isHttpsRequest(req),
      });
      res.setHeader('Set-Cookie', sessionRes.cookieHeader);
      sendJson(res, 200, {
        ok: true,
        authenticated: true,
        method: sessionRes.method,
        authMethod: sessionRes.method,
        expiresAt: sessionRes.expiresAt,
      });
      return true;
    }

    if (
      (path === '/v2/auth/session' ||
        path === '/v2/auth/login' ||
        path === '/v2/auth/ticket-exchange') &&
      method === 'POST'
    ) {
      const auth = this.ctx.security.authenticateRequest(req);
      const csrf = this.ctx.security.validateCsrf(req, auth, { allowAnonymousSameOrigin: true });
      if (!csrf.ok) {
        sendJson(res, csrf.status, { ok: false, error: csrf.error });
        return true;
      }

      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }

      const sessionRes = this.ctx.security.createSessionFromCredentials(
        bodyRes.value as { token?: unknown; ticket?: unknown },
        { secure: this.ctx.security.isHttpsRequest(req) },
      );
      if (!sessionRes.ok) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return true;
      }

      res.setHeader('Set-Cookie', sessionRes.cookieHeader);
      sendJson(res, 200, {
        ok: true,
        authenticated: true,
        method: sessionRes.method,
        authMethod: sessionRes.method,
        expiresAt: sessionRes.expiresAt,
      });
      return true;
    }

    if (path === '/v2/auth/logout' && method === 'POST') {
      const auth = this.ctx.security.authenticateRequest(req);
      const csrf = this.ctx.security.validateCsrf(req, auth, { allowAnonymousSameOrigin: true });
      if (!csrf.ok) {
        sendJson(res, csrf.status, { ok: false, error: csrf.error });
        return true;
      }
      this.ctx.security.logout(req, res);
      sendJson(res, 200, { ok: true, authenticated: false });
      return true;
    }

    // 3. Extension heartbeat on /v1/extension/heartbeat and /v2/extension/heartbeat + /v2/extension/status
    const isV1Heartbeat = path === '/v1/extension/heartbeat';
    const isV2Route = path.startsWith('/v2/');
    const isMcpRoute = path === '/mcp';
    const isMcpReviewRoute = path === '/mcp/review';

    if (!isV1Heartbeat && !isV2Route && !isMcpRoute && !isMcpReviewRoute) {
      return false;
    }

    // Authenticate & validate CSRF for all protected /mcp, /v1/extension/heartbeat, /v2/* routes
    const auth = this.ctx.security.authenticateRequest(req);
    if (!auth.authenticated) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return true;
    }

    const csrf = this.ctx.security.validateCsrf(req, auth);
    if (!csrf.ok) {
      sendJson(res, csrf.status, { ok: false, error: csrf.error });
      return true;
    }

    // /v1/extension/heartbeat & /v2/extension/heartbeat
    if ((isV1Heartbeat || path === '/v2/extension/heartbeat') && method === 'POST') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      try {
        const prev = this.ctx.extensionHeartbeat.getStatus();
        const status = this.ctx.extensionHeartbeat.recordHeartbeat(bodyRes.value);
        if (
          prev.stage !== status.stage ||
          prev.connected !== status.connected ||
          prev.degraded !== status.degraded ||
          prev.connectionStatus !== status.connectionStatus ||
          prev.lastError !== status.lastError
        ) {
          this.ctx.topologyInspector.invalidateCache();
        }
        this.ctx.sseHub.broadcast('extension', status);
        sendJson(res, 200, { ok: true, status });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'invalid_heartbeat_payload',
        });
      }
      return true;
    }

    if (path === '/v2/extension/status' && method === 'GET') {
      sendJson(res, 200, { ok: true, status: this.ctx.extensionHeartbeat.getStatus() });
      return true;
    }

    // Daemon-hosted /mcp (reader) & /mcp/review (reviewer) JSON-RPC 2.0 endpoints
    if (isMcpRoute || isMcpReviewRoute) {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      await this.handleMcpPost(req, res, url, isMcpReviewRoute ? 'reviewer' : 'standard_reader');
      return true;
    }

    // SSE Stream
    if (path === '/v2/stream' && method === 'GET') {
      this.ctx.sseHub.attachClient(req, res);
      return true;
    }

    // Mint one-time auth ticket (for CLI `pnpm ui`)
    if (path === '/v2/auth/ticket' && method === 'POST') {
      const bodyRes = await readJsonBody(req, true);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      const ttlRaw =
        bodyRes.value && typeof bodyRes.value === 'object' && !Array.isArray(bodyRes.value)
          ? (bodyRes.value as { ttlMs?: unknown }).ttlMs
          : undefined;
      const ttlMs = typeof ttlRaw === 'number' && Number.isFinite(ttlRaw) ? ttlRaw : undefined;
      const issued = this.ctx.security.issueOneTimeTicket(ttlMs);
      sendJson(res, 200, { ok: true, ...issued });
      return true;
    }

    // Mint 1-click localhost ticket URL so user on 127.0.0.1 can hop to localhost for Passkey setup
    if (path === '/v2/auth/localhost-ticket' && method === 'POST') {
      const issued = this.ctx.security.issueOneTimeTicket();
      const parsedHost = parseHostHeader(req.headers.host);
      const boundPort = this.ctx.security.getBoundPort();
      const effectivePort = parsedHost?.port ?? (boundPort > 0 ? boundPort : 48731);
      const portSuffix = effectivePort !== 80 ? `:${effectivePort}` : '';
      const localhostUrl = `http://localhost${portSuffix}/?ticket=${encodeURIComponent(issued.ticket)}`;
      sendJson(res, 200, {
        ok: true,
        url: localhostUrl,
        ticket: issued.ticket,
        expiresAt: issued.expiresAt,
      });
      return true;
    }

    // Passkey management (authenticated)
    if (path === '/v2/auth/passkeys' && method === 'GET') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const hostCtx = this.ctx.security.resolveWebAuthnHostContext(req);
      sendJson(res, 200, {
        ok: true,
        passkeys: this.ctx.authLifecycle.listPasskeys(hostCtx.rpId),
      });
      return true;
    }

    if (path === '/v2/auth/passkey/register/options' && method === 'POST') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const bodyRes = await readJsonBody(req, true);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      const label =
        bodyRes.value && typeof bodyRes.value === 'object' && !Array.isArray(bodyRes.value)
          ? (bodyRes.value as { label?: unknown }).label
          : undefined;
      const hostCtx = this.ctx.security.resolveWebAuthnHostContext(req);
      const resOpts = await this.ctx.authLifecycle.createPasskeyRegistrationOptions(hostCtx, label);
      if (!resOpts.ok) {
        sendJson(res, resOpts.status, { ok: false, error: resOpts.error });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        challengeId: resOpts.challengeId,
        options: resOpts.options,
      });
      return true;
    }

    if (path === '/v2/auth/passkey/register/verify' && method === 'POST') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      const hostCtx = this.ctx.security.resolveWebAuthnHostContext(req);
      const verifyRes = await this.ctx.authLifecycle.verifyPasskeyRegistration(hostCtx, bodyRes.value);
      if (!verifyRes.ok) {
        sendJson(res, verifyRes.status, { ok: false, error: verifyRes.error });
        return true;
      }
      sendJson(res, 200, { ok: true, passkey: verifyRes.passkey });
      return true;
    }

    const passkeyDeleteMatch = /^\/v2\/auth\/passkeys\/([^/]+)$/.exec(path);
    if (passkeyDeleteMatch && method === 'DELETE') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const id = decodeURIComponent(passkeyDeleteMatch[1]!);
      if (!id) {
        sendJson(res, 400, { ok: false, error: 'invalid_passkey_id' });
        return true;
      }
      const deleted = this.ctx.authLifecycle.deletePasskey(id);
      if (!deleted) {
        sendJson(res, 404, { ok: false, error: 'passkey_not_found' });
        return true;
      }
      sendJson(res, 200, { ok: true, deletedId: id });
      return true;
    }

    // Auth provider statuses & interactive re-auth triggers
    if (path === '/v2/auth/providers' && method === 'GET') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        providers: this.ctx.authLifecycle.getProvidersSnapshot(),
        ...(this.ctx.getUptimeSec ? { uptimeSec: this.ctx.getUptimeSec() } : {}),
      });
      return true;
    }

    if ((path === '/v2/auth/cle/launch' || path === '/v2/pollers/cle/reauth') && method === 'POST') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const resLaunch = await this.ctx.authLifecycle.launchCleReauth();
      if (!resLaunch.ok) {
        sendJson(res, resLaunch.status, { ok: false, error: resLaunch.error, state: resLaunch.state });
        return true;
      }
      sendJson(res, 202, { ok: true, started: true, state: resLaunch.state });
      return true;
    }

    const googleReauthMatch = /^\/v2\/auth\/google\/(google_chat|gmail)\/reauth$/.exec(path);
    if (googleReauthMatch && method === 'POST') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const service = googleReauthMatch[1] as 'google_chat' | 'gmail';
      const flowRes = await this.ctx.authLifecycle.startGoogleOAuthReauth(service);
      if (!flowRes.ok) {
        sendJson(res, flowRes.status, { ok: false, error: flowRes.error, state: flowRes.state });
        return true;
      }
      sendJson(res, 202, { ok: true, service, state: flowRes.state });
      return true;
    }

    const googleCredsMatch = /^\/v2\/auth\/google\/(google_chat|gmail)\/credentials$/.exec(path);
    if (googleCredsMatch && method === 'PUT') {
      if (!this.ctx.authLifecycle) {
        sendJson(res, 503, { ok: false, error: 'auth_lifecycle_unavailable' });
        return true;
      }
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      const service = googleCredsMatch[1] as 'google_chat' | 'gmail';
      try {
        const saved = this.ctx.authLifecycle.saveGoogleOAuthClientCredentials(service, bodyRes.value);
        sendJson(res, 200, { ...saved, service });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'invalid_oauth_client_credentials',
        });
      }
      return true;
    }

    // GET /v2/manifests
    if (path === '/v2/manifests' && method === 'GET') {
      const manifests = this.ctx.manifestRegistry.listManifests();
      const observedEntities = this.ctx.manifestRegistry.getObservedEntities();
      sendJson(res, 200, {
        ok: true,
        manifests,
        observedEntities,
      });
      return true;
    }

    // Routing rules & dry-run
    if (path === '/v2/routing/rules' && method === 'GET') {
      const snap = await this.ctx.manageConfig.getSnapshot();
      const rawTable = snap.entries['routing.table'];
      const routingTable = rawTable ? parseRoutingTable(rawTable) : DEFAULT_ROUTING_TABLE;
      const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
      sendJson(res, 200, {
        ok: true,
        revisionId: snap.revisionId,
        routingTable,
        botDirectory,
      });
      return true;
    }

    if (path === '/v2/routing/rules' && method === 'PUT') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      const rawTable = obj.routingTable !== undefined ? obj.routingTable : obj;
      const expectedRevision =
        typeof obj.expectedRevision === 'number' ? obj.expectedRevision : undefined;
      const summary =
        typeof obj.summary === 'string' && obj.summary.trim().length > 0
          ? obj.summary.trim()
          : 'Updated routing rules';

      try {
        const parsedTable = parseRoutingTable(rawTable);
        const revision = await this.ctx.manageConfig.updateConfig({
          expectedRevision,
          patch: { 'routing.table': parsedTable },
          summary,
        });
        const reconcileError = await this.finalizeCommittedConfigUpdate();
        const botDirectory = this.extractBotDirectoryFromEntries(revision.snapshot);
        sendJson(res, 200, {
          ok: true,
          revisionId: revision.revisionId,
          routingTable: parsedTable,
          botDirectory,
          ...(reconcileError ? { reconcileError } : {}),
        });
      } catch (err) {
        this.sendConfigError(res, err);
      }
      return true;
    }

    if (path === '/v2/routing/dry-run' && method === 'POST') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      try {
        const routingTable =
          obj.routingTable !== undefined ? parseRoutingTable(obj.routingTable) : undefined;
        const result = await this.ctx.dryRunUseCase.execute({
          envelope: obj.envelope,
          source: typeof obj.source === 'string' ? obj.source : undefined,
          itemKey: typeof obj.itemKey === 'string' ? obj.itemKey : undefined,
          routingTable,
          recentContextLimit:
            typeof obj.recentContextLimit === 'number' ? obj.recentContextLimit : undefined,
          maxDigestChars: typeof obj.maxDigestChars === 'number' ? obj.maxDigestChars : undefined,
        });

        sendJson(res, 200, {
          ok: true,
          envelope: result.envelope,
          decision: result.decision,
          matchedRule: result.decision.matchedRuleId
            ? { id: result.decision.matchedRuleId, name: result.decision.matchedRuleName }
            : null,
          targetBotId:
            result.decision.action.type === 'deliver' ? result.decision.action.targetBotId : null,
          debouncePolicy:
            result.decision.action.type === 'deliver'
              ? (result.decision.action.debouncePolicy ?? null)
              : null,
          evaluationTrace: result.decision.evaluations,
          previewPayload: result.previewPayload,
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'dry_run_failed',
        });
      }
      return true;
    }

    // Webhooks management
    if (path === '/v2/webhooks' && method === 'GET') {
      const { webhooks, optIn, botDirectory } = await this.buildMaskedWebhooksList();
      sendJson(res, 200, { ok: true, webhooks, optIn, botDirectory });
      return true;
    }

    const webhookOptInMatch = /^\/v2\/webhooks\/([^/]+)\/opt-in$/.exec(path);
    if (webhookOptInMatch && method === 'PUT') {
      const botId = safeDecodePathParam(webhookOptInMatch[1]!);
      if (botId === null || !isValidOptInBotId(botId)) {
        sendJson(res, 400, { ok: false, error: 'invalid_bot_id' });
        return true;
      }
      const rawNormalizedBotId = botId.trim();
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      if (typeof obj.optedIn !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'optedIn_boolean_required' });
        return true;
      }
      if (
        obj.expectedRevision !== undefined &&
        (typeof obj.expectedRevision !== 'number' ||
          !Number.isInteger(obj.expectedRevision) ||
          obj.expectedRevision < 0)
      ) {
        sendJson(res, 400, { ok: false, error: 'invalid_expected_revision' });
        return true;
      }
      const optedIn = obj.optedIn;
      const expectedRevision = obj.expectedRevision as number | undefined;

      try {
        const snap = await this.ctx.manageConfig.getSnapshot();
        const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
        const webhookTargets = this.extractWebhookTargetsFromEntries(snap.entries);
        const normalizedBotId = resolveCanonicalBotId(rawNormalizedBotId, botDirectory);
        let ruleTargetBots = new Set<string>();
        let webhookRefToBot = new Map<string, string>();
        const rawTable = snap.entries['routing.table'];
        if (rawTable) {
          try {
            const parsedTable = parseRoutingTable(rawTable);
            const extracted = extractDeliverTargetsFromRoutingTable(parsedTable);
            ruleTargetBots = new Set([...extracted.ruleTargetBots].map((id) => resolveCanonicalBotId(id, botDirectory)));
            for (const [ref, target] of extracted.webhookRefToBot.entries()) {
              webhookRefToBot.set(ref, resolveCanonicalBotId(target, botDirectory));
            }
          } catch {
            // Ignore malformed routing table
          }
        }
        const { vaultWebhookBots } = collectVaultWebhookBots(
          this.ctx.secretVault.listMetadata(),
          webhookRefToBot,
          webhookTargets,
        );
        let storedOptIn: unknown = snap.entries[WEBHOOK_BOTS_CONFIG_KEY];
        if (storedOptIn !== undefined && storedOptIn !== null) {
          storedOptIn = parseWebhookBotOptInConfig(storedOptIn);
        }
        const current = resolveEffectiveWebhookBotOptIn({
          storedConfig: storedOptIn,
          vaultWebhookBots,
          ruleTargetBots,
        });
        const nextSet = new Set(current.optInBotIds.map((id) => resolveCanonicalBotId(id, botDirectory)));
        if (optedIn) {
          nextSet.add(normalizedBotId);
        } else {
          nextSet.delete(normalizedBotId);
        }
        const nextConfig = parseWebhookBotOptInConfig({
          version: 1,
          optInBotIds: [...nextSet].sort((a, b) => a.localeCompare(b)),
        });
        const displayName = resolveBotDisplayName(normalizedBotId, botDirectory);
        const revision = await this.ctx.manageConfig.updateConfig({
          expectedRevision: expectedRevision ?? snap.revisionId,
          patch: { [WEBHOOK_BOTS_CONFIG_KEY]: nextConfig },
          summary: `${optedIn ? 'Opted in' : 'Opted out'} webhook bot "${displayName}" (${normalizedBotId})`,
        });
        this.ctx.topologyInspector.invalidateCache();
        sendJson(res, 200, {
          ok: true,
          botId: normalizedBotId,
          botDisplayName: displayName,
          optedIn,
          revisionId: revision.revisionId,
          webhookOptIn: {
            explicit: true,
            optInBotIds: nextConfig.optInBotIds,
          },
        });
      } catch (err) {
        this.sendConfigError(res, err);
      }
      return true;
    }

    const webhookTestMatch = /^\/v2\/webhooks\/([^/]+)\/test$/.exec(path);
    if (webhookTestMatch && method === 'POST') {
      const botId = safeDecodePathParam(webhookTestMatch[1]!);
      if (botId === null || !isValidOptInBotId(botId)) {
        sendJson(res, 400, { ok: false, error: 'invalid_bot_id' });
        return true;
      }
      const normalizedRef = botId.trim();
      const creds = this.ctx.secretVault.resolveWebhookTarget(normalizedRef);
      if (!creds) {
        sendJson(res, 404, { ok: false, error: `Webhook not configured for ref "${normalizedRef}"` });
        return true;
      }

      const snap = await this.ctx.manageConfig.getSnapshot();
      const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
      const webhookTargets = this.extractWebhookTargetsFromEntries(snap.entries);
      let resolvedBotId = webhookTargets[normalizedRef]?.botId ?? resolveCanonicalBotId(normalizedRef, botDirectory);
      if (resolvedBotId === normalizedRef && snap.entries['routing.table']) {
        try {
          const table = parseRoutingTable(snap.entries['routing.table']);
          const mapped = extractDeliverTargetsFromRoutingTable(table).webhookRefToBot.get(normalizedRef);
          if (mapped) resolvedBotId = resolveCanonicalBotId(mapped, botDirectory);
        } catch {
          // Ignore malformed routing table
        }
      }
      const targetBotName = resolveBotDisplayName(resolvedBotId, botDirectory);

      const nowMs = this.nowMsFn();
      const testPayload: ThinTriggerPayload = {
        schemaVersion: 2,
        platform: 'system',
        source: 'system',
        conversationKey: `system:webhook_test:${resolvedBotId}`,
        targetBotId: resolvedBotId,
        ...(targetBotName && targetBotName !== resolvedBotId ? { targetBotName } : {}),
        handlingStatus: 'informational',
        requiresReplyDraft: false,
        triggerCount: 0,
        digest: [
          'source: "system"',
          `target_bot: ${JSON.stringify(targetBotName || resolvedBotId)}`,
          `target_bot_id: ${JSON.stringify(resolvedBotId)}`,
          `webhook_ref: ${JSON.stringify(normalizedRef)}`,
          'event: "webhook_test"',
          `tested_at: ${JSON.stringify(new Date(nowMs).toISOString())}`,
        ].join('\n'),
      };

      const deliverRes = await this.liveTestSink.deliver({
        batchId: `test_${normalizedRef}_${nowMs}`,
        webhookRef: normalizedRef,
        url: creds.url,
        signingSecret: creds.signingSecret,
        payload: testPayload,
        idempotencyKey: `test_${normalizedRef}_${nowMs}`,
      });

      const record: WebhookTestRecord = {
        ok: deliverRes.ok,
        statusCode: deliverRes.statusCode,
        latencyMs: deliverRes.latencyMs,
        ...(deliverRes.error ? { error: deliverRes.error } : {}),
        testedAt: new Date(nowMs).toISOString(),
      };
      this.webhookTests.set(normalizedRef, record);

      sendJson(res, deliverRes.ok ? 200 : 502, {
        botId: resolvedBotId,
        webhookRef: normalizedRef,
        botDisplayName: targetBotName,
        ...record,
      });
      return true;
    }

    const webhookBotMatch = /^\/v2\/webhooks\/([^/]+)$/.exec(path);
    if (webhookBotMatch && method === 'PUT') {
      const rawRef = safeDecodePathParam(webhookBotMatch[1]!);
      if (rawRef === null || !isValidOptInBotId(rawRef)) {
        sendJson(res, 400, { ok: false, error: 'invalid_bot_id' });
        return true;
      }
      const webhookRef = rawRef.trim();
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : undefined;
      const rawSecret =
        typeof obj.signingSecret === 'string'
          ? obj.signingSecret.trim()
          : typeof obj.secret === 'string'
            ? obj.secret.trim()
            : undefined;
      const explicitBotId =
        typeof obj.botId === 'string' && isValidOptInBotId(obj.botId) ? obj.botId.trim() : undefined;

      let extractedHookId: string | null = null;
      if (rawUrl !== undefined) {
        if (rawUrl.length === 0) {
          this.ctx.secretVault.deleteSecret(webhookUrlSecretKey(webhookRef));
        } else {
          try {
            const parsed = new URL(rawUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              throw new Error('http/https required');
            }
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_webhook_url' });
            return true;
          }
          extractedHookId = extractOrcaHookIdFromUrl(rawUrl);
          this.ctx.secretVault.setSecret(webhookUrlSecretKey(webhookRef), rawUrl);
        }
      }

      if (rawSecret !== undefined) {
        if (rawSecret.length === 0) {
          this.ctx.secretVault.deleteSecret(webhookSigningSecretKey(webhookRef));
        } else {
          try {
            decodeWebhookSecret(rawSecret);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_signing_secret' });
            return true;
          }
          this.ctx.secretVault.setSecret(webhookSigningSecretKey(webhookRef), rawSecret);
        }
      }

      let metadataSaved = true;
      let metadataUpdated = false;
      if (explicitBotId || extractedHookId) {
        metadataSaved = false;
        let lastMetadataError: unknown = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const snap = await this.ctx.manageConfig.getSnapshot();
            const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
            const existingTargets = this.extractWebhookTargetsFromEntries(snap.entries);
            const prevBinding = existingTargets[webhookRef];
            let routingBotId: string | undefined;
            const rawRouting = snap.entries['routing.table'];
            if (rawRouting !== undefined) {
              try {
                const parsedRouting = parseRoutingTable(rawRouting);
                routingBotId = extractDeliverTargetsFromRoutingTable(parsedRouting).webhookRefToBot.get(webhookRef);
              } catch {
                // Ignore malformed routing.table while computing fallback binding
              }
            }

            let resolvedBotId: string | undefined;
            if (explicitBotId) {
              resolvedBotId = resolveCanonicalBotId(explicitBotId, botDirectory);
            } else if (prevBinding?.botId) {
              resolvedBotId = resolveCanonicalBotId(prevBinding.botId, botDirectory);
            } else if (routingBotId) {
              resolvedBotId = resolveCanonicalBotId(routingBotId, botDirectory);
            } else {
              const canonFromRef = resolveCanonicalBotId(webhookRef, botDirectory);
              if (
                canonFromRef !== webhookRef ||
                Object.hasOwn(botDirectory, webhookRef)
              ) {
                resolvedBotId = canonFromRef;
              }
            }

            if (!resolvedBotId) {
              // No known Bot association yet (e.g. URL-only save for a custom ref before rules/botId).
              // Avoid fabricating botId = webhookRef; preserve existing routing assignment until set.
              metadataSaved = true;
              break;
            }

            const nowIso = new Date(this.nowMsFn()).toISOString();
            const nextTargets: Record<string, WebhookTargetBinding> = {
              ...existingTargets,
              [webhookRef]: {
                ...(prevBinding ?? {}),
                webhookRef,
                botId: resolvedBotId,
                ...(extractedHookId
                  ? { hookId: extractedHookId }
                  : prevBinding?.hookId
                    ? { hookId: prevBinding.hookId }
                    : {}),
                updatedAt: nowIso,
              },
            };
            await this.ctx.manageConfig.updateConfig({
              expectedRevision: snap.revisionId,
              patch: {
                [WEBHOOK_TARGETS_CONFIG_KEY]: {
                  version: 1,
                  targets: nextTargets,
                },
              },
              summary: `Updated webhook target metadata for ref "${webhookRef}"`,
            });
            metadataSaved = true;
            metadataUpdated = true;
            break;
          } catch (err) {
            lastMetadataError = err;
            if (err instanceof OptimisticConcurrencyError && attempt < 2) {
              continue;
            }
            break;
          }
        }
        if (!metadataSaved) {
          this.ctx.topologyInspector.invalidateCache();
          sendJson(res, lastMetadataError instanceof OptimisticConcurrencyError ? 409 : 500, {
            ok: false,
            error: 'webhook_target_metadata_save_failed',
            secretSaved: true,
            metadataSaved: false,
            retryable: true,
            webhookRef,
          });
          return true;
        }
      }

      this.ctx.topologyInspector.invalidateCache();
      const { webhooks } = await this.buildMaskedWebhooksList();
      const updated = webhooks.find((w) => w.webhookRef === webhookRef) ?? null;
      sendJson(res, 200, {
        ok: true,
        botId: updated?.botId ?? explicitBotId ?? webhookRef,
        webhookRef,
        ...(metadataUpdated ? { metadataSaved: true } : {}),
        webhook: updated,
      });
      return true;
    }

    // Outbox & DLQ
    if (path === '/v2/outbox' && method === 'GET') {
      const statusParam = url.searchParams.get('status')?.trim();
      const limitRaw = Number(url.searchParams.get('limit') ?? '100');
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 100;
      const allStatuses: OutboxBatchStatus[] = ['pending', 'delivering', 'delivered', 'dead_letter', 'canceled'];
      const counts: Record<OutboxBatchStatus, number> = {
        pending: 0,
        delivering: 0,
        delivered: 0,
        dead_letter: 0,
        canceled: 0,
      };
      const allBatches = [];
      for (const st of allStatuses) {
        const list = this.ctx.outboxRepo.listBatchesByStatus(st, limit);
        counts[st] = list.length;
        if (!statusParam || statusParam === st) {
          allBatches.push(...list);
        }
      }
      allBatches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const snap = await this.ctx.manageConfig.getSnapshot();
      const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
      sendJson(res, 200, {
        ok: true,
        batches: allBatches.slice(0, limit),
        counts,
        botDirectory,
      });
      return true;
    }

    if (path === '/v2/outbox/replay-batch' && method === 'POST') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      const batchIds = Array.isArray(obj.batchIds)
        ? obj.batchIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : [];
      const flushImmediately = obj.flushImmediately !== false;
      const results: Array<{ batchId: string; ok: boolean; status?: string; error?: string }> = [];
      for (const batchId of batchIds) {
        try {
          const r = await this.ctx.replayOutboxUseCase.execute({ batchId, flushImmediately });
          results.push({ batchId, ok: true, status: r.status });
        } catch (err) {
          results.push({
            batchId,
            ok: false,
            error: err instanceof Error ? err.message : 'replay_failed',
          });
        }
      }
      this.ctx.sseHub.broadcast('outbox', { action: 'replay_batch', count: results.length });
      sendJson(res, 200, { ok: true, results });
      return true;
    }

    const outboxActionMatch = /^\/v2\/outbox\/([^/]+)\/(flush|cancel|replay)$/.exec(path);
    if (outboxActionMatch && method === 'POST') {
      const batchId = decodeURIComponent(outboxActionMatch[1]!);
      const action = outboxActionMatch[2]!;
      const batch = this.ctx.outboxRepo.getBatchById(batchId);
      if (!batch) {
        sendJson(res, 404, { ok: false, error: `outbox_batch_not_found: ${batchId}` });
        return true;
      }

      if (action === 'flush') {
        if (batch.status !== 'pending') {
          sendJson(res, 409, { ok: false, error: `batch_not_pending: ${batch.status}` });
          return true;
        }
        const result = await this.ctx.flushOutboxUseCase.execute({ batchId });
        this.ctx.sseHub.broadcast('outbox', { action: 'flush', batchId, result });
        sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (action === 'cancel') {
        if (batch.status !== 'pending') {
          sendJson(res, 409, { ok: false, error: `batch_not_pending: ${batch.status}` });
          return true;
        }
        const nowMs = this.nowMsFn();
        const nowIso = new Date(nowMs).toISOString();
        const window = DebounceWindow.restore(batch.windowState);
        window.cancel('manual_cancel', nowMs);
        const updated = {
          ...batch,
          status: 'canceled' as const,
          windowState: window.snapshot(),
          updatedAt: nowIso,
        };
        this.ctx.outboxRepo.saveBatch(updated);
        this.ctx.telemetryRepo.recordEvent({
          eventId: `evt_cancel_${batchId}_${nowMs}_${randomUUID()}`,
          batchId,
          source: batch.source,
          conversationKey: batch.conversationKey,
          targetBotId: batch.targetBotId,
          eventType: 'canceled',
          status: 'ok',
          latencyMs: null,
          detail: { reason: 'manual_cancel' },
          createdAt: nowIso,
        });
        this.ctx.sseHub.broadcast('outbox', { action: 'cancel', batchId, status: 'canceled' });
        sendJson(res, 200, { ok: true, batch: updated });
        return true;
      }

      if (action === 'replay') {
        const bodyRes = await readJsonBody(req, true);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          return true;
        }
        const obj =
          bodyRes.value && typeof bodyRes.value === 'object' && !Array.isArray(bodyRes.value)
            ? (bodyRes.value as Record<string, unknown>)
            : {};
        const flushImmediately = obj.flushImmediately !== false;
        try {
          const result = await this.ctx.replayOutboxUseCase.execute({
            batchId,
            flushImmediately,
          });
          this.ctx.sseHub.broadcast('outbox', { action: 'replay', batchId, result });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, 409, {
            ok: false,
            error: err instanceof Error ? err.message : 'replay_failed',
          });
        }
        return true;
      }
    }

    // Revisioned config endpoints
    if (path === '/v2/config' && method === 'GET') {
      const snap = await this.ctx.manageConfig.getSnapshot();
      sendJson(res, 200, { ok: true, ...snap });
      return true;
    }

    if (path === '/v2/config' && method === 'PUT') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      try {
        const revision = await this.ctx.manageConfig.updateConfig({
          expectedRevision:
            typeof obj.expectedRevision === 'number' ? obj.expectedRevision : undefined,
          patch:
            obj.patch && typeof obj.patch === 'object' && !Array.isArray(obj.patch)
              ? (obj.patch as Record<string, unknown>)
              : undefined,
          replaceEntries:
            obj.replaceEntries &&
            typeof obj.replaceEntries === 'object' &&
            !Array.isArray(obj.replaceEntries)
              ? (obj.replaceEntries as Record<string, unknown>)
              : obj.entries && typeof obj.entries === 'object' && !Array.isArray(obj.entries)
                ? (obj.entries as Record<string, unknown>)
                : undefined,
          removeKeys: Array.isArray(obj.removeKeys)
            ? obj.removeKeys.filter((k): k is string => typeof k === 'string')
            : undefined,
          summary:
            typeof obj.summary === 'string' && obj.summary.trim().length > 0
              ? obj.summary.trim()
              : 'Updated configuration',
        });
        const reconcileError = await this.finalizeCommittedConfigUpdate();
        sendJson(res, 200, {
          ok: true,
          revision,
          ...(reconcileError ? { reconcileError } : {}),
        });
      } catch (err) {
        this.sendConfigError(res, err);
      }
      return true;
    }

    if (path === '/v2/config/revisions' && method === 'GET') {
      const limitRaw = Number(url.searchParams.get('limit') ?? '50');
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
      const revisions = await this.ctx.manageConfig.listRevisions(limit);
      sendJson(res, 200, { ok: true, revisions });
      return true;
    }

    if (path === '/v2/config/rollback' && method === 'POST') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      if (typeof obj.targetRevisionId !== 'number' || !Number.isInteger(obj.targetRevisionId)) {
        sendJson(res, 400, { ok: false, error: 'targetRevisionId_required' });
        return true;
      }
      try {
        const revision = await this.ctx.manageConfig.rollbackToRevision({
          targetRevisionId: obj.targetRevisionId,
          expectedRevision:
            typeof obj.expectedRevision === 'number' ? obj.expectedRevision : undefined,
          summary: typeof obj.summary === 'string' ? obj.summary : undefined,
        });
        const reconcileError = await this.finalizeCommittedConfigUpdate();
        sendJson(res, 200, {
          ok: true,
          revision,
          ...(reconcileError ? { reconcileError } : {}),
        });
      } catch (err) {
        this.sendConfigError(res, err);
      }
      return true;
    }

    if (path === '/v2/config/export' && method === 'GET') {
      const exported = await this.ctx.manageConfig.exportSafeJson();
      sendJson(res, 200, exported);
      return true;
    }

    if (path === '/v2/config/import' && method === 'POST') {
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const obj = bodyRes.value as Record<string, unknown>;
      const payload = obj.payload !== undefined ? obj.payload : obj;
      try {
        const revision = await this.ctx.manageConfig.importSafeJson(payload, {
          expectedRevision:
            typeof obj.expectedRevision === 'number' ? obj.expectedRevision : undefined,
          summary: typeof obj.summary === 'string' ? obj.summary : undefined,
        });
        const reconcileError = await this.finalizeCommittedConfigUpdate();
        sendJson(res, 200, {
          ok: true,
          revision,
          ...(reconcileError ? { reconcileError } : {}),
        });
      } catch (err) {
        this.sendConfigError(res, err);
      }
      return true;
    }

    // Secrets (masked metadata only)
    if (path === '/v2/secrets' && method === 'GET') {
      const secrets = this.ctx.secretVault.listMetadata();
      sendJson(res, 200, { ok: true, secrets });
      return true;
    }

    const secretKeyMatch = /^\/v2\/secrets\/([^/]+)$/.exec(path);
    if (secretKeyMatch && method === 'PUT') {
      const key = decodeURIComponent(secretKeyMatch[1]!);
      if (!isValidSecretKey(key)) {
        sendJson(res, 400, { ok: false, error: 'invalid_secret_key' });
        return true;
      }
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
        sendJson(res, 400, { ok: false, error: 'expected_object_body' });
        return true;
      }
      const val = (bodyRes.value as Record<string, unknown>).value;
      if (typeof val !== 'string') {
        sendJson(res, 400, { ok: false, error: 'secret_value_string_required' });
        return true;
      }
      const meta = this.ctx.secretVault.setSecret(key, val);
      this.ctx.topologyInspector.invalidateCache();
      sendJson(res, 200, { ok: true, secret: meta });
      return true;
    }

    // Pollers
    if (path === '/v2/pollers' && method === 'GET') {
      const pollers = await this.ctx.pollingScheduler.getStatus();
      sendJson(res, 200, { ok: true, pollers });
      return true;
    }

    const pollerTriggerMatch = /^\/v2\/pollers\/([^/]+)\/trigger$/.exec(path);
    if (pollerTriggerMatch && method === 'POST') {
      const source = decodeURIComponent(pollerTriggerMatch[1]!);
      if (!this.ctx.pollingScheduler.hasSource(source)) {
        sendJson(res, 404, { ok: false, error: `unknown_poller_source: ${source}` });
        return true;
      }
      const bodyRes = await readJsonBody(req, true);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      const obj =
        bodyRes.value && typeof bodyRes.value === 'object' && !Array.isArray(bodyRes.value)
          ? (bodyRes.value as Record<string, unknown>)
          : {};
      const force = typeof obj.force === 'boolean' ? obj.force : true;
      const result = await this.ctx.pollingScheduler.triggerPollNow(source, { force });
      const [poller] = await this.ctx.pollingScheduler.getStatus(source);
      this.ctx.sseHub.broadcast('poller', { action: 'trigger', source, result, poller });
      sendJson(res, 200, { ok: true, result, poller: poller ?? null });
      return true;
    }

    // Metrics & Audit Events
    if (path === '/v2/metrics' && method === 'GET') {
      const hoursRaw = Number(url.searchParams.get('hours') ?? '24');
      const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? Math.min(24 * 90, Math.floor(hoursRaw)) : 24;
      const nowMs = this.nowMsFn();
      const fromBucketHour =
        url.searchParams.get('fromBucketHour') ?? toBucketHour(nowMs - hours * 3_600_000);
      const toBucket = url.searchParams.get('toBucketHour') ?? undefined;
      const pipeline = url.searchParams.get('pipeline') ?? undefined;
      const metric = url.searchParams.get('metric') ?? undefined;
      const metrics = this.ctx.telemetryRepo.queryMetrics({
        pipeline,
        metric,
        fromBucketHour,
        toBucketHour: toBucket,
      });
      const snap = await this.ctx.manageConfig.getSnapshot();
      const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
      sendJson(res, 200, {
        ok: true,
        hours,
        fromBucketHour,
        toBucketHour: toBucket ?? null,
        metrics,
        botDirectory,
      });
      return true;
    }

    if (path === '/v2/audit-events' && method === 'GET') {
      const source = url.searchParams.get('source') ?? undefined;
      const targetBotId = url.searchParams.get('targetBotId') ?? undefined;
      const eventTypeRaw = url.searchParams.get('eventType') ?? undefined;
      const limitRaw = Number(url.searchParams.get('limit') ?? '100');
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 100;
      const events = this.ctx.telemetryRepo.listEvents({
        source,
        targetBotId,
        eventType: eventTypeRaw as DeliveryEventType | undefined,
        limit,
      });
      const snap = await this.ctx.manageConfig.getSnapshot();
      const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
      sendJson(res, 200, { ok: true, count: events.length, events, botDirectory });
      return true;
    }

    // MCP Clients Telemetry
    if (path === '/v2/mcp/clients' && method === 'GET') {
      const snap = await this.ctx.manageConfig.getSnapshot();
      const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
      const clients = this.ctx.mcpRegistry.listClients().map((c) => ({
        ...c,
        botDisplayName: resolveBotDisplayName(c.botId, botDirectory),
      }));
      sendJson(res, 200, { ok: true, clients, botDirectory });
      return true;
    }

    // Recent CanonicalEnvelopes for Dry-Run sample picker
    if (path === '/v2/messages/recent' && method === 'GET') {
      const source = url.searchParams.get('source')?.trim() || undefined;
      const conversationKey = url.searchParams.get('conversationKey')?.trim() || undefined;
      const limitRaw = Number(url.searchParams.get('limit') ?? '25');
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 25;
      const envelopes = this.ctx.commRepo
        ? this.ctx.commRepo.listEnvelopes({ source, conversationKey, limit })
        : [];
      sendJson(res, 200, { ok: true, count: envelopes.length, envelopes });
      return true;
    }

    // Storage retention policies & SQLite maintenance
    if (path === '/v2/storage/policies' && method === 'GET') {
      const policies = this.buildEffectiveStoragePolicies();
      const stats = this.collectStorageStats();
      sendJson(res, 200, { ok: true, policies, stats });
      return true;
    }

    const storagePolicyMatch = /^\/v2\/storage\/policies\/([^/]+)$/.exec(path);
    if (storagePolicyMatch && method === 'PUT') {
      if (!this.ctx.storagePolicyRepo) {
        sendJson(res, 503, { ok: false, error: 'storage_policy_repo_unavailable' });
        return true;
      }
      const source = decodeURIComponent(storagePolicyMatch[1]!);
      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      try {
        const parsed = StorageRetentionPolicySchema.parse(bodyRes.value);
        const saved = this.ctx.storagePolicyRepo.upsertPolicy(source, parsed, this.nowMsFn());
        this.ctx.sseHub.broadcast('config', { kind: 'storage_policy_updated', source, policy: saved.policy });
        sendJson(res, 200, { ok: true, policy: saved });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'invalid_storage_policy',
        });
      }
      return true;
    }

    if (path === '/v2/storage/maintenance' && method === 'POST') {
      if (!this.ctx.db) {
        sendJson(res, 503, { ok: false, error: 'database_unavailable' });
        return true;
      }
      const bodyRes = await readJsonBody(req, true);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return true;
      }
      const obj =
        bodyRes.value && typeof bodyRes.value === 'object' && !Array.isArray(bodyRes.value)
          ? (bodyRes.value as Record<string, unknown>)
          : {};
      const result = runStorageMaintenance(this.ctx.db, {
        nowMs: this.nowMsFn(),
        optimizeFts: typeof obj.optimizeFts === 'boolean' ? obj.optimizeFts : true,
        walCheckpoint: typeof obj.walCheckpoint === 'boolean' ? obj.walCheckpoint : true,
      });
      const stats = this.collectStorageStats();
      sendJson(res, 200, { ok: true, result, stats });
      return true;
    }

    // Orca Topology Inspector
    if (path === '/v2/topology' && method === 'GET') {
      const refreshRaw = url.searchParams.get('refresh');
      const refresh = refreshRaw === '1' || refreshRaw === 'true';
      const topology = await this.ctx.topologyInspector.inspect({ refresh });
      sendJson(res, 200, { ok: true, ...topology });
      return true;
    }

    // Daily Review Cursor Management & Audit APIs
    if (path.startsWith('/v2/review/')) {
      return this.handleReviewRoute(req, res, url, method, path);
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
  }

  private async handleReviewRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    path: string,
  ): Promise<boolean> {
    if (path === '/v2/review/crawl-policy') {
      if (!this.ctx.historyStore) {
        sendJson(res, 503, { ok: false, error: 'history_store_unavailable' });
        return true;
      }
      if (method === 'GET') {
        const platform = url.searchParams.get('platform')?.trim() || undefined;
        const query = url.searchParams.get('query')?.trim() || undefined;
        const limitRaw = Number(url.searchParams.get('limit') ?? '250');
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 250;
        const spaces = this.ctx.historyStore.listSpaces({ platform, query });
        const conversations = this.ctx.historyStore.listConversations({ platform, query, limit });
        sendJson(res, 200, { ok: true, spaces, conversations });
        return true;
      }
      if (method === 'PUT') {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          return true;
        }
        if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
          sendJson(res, 400, { ok: false, error: 'expected_object_body' });
          return true;
        }
        const obj = bodyRes.value as Record<string, unknown>;
        const targetType = typeof obj.targetType === 'string' ? obj.targetType : '';
        const rawPolicy = typeof obj.policy === 'string' ? obj.policy : '';
        if (rawPolicy !== 'default' && rawPolicy !== 'priority' && rawPolicy !== 'excluded') {
          sendJson(res, 400, { ok: false, error: 'invalid_crawl_policy' });
          return true;
        }
        const policy = rawPolicy as CrawlPolicy;

        if (targetType === 'space') {
          const platform = typeof obj.platform === 'string' && obj.platform.trim() ? obj.platform.trim() : 'discord';
          const spaceId = typeof obj.spaceId === 'string' ? obj.spaceId.trim() : '';
          if (!spaceId) {
            sendJson(res, 400, { ok: false, error: 'spaceId_required' });
            return true;
          }
          this.ctx.historyStore.setSpaceCrawlPolicy(platform, spaceId, policy);
          this.ctx.sseHub.broadcast('config', {
            kind: 'crawl_policy_updated',
            targetType: 'space',
            platform,
            spaceId,
            policy,
          });
          sendJson(res, 200, { ok: true, targetType: 'space', platform, spaceId, policy });
          return true;
        }

        if (targetType === 'conversation') {
          const conversationKey =
            typeof obj.conversationKey === 'string' ? obj.conversationKey.trim() : '';
          if (!conversationKey) {
            sendJson(res, 400, { ok: false, error: 'conversationKey_required' });
            return true;
          }
          const updated = this.ctx.historyStore.setConversationCrawlPolicy(conversationKey, policy);
          if (!updated) {
            sendJson(res, 404, { ok: false, error: 'conversation_not_found' });
            return true;
          }
          this.ctx.sseHub.broadcast('config', {
            kind: 'crawl_policy_updated',
            targetType: 'conversation',
            conversationKey,
            policy,
          });
          sendJson(res, 200, { ok: true, targetType: 'conversation', conversationKey, policy });
          return true;
        }

        sendJson(res, 400, { ok: false, error: 'invalid_target_type' });
        return true;
      }
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }

    const reviewService = this.ctx.dailyReviewService;
    if (!reviewService) {
      sendJson(res, 503, { ok: false, error: 'daily_review_service_unavailable' });
      return true;
    }

    try {
      if (path === '/v2/review/status' && method === 'GET') {
        const botId = url.searchParams.get('botId')?.trim() || undefined;
        const status = await reviewService.getStatus(botId);
        sendJson(res, 200, { ok: true, ...status });
        return true;
      }

      if (path === '/v2/review/cursors' && method === 'GET') {
        const limitRaw = Number(url.searchParams.get('limit') ?? '100');
        const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
        const onlyPendingRaw = url.searchParams.get('onlyPending');
        const onlyPending = onlyPendingRaw === '1' || onlyPendingRaw === 'true';
        const statusFilter = url.searchParams.get('status')?.trim() || undefined;
        const searchFilter = url.searchParams.get('search')?.trim().toLowerCase() || '';
        const resCursors = await reviewService.listCursors({
          botId: url.searchParams.get('botId')?.trim() || undefined,
          platform: url.searchParams.get('platform')?.trim() || undefined,
          onlyPending,
          limit:
            statusFilter || searchFilter
              ? 500
              : Number.isFinite(limitRaw) && limitRaw > 0
                ? Math.min(500, Math.floor(limitRaw))
                : 100,
          offset:
            statusFilter || searchFilter
              ? 0
              : Number.isFinite(offsetRaw) && offsetRaw >= 0
                ? Math.floor(offsetRaw)
                : 0,
        });
        let filtered = resCursors.cursors;
        if (statusFilter) {
          filtered = filtered.filter((c) => c.lastStatus === statusFilter);
        }
        if (searchFilter) {
          filtered = filtered.filter(
            (c) =>
              c.conversationKey.toLowerCase().includes(searchFilter) ||
              (c.spaceName ?? '').toLowerCase().includes(searchFilter) ||
              (c.channelName ?? '').toLowerCase().includes(searchFilter),
          );
        }
        const safeLimit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 100;
        const safeOffset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
        const paged = statusFilter || searchFilter ? filtered.slice(safeOffset, safeOffset + safeLimit) : filtered;
        sendJson(res, 200, {
          ok: true,
          total: statusFilter || searchFilter ? filtered.length : resCursors.total,
          cursors: paged,
        });
        return true;
      }

      if (path === '/v2/review/batches' && method === 'GET') {
        const limitRaw = Number(url.searchParams.get('limit') ?? '30');
        const statusParam = url.searchParams.get('status')?.trim();
        const validStatus =
          statusParam === 'in_progress' ||
          statusParam === 'committed' ||
          statusParam === 'aborted' ||
          statusParam === 'expired'
            ? statusParam
            : undefined;
        const batches = reviewService.listBatches({
          botId: url.searchParams.get('botId')?.trim() || undefined,
          status: validStatus,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 30,
        });
        sendJson(res, 200, { ok: true, total: batches.length, batches });
        return true;
      }

      const batchDetailMatch = /^\/v2\/review\/batches\/([^/]+)$/.exec(path);
      if (batchDetailMatch && method === 'GET') {
        const batchId = decodeURIComponent(batchDetailMatch[1]!);
        const detail = reviewService.getBatchDetail(batchId);
        if (!detail) {
          sendJson(res, 404, { ok: false, error: 'review_batch_not_found' });
          return true;
        }
        sendJson(res, 200, { ok: true, ...detail });
        return true;
      }

      if (path === '/v2/review/bootstrap' && method === 'POST') {
        const bodyRes = await readJsonBody(req, true);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          return true;
        }
        const obj =
          bodyRes.value && typeof bodyRes.value === 'object' && !Array.isArray(bodyRes.value)
            ? (bodyRes.value as Record<string, unknown>)
            : {};
        const botIds = Array.isArray(obj.botIds)
          ? obj.botIds.filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
          : undefined;
        const cutoffIso = typeof obj.cutoffIso === 'string' ? obj.cutoffIso : undefined;
        const overwriteExisting =
          typeof obj.overwriteExisting === 'boolean' ? obj.overwriteExisting : true;
        const result = await reviewService.bootstrap({ botIds, cutoffIso, overwriteExisting });
        this.ctx.sseHub.broadcast('review', {
          type: 'review.bootstrapped',
          cutoffIso: result.cutoffIso,
          bootstrapRowid: result.bootstrapRowid,
          botIds: result.botsInitialized.map((b) => b.botId),
        });
        sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (path === '/v2/review/reset' && method === 'POST') {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          return true;
        }
        if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
          sendJson(res, 400, { ok: false, error: 'expected_object_body' });
          return true;
        }
        const obj = bodyRes.value as Record<string, unknown>;
        const botId = typeof obj.botId === 'string' ? obj.botId.trim() : '';
        const sinceIso = typeof obj.sinceIso === 'string' ? obj.sinceIso.trim() : '';
        const conversationKey =
          typeof obj.conversationKey === 'string' && obj.conversationKey.trim()
            ? obj.conversationKey.trim()
            : undefined;
        if (!botId || !sinceIso) {
          sendJson(res, 400, { ok: false, error: 'botId_and_sinceIso_required' });
          return true;
        }
        const result = await reviewService.resetCursors({
          botId,
          conversationKey,
          sinceIso,
        });
        sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (path === '/v2/review/config' && method === 'GET') {
        const cfg = await reviewService.getConfigWithRevision();
        sendJson(res, 200, { ok: true, ...cfg });
        return true;
      }

      if (path === '/v2/review/config' && method === 'PUT') {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          return true;
        }
        if (!bodyRes.value || typeof bodyRes.value !== 'object' || Array.isArray(bodyRes.value)) {
          sendJson(res, 400, { ok: false, error: 'expected_object_body' });
          return true;
        }
        const obj = bodyRes.value as Record<string, unknown>;
        const rawConfig = obj.config !== undefined ? obj.config : obj;
        const expectedRevision =
          typeof obj.expectedRevision === 'number' ? obj.expectedRevision : undefined;
        const summary =
          typeof obj.summary === 'string' && obj.summary.trim().length > 0
            ? obj.summary.trim()
            : 'Updated review.config';
        const parsed = parseReviewConfig(rawConfig);
        const revision = await this.ctx.manageConfig.updateConfig({
          expectedRevision,
          patch: { [REVIEW_CONFIG_KEY]: parsed },
          summary,
        });
        this.ctx.sseHub.broadcast('review', {
          type: 'review.config_updated',
          revisionId: revision.revisionId,
          summary,
        });
        sendJson(res, 200, {
          ok: true,
          revisionId: revision.revisionId,
          config: parsed,
          isDefault: false,
        });
        return true;
      }
    } catch (err) {
      if (err instanceof ReviewGuardError) {
        sendJson(res, err.httpStatus, { ok: false, error: err.code, message: err.message });
        return true;
      }
      this.sendConfigError(res, err);
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
  }

  private async handleMcpPost(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    profile: McpToolProfile,
  ): Promise<void> {
    const mcpServer =
      profile === 'reviewer' ? this.ctx.mcpReviewerServer : this.ctx.mcpHistoryServer;
    if (!mcpServer) {
      sendJson(res, 503, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: `MCP server for profile "${profile}" is not available` },
      });
      return;
    }

    const bodyRes = await readJsonBody(req);
    if (!bodyRes.ok) {
      sendJson(res, bodyRes.status, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: bodyRes.error },
      });
      return;
    }

    const queryBot = url.searchParams.get('bot')?.trim();
    const headerBot = typeof req.headers['x-orca-bot'] === 'string' ? req.headers['x-orca-bot'].trim() : '';
    const rawBotId = queryBot || headerBot || 'unknown';
    let canonicalBotId = rawBotId;
    if (rawBotId !== 'unknown') {
      try {
        const snap = await this.ctx.manageConfig.getSnapshot();
        const botDir = this.extractBotDirectoryFromEntries(snap.entries);
        canonicalBotId = resolveCanonicalBotId(rawBotId, botDir);
      } catch {
        canonicalBotId = rawBotId;
      }
    }

    const raw = bodyRes.value;
    const method =
      raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { method?: unknown }).method === 'string'
        ? (raw as { method: string }).method
        : 'unknown';

    this.ctx.mcpRegistry.recordRequest(canonicalBotId, method);
    const requestCtx = { botId: canonicalBotId, role: profile };

    if (method === 'tools/call') {
      const params =
        raw && typeof raw === 'object' && (raw as { params?: unknown }).params
          ? ((raw as { params: Record<string, unknown> }).params)
          : {};
      const toolName = typeof params.name === 'string' ? params.name : 'unknown';
      const startMs = this.nowMsFn();
      const rpcResponse = await mcpServer.handleMessage(raw, requestCtx);
      const latencyMs = Math.max(0, this.nowMsFn() - startMs);
      const resultObj = rpcResponse?.result as { isError?: unknown } | undefined;
      const isError = Boolean(rpcResponse?.error || resultObj?.isError);

      await this.ctx.mcpRegistry.recordToolCall({
        botId: canonicalBotId,
        toolName,
        latencyMs,
        isError,
      });
      this.ctx.sseHub.broadcast('metrics', {
        pipeline: 'mcp',
        botId: canonicalBotId,
        toolName,
        profile,
        latencyMs,
        isError,
      });

      if (!rpcResponse) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, rpcResponse);
      return;
    }

    const rpcResponse = await mcpServer.handleMessage(raw, requestCtx);
    if (!rpcResponse) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(res, 200, rpcResponse);
  }

  private async finalizeCommittedConfigUpdate(): Promise<string | null> {
    this.ctx.topologyInspector.invalidateCache();
    if (!this.ctx.reconcileOutboxRoutingUseCase) return null;
    try {
      const reconciled = await this.ctx.reconcileOutboxRoutingUseCase.execute();
      if (reconciled.reroutedCount > 0 || reconciled.canceledCount > 0) {
        this.ctx.sseHub.broadcast('outbox', {
          action: 'routing_reconciled',
          reroutedCount: reconciled.reroutedCount,
          canceledCount: reconciled.canceledCount,
        });
      }
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'outbox_reconciliation_failed';
      this.ctx.sseHub.broadcast('outbox', {
        action: 'routing_reconcile_failed',
        error: message,
      });
      return message;
    }
  }

  private extractBotDirectoryFromEntries(
    entries: Record<string, unknown>,
  ): Record<string, BotDirectoryEntry> {
    const rawDir = entries[BOT_DIRECTORY_CONFIG_KEY];
    if (rawDir !== undefined && rawDir !== null) {
      try {
        return parseBotDirectoryConfig(rawDir).bots;
      } catch {
        // Ignore malformed directory
      }
    }
    return {};
  }

  private extractWebhookTargetsFromEntries(
    entries: Record<string, unknown>,
  ): Record<string, WebhookTargetBinding> {
    const rawTargets = entries[WEBHOOK_TARGETS_CONFIG_KEY];
    if (rawTargets !== undefined && rawTargets !== null) {
      try {
        return parseWebhookTargetsConfig(rawTargets).targets;
      } catch {
        // Ignore malformed webhook targets
      }
    }
    return {};
  }

  private async buildMaskedWebhooksList(): Promise<{
    webhooks: Array<{
      botId: string;
      botDisplayName: string;
      webhookRef: string;
      hookId?: string;
      automationId?: string;
      label?: string;
      optedIn: boolean;
      urlConfigured: boolean;
      maskedUrl: string | null;
      secretConfigured: boolean;
      maskedSecret: string | null;
      updatedAt: string | null;
      lastTestResult: WebhookTestRecord | null;
      referencedByBots?: string[];
    }>;
    optIn: {
      explicit: boolean;
      optInBotIds: string[];
      error?: string;
    };
    botDirectory: Record<string, BotDirectoryEntry>;
  }> {
    const metadata = this.ctx.secretVault.listMetadata();
    const byBot = new Map<
      string,
      {
        urlConfigured: boolean;
        maskedUrl: string | null;
        secretConfigured: boolean;
        maskedSecret: string | null;
        updatedAt: string | null;
      }
    >();

    for (const item of metadata) {
      const urlMatch = /^webhook\.(.+)\.url$/.exec(item.key);
      if (urlMatch) {
        const ref = urlMatch[1]!;
        const entry = byBot.get(ref) ?? {
          urlConfigured: false,
          maskedUrl: null,
          secretConfigured: false,
          maskedSecret: null,
          updatedAt: null,
        };
        entry.urlConfigured = item.configured;
        entry.maskedUrl = item.maskedValue;
        entry.updatedAt = item.updatedAt ?? entry.updatedAt;
        byBot.set(ref, entry);
        continue;
      }

      const secMatch = /^webhook\.(.+)\.secret$/.exec(item.key);
      if (secMatch) {
        const ref = secMatch[1]!;
        const entry = byBot.get(ref) ?? {
          urlConfigured: false,
          maskedUrl: null,
          secretConfigured: false,
          maskedSecret: null,
          updatedAt: null,
        };
        entry.secretConfigured = item.configured;
        entry.maskedSecret = item.maskedValue ?? (item.configured ? maskSecretValue('secret') : null);
        if (item.updatedAt && (!entry.updatedAt || item.updatedAt > entry.updatedAt)) {
          entry.updatedAt = item.updatedAt;
        }
        byBot.set(ref, entry);
      }
    }

    // Surface every webhookRef referenced in routing rules (including missing non-bot refs such as "google_chat")
    const referencedByBotsMap = new Map<string, Set<string>>();
    const snap = await this.ctx.manageConfig.getSnapshot();
    const botDirectory = this.extractBotDirectoryFromEntries(snap.entries);
    const webhookTargets = this.extractWebhookTargetsFromEntries(snap.entries);
    const canonBot = (id: string) => resolveCanonicalBotId(id, botDirectory);

    let ruleTargetBots = new Set<string>();
    let webhookRefToBot = new Map<string, string>();
    const rawTable = snap.entries['routing.table'];
    if (rawTable) {
      try {
        const table = parseRoutingTable(rawTable);
        const extracted = extractDeliverTargetsFromRoutingTable(table);
        ruleTargetBots = new Set([...extracted.ruleTargetBots].map(canonBot));
        for (const [ref, botId] of extracted.webhookRefToBot.entries()) {
          webhookRefToBot.set(ref, canonBot(botId));
        }

        const addRuleTarget = (rawTargetBotId: string, webhookRef: string) => {
          const targetBotId = canonBot(rawTargetBotId);
          let botSet = referencedByBotsMap.get(webhookRef);
          if (!botSet) {
            botSet = new Set<string>();
            referencedByBotsMap.set(webhookRef, botSet);
          }
          botSet.add(targetBotId);
          if (!webhookRefToBot.has(webhookRef)) {
            webhookRefToBot.set(webhookRef, targetBotId);
          }
          if (!byBot.has(webhookRef)) {
            byBot.set(webhookRef, {
              urlConfigured: false,
              maskedUrl: null,
              secretConfigured: false,
              maskedSecret: null,
              updatedAt: null,
            });
          }
        };
        for (const r of table.rules) {
          if (r.enabled && r.action.type === 'deliver') {
            addRuleTarget(r.action.targetBotId, r.action.webhookRef);
          }
        }
        if (table.defaultAction.type === 'deliver') {
          addRuleTarget(table.defaultAction.targetBotId, table.defaultAction.webhookRef);
        }
      } catch {
        // Ignore invalid routing table
      }
    }

    for (const [ref, binding] of Object.entries(webhookTargets)) {
      const resolvedBotId = canonBot(binding.botId);
      if (!webhookRefToBot.has(ref)) {
        webhookRefToBot.set(ref, resolvedBotId);
      }
    }

    const { vaultWebhookBots } = collectVaultWebhookBots(metadata, webhookRefToBot, webhookTargets);
    let storedOptIn: unknown = snap.entries[WEBHOOK_BOTS_CONFIG_KEY];
    let invalidOptInConfig = false;
    if (storedOptIn !== undefined && storedOptIn !== null) {
      try {
        storedOptIn = parseWebhookBotOptInConfig(storedOptIn);
      } catch {
        invalidOptInConfig = true;
        storedOptIn = { version: 1, optInBotIds: [] };
      }
    }
    const rawOptInState = resolveEffectiveWebhookBotOptIn({
      storedConfig: storedOptIn,
      vaultWebhookBots,
      ruleTargetBots,
    });
    const canonOptInIds: string[] = [];
    const seenOptIn = new Set<string>();
    for (const rawId of rawOptInState.optInBotIds) {
      const cid = canonBot(rawId);
      if (!seenOptIn.has(cid)) {
        seenOptIn.add(cid);
        canonOptInIds.push(cid);
      }
    }
    const optInState = {
      explicit: rawOptInState.explicit,
      optInBotIds: canonOptInIds,
      optInSet: seenOptIn,
    };

    for (const botId of optInState.optInBotIds) {
      const hasMappedRef = [...webhookRefToBot.entries()].some(
        ([ref, mappedBot]) => mappedBot === botId && byBot.has(ref),
      );
      if (!byBot.has(botId) && !hasMappedRef) {
        byBot.set(botId, {
          urlConfigured: false,
          maskedUrl: null,
          secretConfigured: false,
          maskedSecret: null,
          updatedAt: null,
        });
      }
    }

    const webhooks = [...byBot.entries()]
      .map(([ref, entry]) => {
        const binding = webhookTargets[ref];
        const resolvedBotId = binding?.botId
          ? canonBot(binding.botId)
          : webhookRefToBot.get(ref) ?? canonBot(ref);
        const refs = referencedByBotsMap.get(ref);
        return {
          botId: resolvedBotId,
          botDisplayName: resolveBotDisplayName(resolvedBotId, botDirectory),
          webhookRef: ref,
          ...(binding?.hookId ? { hookId: binding.hookId } : {}),
          ...(binding?.automationId ? { automationId: binding.automationId } : {}),
          ...(binding?.label ? { label: binding.label } : {}),
          optedIn: invalidOptInConfig ? false : optInState.optInSet.has(resolvedBotId),
          ...entry,
          lastTestResult: this.webhookTests.get(ref) ?? null,
          ...(refs && refs.size > 0 ? { referencedByBots: [...refs].sort() } : {}),
        };
      })
      .sort(
        (a, b) =>
          a.botDisplayName.localeCompare(b.botDisplayName) ||
          a.botId.localeCompare(b.botId) ||
          a.webhookRef.localeCompare(b.webhookRef),
      );

    return {
      webhooks,
      optIn: {
        explicit: optInState.explicit,
        optInBotIds: optInState.optInBotIds,
        ...(invalidOptInConfig ? { error: `Invalid "${WEBHOOK_BOTS_CONFIG_KEY}" configuration` } : {}),
      },
      botDirectory,
    };
  }

  private sendConfigError(res: ServerResponse, err: unknown): void {
    if (err instanceof OptimisticConcurrencyError) {
      sendJson(res, 409, {
        ok: false,
        error: err.message,
        expectedRevision: err.expectedRevision,
        actualRevision: err.actualRevision,
      });
      return;
    }
    if (err instanceof SecretLeakageError) {
      sendJson(res, 400, { ok: false, error: err.message });
      return;
    }
    sendJson(res, 400, {
      ok: false,
      error: err instanceof Error ? err.message : 'invalid_config',
    });
  }

  private buildEffectiveStoragePolicies(): Array<{
    source: string;
    displayName: string;
    policy: import('@orca-social-bridge/domain').StorageRetentionPolicy;
    isDefault: boolean;
    updatedAt: string | null;
  }> {
    const storedMap = new Map(
      (this.ctx.storagePolicyRepo?.listPolicies() ?? []).map((p) => [p.source, p]),
    );
    const manifests = this.ctx.manifestRegistry.listManifests();
    const out = manifests.map((m) => {
      const stored = storedMap.get(m.source);
      storedMap.delete(m.source);
      return {
        source: m.source,
        displayName: m.displayName,
        policy: stored ? stored.policy : m.defaultRetentionPolicy,
        isDefault: !stored,
        updatedAt: stored?.updatedAt ?? null,
      };
    });
    for (const [source, stored] of storedMap.entries()) {
      out.push({
        source,
        displayName: source,
        policy: stored.policy,
        isDefault: false,
        updatedAt: stored.updatedAt,
      });
    }
    return out;
  }

  private collectStorageStats(): {
    dbSizeBytes: number;
    walSizeBytes: number;
    envelopeCount: number;
    messageCount: number;
    ftsEnabled: boolean;
    deliveryEventCount: number;
  } {
    let dbSizeBytes = 0;
    let walSizeBytes = 0;
    const dbFile = this.ctx.dbFile;
    if (dbFile && dbFile !== ':memory:') {
      try {
        if (existsSync(dbFile)) dbSizeBytes = statSync(dbFile).size;
      } catch {
        // ignore
      }
      try {
        if (existsSync(`${dbFile}-wal`)) walSizeBytes = statSync(`${dbFile}-wal`).size;
      } catch {
        // ignore
      }
    }
    const db = this.ctx.db;
    if (!db) {
      return {
        dbSizeBytes,
        walSizeBytes,
        envelopeCount: 0,
        messageCount: 0,
        ftsEnabled: false,
        deliveryEventCount: 0,
      };
    }
    const safeCount = (sql: string): number => {
      try {
        const row = db.prepare(sql).get() as { cnt?: number } | undefined;
        return Number(row?.cnt ?? 0);
      } catch {
        return 0;
      }
    };
    const ftsExists = Boolean(
      db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
        .get(),
    );
    return {
      dbSizeBytes,
      walSizeBytes,
      envelopeCount: safeCount('SELECT COUNT(*) AS cnt FROM v2_envelopes'),
      messageCount: safeCount('SELECT COUNT(*) AS cnt FROM messages'),
      ftsEnabled: ftsExists,
      deliveryEventCount: safeCount('SELECT COUNT(*) AS cnt FROM v2_delivery_events'),
    };
  }
}
