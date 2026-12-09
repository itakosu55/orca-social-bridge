import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DebounceWindow,
  parseRoutingTable,
  type RoutingTable,
  type ThinTriggerPayload,
} from '@orca-social-bridge/domain';
import {
  OptimisticConcurrencyError,
  PollingScheduler,
  SecretLeakageError,
  toBucketHour,
  type DeliveryEventType,
  type EvaluateRoutingDryRunUseCase,
  type FlushDueOutboxUseCase,
  type InMemoryDomainEventBus,
  type ManageConfigUseCase,
  type OutboxBatchStatus,
  type ReplayOutboxBatchUseCase,
} from '@orca-social-bridge/application';
import {
  maskSecretValue,
  SqliteOutboxRepository,
  SqliteTelemetryRepository,
  webhookSigningSecretKey,
  webhookUrlSecretKey,
  type FileSecretVault,
} from '@orca-social-bridge/infra-sqlite';
import { decodeWebhookSecret, McpHistoryServer } from '@orca-social-bridge/orca-sink';
import type { ExtensionHeartbeatTracker } from '../adapters/extension-heartbeat.js';
import type { SourceManifestRegistry } from '../adapters/manifest-registry.js';
import type { McpClientRegistry } from './mcp-registry.js';
import { MultiBotOrcaWebhookSink } from './multi-bot-webhook-sink.js';
import type { OrcaTopologyInspector } from './orca-topology-inspector.js';
import type { LocalWebSecurityMiddleware } from './security-middleware.js';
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
  mcpRegistry: McpClientRegistry;
  topologyInspector: OrcaTopologyInspector;
  sseHub: SseBroadcastHub;
  manageConfig: ManageConfigUseCase;
  dryRunUseCase: EvaluateRoutingDryRunUseCase;
  flushOutboxUseCase: FlushDueOutboxUseCase;
  replayOutboxUseCase: ReplayOutboxBatchUseCase;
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

function isValidBotId(botId: string): boolean {
  return /^[a-zA-Z0-9._-]{1,64}$/.test(botId);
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
    if (method === 'OPTIONS' && (path.startsWith('/v2/') || path === '/mcp')) {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return true;
    }

    // 2. Public v2 auth endpoints (Host check already verified by caller; CSRF checked here)
    if (path === '/v2/auth/status' && method === 'GET') {
      const auth = this.ctx.security.authenticateRequest(req);
      sendJson(res, 200, {
        ok: true,
        authenticated: auth.authenticated,
        method: auth.method,
        ...(auth.authenticated && auth.method === 'session' ? { expiresAt: auth.expiresAt } : {}),
      });
      return true;
    }

    if (path === '/v2/auth/session' && method === 'POST') {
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

    if (!isV1Heartbeat && !isV2Route && !isMcpRoute) {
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
        const status = this.ctx.extensionHeartbeat.recordHeartbeat(bodyRes.value);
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

    // Daemon-hosted /mcp JSON-RPC 2.0 endpoint
    if (isMcpRoute) {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      await this.handleMcpPost(req, res, url);
      return true;
    }

    // SSE Stream
    if (path === '/v2/stream' && method === 'GET') {
      this.ctx.sseHub.attachClient(req, res);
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
      sendJson(res, 200, {
        ok: true,
        revisionId: snap.revisionId,
        routingTable,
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
        this.ctx.topologyInspector.invalidateCache();
        sendJson(res, 200, {
          ok: true,
          revisionId: revision.revisionId,
          routingTable: parsedTable,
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
      const webhooks = await this.buildMaskedWebhooksList();
      sendJson(res, 200, { ok: true, webhooks });
      return true;
    }

    const webhookTestMatch = /^\/v2\/webhooks\/([^/]+)\/test$/.exec(path);
    if (webhookTestMatch && method === 'POST') {
      const botId = decodeURIComponent(webhookTestMatch[1]!);
      if (!isValidBotId(botId)) {
        sendJson(res, 400, { ok: false, error: 'invalid_bot_id' });
        return true;
      }
      const creds = this.ctx.secretVault.resolveWebhookTarget(botId);
      if (!creds) {
        sendJson(res, 404, { ok: false, error: `Webhook not configured for bot "${botId}"` });
        return true;
      }

      const nowMs = this.nowMsFn();
      const testPayload: ThinTriggerPayload = {
        schemaVersion: 2,
        source: 'system',
        conversationKey: `system:webhook_test:${botId}`,
        targetBotId: botId,
        handlingStatus: 'informational',
        requiresReplyDraft: false,
        triggerCount: 0,
        digest: [
          'source: "system"',
          `target_bot: ${JSON.stringify(botId)}`,
          'event: "webhook_test"',
          `tested_at: ${JSON.stringify(new Date(nowMs).toISOString())}`,
        ].join('\n'),
      };

      const deliverRes = await this.liveTestSink.deliver({
        batchId: `test_${botId}_${nowMs}`,
        webhookRef: botId,
        url: creds.url,
        signingSecret: creds.signingSecret,
        payload: testPayload,
        idempotencyKey: `test_${botId}_${nowMs}`,
      });

      const record: WebhookTestRecord = {
        ok: deliverRes.ok,
        statusCode: deliverRes.statusCode,
        latencyMs: deliverRes.latencyMs,
        ...(deliverRes.error ? { error: deliverRes.error } : {}),
        testedAt: new Date(nowMs).toISOString(),
      };
      this.webhookTests.set(botId, record);

      sendJson(res, deliverRes.ok ? 200 : 502, {
        botId,
        ...record,
      });
      return true;
    }

    const webhookBotMatch = /^\/v2\/webhooks\/([^/]+)$/.exec(path);
    if (webhookBotMatch && method === 'PUT') {
      const botId = decodeURIComponent(webhookBotMatch[1]!);
      if (!isValidBotId(botId)) {
        sendJson(res, 400, { ok: false, error: 'invalid_bot_id' });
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
      const obj = bodyRes.value as Record<string, unknown>;
      const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : undefined;
      const rawSecret =
        typeof obj.signingSecret === 'string'
          ? obj.signingSecret.trim()
          : typeof obj.secret === 'string'
            ? obj.secret.trim()
            : undefined;

      if (rawUrl !== undefined) {
        if (rawUrl.length === 0) {
          this.ctx.secretVault.deleteSecret(webhookUrlSecretKey(botId));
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
          this.ctx.secretVault.setSecret(webhookUrlSecretKey(botId), rawUrl);
        }
      }

      if (rawSecret !== undefined) {
        if (rawSecret.length === 0) {
          this.ctx.secretVault.deleteSecret(webhookSigningSecretKey(botId));
        } else {
          try {
            decodeWebhookSecret(rawSecret);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_signing_secret' });
            return true;
          }
          this.ctx.secretVault.setSecret(webhookSigningSecretKey(botId), rawSecret);
        }
      }

      this.ctx.topologyInspector.invalidateCache();
      const updated = (await this.buildMaskedWebhooksList()).find((w) => w.botId === botId) ?? null;
      sendJson(res, 200, { ok: true, botId, webhook: updated });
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
      sendJson(res, 200, {
        ok: true,
        batches: allBatches.slice(0, limit),
        counts,
      });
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
          eventId: `evt_cancel_${batchId}_${nowMs}`,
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
        this.ctx.topologyInspector.invalidateCache();
        sendJson(res, 200, { ok: true, revision });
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
        this.ctx.topologyInspector.invalidateCache();
        sendJson(res, 200, { ok: true, revision });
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
        this.ctx.topologyInspector.invalidateCache();
        sendJson(res, 200, { ok: true, revision });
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
      sendJson(res, 200, {
        ok: true,
        hours,
        fromBucketHour,
        toBucketHour: toBucket ?? null,
        metrics,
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
      sendJson(res, 200, { ok: true, count: events.length, events });
      return true;
    }

    // MCP Clients Telemetry
    if (path === '/v2/mcp/clients' && method === 'GET') {
      const clients = this.ctx.mcpRegistry.listClients();
      sendJson(res, 200, { ok: true, clients });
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

    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
  }

  private async handleMcpPost(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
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
    const botId = queryBot || headerBot || 'unknown';

    const raw = bodyRes.value;
    const method =
      raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { method?: unknown }).method === 'string'
        ? (raw as { method: string }).method
        : 'unknown';

    this.ctx.mcpRegistry.recordRequest(botId, method);

    if (method === 'tools/call') {
      const params =
        raw && typeof raw === 'object' && (raw as { params?: unknown }).params
          ? ((raw as { params: Record<string, unknown> }).params)
          : {};
      const toolName = typeof params.name === 'string' ? params.name : 'unknown';
      const startMs = this.nowMsFn();
      const rpcResponse = await this.ctx.mcpHistoryServer.handleMessage(raw);
      const latencyMs = Math.max(0, this.nowMsFn() - startMs);
      const resultObj = rpcResponse?.result as { isError?: unknown } | undefined;
      const isError = Boolean(rpcResponse?.error || resultObj?.isError);

      await this.ctx.mcpRegistry.recordToolCall({
        botId,
        toolName,
        latencyMs,
        isError,
      });
      this.ctx.sseHub.broadcast('metrics', {
        pipeline: 'mcp',
        botId,
        toolName,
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

    const rpcResponse = await this.ctx.mcpHistoryServer.handleMessage(raw);
    if (!rpcResponse) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(res, 200, rpcResponse);
  }

  private async buildMaskedWebhooksList(): Promise<
    Array<{
      botId: string;
      webhookRef: string;
      urlConfigured: boolean;
      maskedUrl: string | null;
      secretConfigured: boolean;
      maskedSecret: string | null;
      updatedAt: string | null;
      lastTestResult: WebhookTestRecord | null;
    }>
  > {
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
      const urlMatch = /^webhook\.([^.]+)\.url$/.exec(item.key);
      if (urlMatch) {
        const botId = urlMatch[1]!;
        const entry = byBot.get(botId) ?? {
          urlConfigured: false,
          maskedUrl: null,
          secretConfigured: false,
          maskedSecret: null,
          updatedAt: null,
        };
        entry.urlConfigured = item.configured;
        entry.maskedUrl = item.maskedValue;
        entry.updatedAt = item.updatedAt ?? entry.updatedAt;
        byBot.set(botId, entry);
        continue;
      }

      const secMatch = /^webhook\.([^.]+)\.secret$/.exec(item.key);
      if (secMatch) {
        const botId = secMatch[1]!;
        const entry = byBot.get(botId) ?? {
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
        byBot.set(botId, entry);
      }
    }

    // Also surface target bots referenced in current routing rules
    const snap = await this.ctx.manageConfig.getSnapshot();
    const rawTable = snap.entries['routing.table'];
    if (rawTable) {
      try {
        const table = parseRoutingTable(rawTable);
        for (const r of table.rules) {
          if (r.action.type === 'deliver' && !byBot.has(r.action.targetBotId)) {
            byBot.set(r.action.targetBotId, {
              urlConfigured: false,
              maskedUrl: null,
              secretConfigured: false,
              maskedSecret: null,
              updatedAt: null,
            });
          }
        }
        if (table.defaultAction.type === 'deliver' && !byBot.has(table.defaultAction.targetBotId)) {
          byBot.set(table.defaultAction.targetBotId, {
            urlConfigured: false,
            maskedUrl: null,
            secretConfigured: false,
            maskedSecret: null,
            updatedAt: null,
          });
        }
      } catch {
        // Ignore invalid routing table
      }
    }

    return [...byBot.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([botId, entry]) => ({
        botId,
        webhookRef: botId,
        ...entry,
        lastTestResult: this.webhookTests.get(botId) ?? null,
      }));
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
}
