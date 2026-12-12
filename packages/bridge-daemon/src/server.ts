// ローカル常駐ブリッジ HTTP サーバー（127.0.0.1 のみバインド・Bearer 認証必須）
// エンドポイント:
//   GET  /v1/health         稼働・認証・SQLite・フィルタサマリ確認
//   POST /v1/events         拡張機能 / アダプタからのイベント・削除・反応・カバレッジ観測・セッション・ディレクトリ原子取込
//   GET  /v1/conversations  ローカル履歴の会話一覧取得
//   GET  /v1/messages       ローカル履歴のメッセージ一覧／前後文脈取得（カバレッジ・ジャンプURL付き）
//   GET  /v1/search         SQLite + FTS5 横断全文検索（1〜2文字 LIKE フォールバック対応）
//   GET  /v1/coverage       指定チャンネルのカバレッジ区間・オンラインセッション・欠損候補確認
//   GET  /v1/spaces         観測済みサーバー／スペース一覧とオプトイン状態確認
//   GET  /v1/roles          観測済みサーバーロール一覧取得
//   GET  /v1/config/filters 現在のフィルタ・タイミング設定（filters.local.json + .env 上書き情報）取得
//   PUT  /v1/config/filters フィルタ・タイミング設定を検証・原子的保存し即時ホットリロード
//   GET  /v1/pending        現在未反応待機中の会話メタ一覧（本文非含有）

import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildMessageSortKey,
  createDefaultFiltersFileSchema,
  createSafeLogger,
  evaluateMessageEvent,
  extractMentionIdsFromText,
  JsonFilePendingStore,
  maskSecretsInText,
  MemoryPendingStore,
  mergeFilterConfig,
  mergeTimingConfig,
  migrateLegacyHistoryJsonToSqlite,
  parseCoverageObservation,
  parseDirectoryUpdate,
  parseFiltersObject,
  parseGmailFilterConfig,
  parseMemberRoleUpdateEvent,
  parseNormalizedActivityEvent,
  parseNormalizedMessageDeleteEvent,
  parseNormalizedMessageEvent,
  parseOnlineSessionEvent,
  parseSelfRoleUpdateEvent,
  PendingTracker,
  resolveDelayMs,
  resolveIsSelf,
  resolveWebhookHandlingMeta,
  sanitizeFiltersFileSchema,
  SqliteHistoryStore,
  VolatileMemberRoleCache,
  type AttachmentDownloadStatus,
  type AttachmentSettingsConfig,
  type ChannelCoverageStatus,
  type CleOrcaWebhookPayload,
  type Clock,
  type ConversationScope,
  type CoverageObservation,
  type CrawlPolicy,
  type DirectoryUpdatePayload,
  type FilterConfig,
  type FiltersFileSchema,
  type ForwardReason,
  type GmailFilterConfig,
  type GmailOrcaWebhookPayload,
  type GoogleChatOrcaWebhookPayload,
  type MemberRoleUpdateEvent,
  type NormalizedActivityEvent,
  type NormalizedMessageDeleteEvent,
  type NormalizedMessageEvent,
  type OnlineSessionEvent,
  type OrcaWebhookPayload,
  type ParsedFiltersFile,
  type PendingGroup,
  type PendingHandlingState,
  type PendingMessageMeta,
  type SafeLogger,
  type SearchSortOrder,
  type SelfRoleUpdateEvent,
  type TimingConfig,
} from '@orca-social-bridge/core';
import {
  buildOrcaWebhookPayload,
  createSqliteDataProvider,
  createWebhookDeliverer,
  extractSecretValuesForRedaction,
  McpHistoryServer,
  type McpDataProvider,
  type WebhookDeliverer,
} from '@orca-social-bridge/orca-sink';
import {
  DailyReviewService,
  EvaluateRoutingDryRunUseCase,
  FlushDueOutboxUseCase,
  InMemoryDomainEventBus,
  IngestEnvelopeUseCase,
  ManageConfigUseCase,
  OptimisticConcurrencyError,
  PollingScheduler,
  ReconcileOutboxRoutingUseCase,
  ReplayOutboxBatchUseCase,
  RunScheduledPollUseCase,
  UuidIdGenerator,
  type PollableSourceAdapterPort,
  type WebhookSinkPort,
} from '@orca-social-bridge/application';
import {
  BOT_DIRECTORY_CONFIG_KEY,
  DebounceWindow,
  parseBotDirectoryConfig,
  parseRoutingTable,
  parseWebhookBotOptInConfig,
  parseWebhookTargetsConfig,
  resolveCanonicalBotId,
  WEBHOOK_BOTS_CONFIG_KEY,
  WEBHOOK_TARGETS_CONFIG_KEY,
  type CanonicalEnvelope,
} from '@orca-social-bridge/domain';
import {
  BOT_ID_CANONICAL_MIGRATION_NAME,
  ensureWebhookBotOptInMigrated,
  FileSecretVault,
  hasLegacyBotReferences,
  LEGACY_MIGRATION_NAME,
  LegacyConfigMigrator,
  migrateToCanonicalBotIds,
  migrateV2ControlPlaneSchema,
  SqliteConfigRepository,
  SqliteOutboxRepository,
  SqlitePollerCursorRepository,
  SqliteReviewRepository,
  SqliteStoragePolicyRepository,
  SqliteTelemetryRepository,
  UnifiedSqliteCommunicationRepository,
} from '@orca-social-bridge/infra-sqlite';
import {
  CleV2Adapter,
  computeMaxEnvelopeTimestampIso,
  type CleEnvelopesIngestSummary,
} from './adapters/cle-adapter.js';
import { DiscordV2Adapter } from './adapters/discord-adapter.js';
import { ExtensionHeartbeatTracker } from './adapters/extension-heartbeat.js';
import { GmailV2Adapter } from './adapters/gmail-adapter.js';
import { GoogleChatV2Adapter } from './adapters/google-chat-adapter.js';
import { SourceManifestRegistry } from './adapters/manifest-registry.js';
import { McpClientRegistry } from './v2/mcp-registry.js';
import {
  AuthLifecycleManager,
  type CleReauthLauncher,
  type GoogleOAuthReauthLauncher,
} from './v2/auth-lifecycle.js';
import { MultiBotOrcaWebhookSink } from './v2/multi-bot-webhook-sink.js';
import {
  OrcaTopologyInspector,
  type OrcaTopologyInspectorOptions,
} from './v2/orca-topology-inspector.js';
import { SseBroadcastHub } from './v2/sse-hub.js';
import { StaticSpaHandler } from './v2/static-spa-handler.js';
import { V2HttpRouter } from './v2/v2-http-router.js';
import { AttachmentManager } from './attachment-manager.js';
import type { CleSessionProvider } from './cle-browser.js';
import { CleSyncService } from './cle-sync.js';
import type { BridgeDaemonConfig } from './config.js';
import { GmailOAuthClient } from './gmail-oauth.js';
import { GmailPoller } from './gmail-poller.js';
import { GoogleChatMentionFetcher } from './google-chat-mention-fetcher.js';
import { GoogleChatOAuthClient } from './google-chat-oauth.js';
import type { GoogleChatPendingQueueOptions } from './google-chat-pending-queue.js';
import { GoogleChatPoller } from './google-chat-poller.js';
import { GoogleChatReplyChecker } from './google-chat-reply-checker.js';
import {
  createGoogleChatWebhookServer,
  type GoogleChatWebhookServerHandle,
} from './google-chat-webhook-server.js';
import { ConfigError } from './config.js';
import type { CloudflareAccessJwks } from './cloudflare-access-jwt.js';
import {
  createRemoteMcpServer,
  type RemoteMcpServerHandle,
} from './remote-mcp-server.js';
import { LocalWebSecurityMiddleware, timingSafeCompareStrings } from './v2/security-middleware.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB（REST 50件 + ディレクトリ同期バッチ対応）
const BRIDGE_VERSION = '0.3.0';

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * タイミング攻撃に耐性のあるトークン比較を行う。
 */
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): 'ok' | 'missing' | 'invalid' {
  if (!authHeader || authHeader.trim().length === 0) {
    return 'missing';
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return 'invalid';
  }
  const provided = match[1].trim();
  const a = sha256Digest(provided);
  const b = sha256Digest(expectedToken);
  return timingSafeEqual(a, b) ? 'ok' : 'invalid';
}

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
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'リクエストボディが上限（2 MiB）を超えています' };
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return { ok: false, status: 400, error: 'リクエストボディが空です' };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'JSON パースに失敗しました' };
  }
}

async function readOptionalJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'リクエストボディが上限（2 MiB）を超えています' };
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return { ok: true, value: {} };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'JSON パースに失敗しました' };
  }
}

function parseOptionalBoolParam(value: string | null): boolean | undefined {
  if (value === null || value.trim() === '') return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  return undefined;
}

function messageSortKey(ev: NormalizedMessageEvent): string {
  return buildMessageSortKey(ev.message.id, ev.message.timestamp, ev.message.capturedAt).sortKey;
}

export interface BridgeServerDeps {
  config: BridgeDaemonConfig;
  logger?: SafeLogger;
  clock?: Clock;
  deliver?: WebhookDeliverer;
  attachmentFetch?: typeof fetch;
  onWebhookPayload?: (payload: OrcaWebhookPayload) => void;
  googleChatDeliver?: WebhookDeliverer<GoogleChatOrcaWebhookPayload>;
  googleChatFetch?: typeof fetch;
  googleChatPrecheckFetch?: typeof fetch;
  googleChatPingFetch?: typeof fetch;
  googleChatPollerFetch?: typeof fetch;
  googleChatBeforeDispatch?: GoogleChatPendingQueueOptions['beforeDispatch'];
  googleChatMentionFetcher?: GoogleChatMentionFetcher;
  onGoogleChatWebhookPayload?: (payload: GoogleChatOrcaWebhookPayload) => void;
  gmailDeliver?: WebhookDeliverer<GmailOrcaWebhookPayload>;
  gmailFetch?: typeof fetch;
  gmailWebhookFetch?: typeof fetch;
  gmailFilterConfig?: GmailFilterConfig;
  onGmailWebhookPayload?: (payload: GmailOrcaWebhookPayload) => void;
  cleSessionProvider?: CleSessionProvider;
  cleDeliver?: WebhookDeliverer<CleOrcaWebhookPayload>;
  cleWebhookFetch?: typeof fetch;
  cleSleep?: (ms: number) => Promise<void>;
  onCleWebhookPayload?: (payload: CleOrcaWebhookPayload) => void;
  secretsFile?: string;
  authStateFile?: string | null;
  allowedExtensionIds?: string[];
  allowedHosts?: string[];
  allowedOrigins?: string[];
  v2WebhookSink?: WebhookSinkPort;
  v2WebhookFetch?: typeof fetch;
  v2DryRun?: boolean;
  topologyInspectorOptions?: Partial<OrcaTopologyInspectorOptions>;
  googleChatV2Fetch?: typeof fetch;
  gmailV2Fetch?: typeof fetch;
  googleChatV2Adapter?: PollableSourceAdapterPort;
  gmailV2Adapter?: PollableSourceAdapterPort;
  cleV2Adapter?: PollableSourceAdapterPort;
  outboxFlushIntervalMs?: number;
  sseHeartbeatIntervalMs?: number;
  webConsoleDistDir?: string;
  launchCleReauth?: CleReauthLauncher;
  launchGoogleOAuthReauth?: GoogleOAuthReauthLauncher;
  remoteMcpJwksFetch?: typeof fetch;
  remoteMcpJwksProvider?: () => Promise<CloudflareAccessJwks>;
}

export interface IngestSummary {
  accepted: number;
  forwarded: number;
  canceled: number;
  canceledByActivity: number;
  canceledByPeer: number;
  handledByOwner: number;
  handledByActivity: number;
  handledByPeer: number;
  activitiesAccepted: number;
  storedOnly: number;
  duplicates: number;
  deletionsApplied: number;
  coverageUpdated: number;
  sessionsUpdated: number;
  directoryUpdated: number;
  selfRolesUpdated: number;
  memberRolesUpdated: number;
  rejected: number;
  errors: string[];
}

export interface BridgeV2ControlPlane {
  readonly db: DatabaseSync;
  readonly eventBus: InMemoryDomainEventBus;
  readonly secretVault: FileSecretVault;
  readonly commRepo: UnifiedSqliteCommunicationRepository;
  readonly outboxRepo: SqliteOutboxRepository;
  readonly configRepo: SqliteConfigRepository;
  readonly cursorRepo: SqlitePollerCursorRepository;
  readonly telemetryRepo: SqliteTelemetryRepository;
  readonly storagePolicyRepo: SqliteStoragePolicyRepository;
  readonly reviewRepo: SqliteReviewRepository;
  readonly manifestRegistry: SourceManifestRegistry;
  readonly pollingScheduler: PollingScheduler;
  readonly extensionHeartbeat: ExtensionHeartbeatTracker;
  readonly mcpRegistry: McpClientRegistry;
  readonly topologyInspector: OrcaTopologyInspector;
  readonly security: LocalWebSecurityMiddleware;
  readonly authLifecycle: AuthLifecycleManager;
  readonly sseHub: SseBroadcastHub;
  readonly ingestUseCase: IngestEnvelopeUseCase;
  readonly flushOutboxUseCase: FlushDueOutboxUseCase;
  readonly replayOutboxUseCase: ReplayOutboxBatchUseCase;
  readonly reconcileOutboxRoutingUseCase: ReconcileOutboxRoutingUseCase;
  readonly manageConfigUseCase: ManageConfigUseCase;
  readonly dryRunUseCase: EvaluateRoutingDryRunUseCase;
  readonly dailyReviewService: DailyReviewService;
  issueAuthTicket(ttlMs?: number): { ticket: string; expiresAt: string };
}

export interface BridgeServerHandle {
  readonly server: Server;
  readonly store: SqliteHistoryStore;
  readonly tracker: PendingTracker;
  readonly attachmentManager: AttachmentManager;
  readonly googleChatWebhook: GoogleChatWebhookServerHandle | null;
  readonly remoteMcp: RemoteMcpServerHandle | null;
  readonly googleChatPoller: GoogleChatPoller | null;
  readonly gmailPoller: GmailPoller | null;
  readonly cleSync: CleSyncService | null;
  readonly logger: SafeLogger;
  readonly v2: BridgeV2ControlPlane;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  ingestRawEvents(rawItems: readonly unknown[]): IngestSummary;
  ingestRawBody(rawBody: unknown): IngestSummary;
  getStats(): Record<string, unknown>;
}

/**
 * ローカル常駐ブリッジ HTTP サーバーを構築する。
 */
export function createBridgeServer(deps: BridgeServerDeps): BridgeServerHandle {
  const { config } = deps;
  const gcConfig = config.googleChatWebhook;
  const gcPollerConfig = config.googleChatPoller;
  const gmailPollerConfig = config.gmailPoller;
  const cleConfig = config.cle;
  const remoteMcpConfig = config.remoteMcp;
  const secretRedactions = [
    ...extractSecretValuesForRedaction(config.orcaWebhookSecret),
    ...(gcConfig?.pathSecret ? [gcConfig.pathSecret] : []),
    ...(gcConfig?.bodyToken ? [gcConfig.bodyToken] : []),
    ...(gcConfig?.orcaWebhookUrl ? [gcConfig.orcaWebhookUrl] : []),
    ...extractSecretValuesForRedaction(gcConfig?.orcaWebhookSecret),
    ...(gcPollerConfig?.orcaWebhookUrl ? [gcPollerConfig.orcaWebhookUrl] : []),
    ...extractSecretValuesForRedaction(gcPollerConfig?.orcaWebhookSecret),
    ...(gmailPollerConfig?.orcaWebhookUrl ? [gmailPollerConfig.orcaWebhookUrl] : []),
    ...extractSecretValuesForRedaction(gmailPollerConfig?.orcaWebhookSecret),
    ...(cleConfig?.orcaWebhookUrl ? [cleConfig.orcaWebhookUrl] : []),
    ...extractSecretValuesForRedaction(cleConfig?.orcaWebhookSecret),
    ...(remoteMcpConfig?.gatewayToken ? [remoteMcpConfig.gatewayToken] : []),
  ];
  const logger =
    deps.logger ??
    createSafeLogger(
      [config.bridgeToken, config.orcaWebhookUrl, ...secretRedactions].filter((s) => s.length > 0),
    );
  logger.registerSecret(config.bridgeToken);
  if (config.orcaWebhookUrl) {
    logger.registerSecret(config.orcaWebhookUrl);
  }
  for (const secretVal of secretRedactions) {
    logger.registerSecret(secretVal);
  }

  const startedAtMs = Date.now();

  const filtersTargetPath =
    config.filtersTargetPath ?? config.filtersFilePath ?? resolve(process.cwd(), './filters.local.json');
  let filtersFileExists = Boolean(config.filtersFilePath);
  let currentRawFilters: FiltersFileSchema = config.rawFilters
    ? structuredClone(config.rawFilters)
    : createDefaultFiltersFileSchema();
  const envFilterOverrides: Partial<FilterConfig> = config.envFilterOverrides
    ? structuredClone(config.envFilterOverrides)
    : {};
  const envTimingOverrides: Partial<TimingConfig> = config.envTimingOverrides
    ? structuredClone(config.envTimingOverrides)
    : {};
  const envAttachmentOverrides: AttachmentSettingsConfig = config.envAttachmentOverrides
    ? structuredClone(config.envAttachmentOverrides)
    : {};
  const overriddenByEnv: string[] = [...(config.overriddenByEnv ?? [])];

  function buildFiltersConfigPayload() {
    return {
      ok: true,
      exists: filtersFileExists,
      filtersFilePath: filtersTargetPath,
      raw: structuredClone(currentRawFilters),
      effective: {
        filter: structuredClone(config.filter),
        timing: {
          unrepliedDelayMs: config.unrepliedDelayMs,
          maxWaitMs: config.unrepliedMaxWaitMs,
          pendingMaxAgeMs: config.pendingMaxAgeMs,
          startupGraceMs: config.startupGraceMs,
          reactionCancelScope: config.reactionCancelScope,
          deliverHandled: config.deliverHandled,
          overrides: structuredClone(config.timingOverrides),
        },
      },
      overriddenByEnv: [...overriddenByEnv],
    };
  }

  const store = new SqliteHistoryStore({
    dbPath: config.dbFile ?? ':memory:',
    retentionDays: config.dbRetentionDays,
    logger,
  });

  // Phase 1 history.json が存在すれば初回起動時に冪等な自動移行を実施
  if (config.historyFile) {
    migrateLegacyHistoryJsonToSqlite(store, config.historyFile, logger);
  }
  // 前回異常終了時に開きっぱなしだったオンラインセッションを閉じる
  store.closeStaleOpenSessions('daemon_restarted');

  const pendingStore = config.pendingFile
    ? new JsonFilePendingStore(config.pendingFile, logger)
    : new MemoryPendingStore();

  // 第三者の所属ロール用 RAM 限定 LRU + TTL 揮発キャッシュ（SQLite・pending.json・ログへは絶対保存しない）
  const memberRoleCache = new VolatileMemberRoleCache({
    now: deps.clock ? () => deps.clock!.now() : undefined,
  });

  const attachmentManager = new AttachmentManager({
    store,
    filter: config.filter,
    enabled: config.attachmentAutoDownload,
    attachmentsDir: config.attachmentsDir,
    maxBytes: config.attachmentMaxBytes,
    retentionDays: config.attachmentRetentionDays,
    maxTotalBytes: config.attachmentMaxTotalBytes,
    fetch: deps.attachmentFetch,
    now: deps.clock ? () => deps.clock!.now() : undefined,
    logger,
  });

  const deliver =
    deps.deliver ??
    createWebhookDeliverer({
      url: config.orcaWebhookUrl,
      secret: config.orcaWebhookSecret,
      dryRun: config.dryRun,
      maxAttempts: config.webhookMaxAttempts,
      logger,
    });

  const precheckFetch = deps.googleChatPrecheckFetch ?? deps.googleChatFetch;
  const pingFetch = deps.googleChatPingFetch ?? precheckFetch;
  const pollerFetch = deps.googleChatPollerFetch ?? pingFetch;
  const oauthTokenAvailable = gcConfig ? existsSync(gcConfig.oauthTokenFile) : false;
  const sharedOAuthClient =
    gcConfig?.enabled && (gcConfig.precheckEnabled || oauthTokenAvailable)
      ? new GoogleChatOAuthClient({
          tokenFilePath: gcConfig.oauthTokenFile,
          fetch: precheckFetch,
          clock: deps.clock,
          logger,
        })
      : null;

  const pollerOAuthClient = gcPollerConfig?.enabled
    ? sharedOAuthClient &&
      gcConfig?.oauthTokenFile === gcPollerConfig.oauthTokenFile &&
      pollerFetch === precheckFetch
      ? sharedOAuthClient
      : new GoogleChatOAuthClient({
          tokenFilePath: gcPollerConfig.oauthTokenFile,
          fetch: pollerFetch,
          clock: deps.clock,
          logger,
        })
    : null;

  const googleChatPoller =
    gcPollerConfig?.enabled && pollerOAuthClient
      ? new GoogleChatPoller({
          oauthClient: pollerOAuthClient,
          deliver: deps.googleChatDeliver,
          orcaWebhookUrl: gcPollerConfig.orcaWebhookUrl ?? config.orcaWebhookUrl,
          orcaWebhookSecret: gcPollerConfig.orcaWebhookSecret ?? config.orcaWebhookSecret,
          dryRun: config.dryRun,
          webhookMaxAttempts: config.webhookMaxAttempts,
          pollIntervalMs: gcPollerConfig.intervalMs,
          pollWindowMs: gcPollerConfig.windowMs,
          pollMaxSpaces: gcPollerConfig.maxSpaces,
          debounceMs: gcPollerConfig.debounceMs,
          maxWaitMs: gcPollerConfig.maxWaitMs,
          deliverHandled: gcPollerConfig.deliverHandled,
          includeMentionAll: gcPollerConfig.includeMentionAll,
          ownerUserId: gcPollerConfig.ownerUserId,
          ownerEmail: gcPollerConfig.ownerEmail,
          stateFilePath: gcPollerConfig.stateFile,
          fetch: pollerFetch,
          webhookFetch: deps.googleChatFetch ?? globalThis.fetch,
          clock: deps.clock,
          logger,
          onWebhookPayload: deps.onGoogleChatWebhookPayload,
        })
      : null;

  const googleChatPrecheckEnabled = Boolean(gcConfig?.precheckEnabled || deps.googleChatBeforeDispatch);
  let googleChatBeforeDispatch = deps.googleChatBeforeDispatch;
  if (!googleChatBeforeDispatch && gcConfig?.enabled && gcConfig.precheckEnabled && sharedOAuthClient) {
    const replyChecker = new GoogleChatReplyChecker({
      oauthClient: sharedOAuthClient,
      ownerUserId: gcConfig.ownerUserId,
      ownerEmail: gcConfig.ownerEmail,
      fetch: precheckFetch,
      clock: deps.clock,
      logger,
    });
    googleChatBeforeDispatch = (payload) => replyChecker.check(payload);
  }

  const googleChatMentionFetcher =
    deps.googleChatMentionFetcher ??
    (gcConfig?.enabled && sharedOAuthClient && oauthTokenAvailable
      ? new GoogleChatMentionFetcher({
          oauthClient: sharedOAuthClient,
          ownerUserId: gcConfig.ownerUserId,
          ownerEmail: gcConfig.ownerEmail,
          lookbackMs: gcConfig.pingLookbackMs,
          maxSpaces: gcConfig.pingMaxSpaces,
          includeMentionAll: gcConfig.includeMentionAll,
          fetch: pingFetch,
          clock: deps.clock,
          logger,
        })
      : undefined);

  const googleChatWebhook = gcConfig?.enabled
    ? createGoogleChatWebhookServer({
        host: gcConfig.host,
        port: gcConfig.port,
        pathSecret: gcConfig.pathSecret,
        bodyToken: gcConfig.bodyToken,
        debounceMs: gcConfig.debounceMs,
        maxWaitMs: gcConfig.maxWaitMs,
        orcaWebhookUrl: gcConfig.orcaWebhookUrl ?? config.orcaWebhookUrl,
        orcaWebhookSecret: gcConfig.orcaWebhookSecret ?? config.orcaWebhookSecret,
        dryRun: config.dryRun,
        webhookMaxAttempts: config.webhookMaxAttempts,
        clock: deps.clock,
        logger,
        deliver: deps.googleChatDeliver,
        fetch: deps.googleChatFetch,
        precheckEnabled: googleChatPrecheckEnabled,
        beforeDispatch: googleChatBeforeDispatch,
        mentionFetcher: googleChatMentionFetcher,
        onWebhookPayload: deps.onGoogleChatWebhookPayload,
      })
    : null;

  let isV2SourceActive: (source: string) => boolean = () => false;

  const cleV1Deliverer =
    deps.cleDeliver ??
    createWebhookDeliverer<CleOrcaWebhookPayload>({
      url: cleConfig?.orcaWebhookUrl ?? config.orcaWebhookUrl,
      secret: cleConfig?.orcaWebhookSecret ?? config.orcaWebhookSecret,
      dryRun: config.dryRun || !(cleConfig?.orcaWebhookUrl ?? config.orcaWebhookUrl),
      maxAttempts: config.webhookMaxAttempts,
      fetch: deps.cleWebhookFetch,
      now: deps.clock ? () => deps.clock!.now() : undefined,
      logger,
    });

  const cleSync = cleConfig?.enabled
    ? new CleSyncService({
        store,
        attachmentsDir: config.attachmentsDir,
        profileDir: cleConfig.profileDir,
        credentialsFile: cleConfig.credentialsFile,
        configFile: cleConfig.configFile,
        pollerStateFile: cleConfig.pollerStateFile,
        dailySyncTimeJst: cleConfig.dailySyncTimeJst,
        orcaWebhookUrl: cleConfig.orcaWebhookUrl ?? config.orcaWebhookUrl,
        orcaWebhookSecret: cleConfig.orcaWebhookSecret ?? config.orcaWebhookSecret,
        dryRun: config.dryRun || !(cleConfig?.orcaWebhookUrl ?? config.orcaWebhookUrl),
        webhookMaxAttempts: config.webhookMaxAttempts,
        debounceMs: cleConfig.debounceMs,
        maxWaitMs: cleConfig.maxWaitMs,
        globalCooldownMs: cleConfig.globalCooldownMs,
        courseCooldownMs: cleConfig.courseCooldownMs,
        attachmentRetentionDays: cleConfig.attachmentRetentionDays,
        requestIntervalMs: cleConfig.requestIntervalMs,
        browserPath: cleConfig.browserPath,
        baseUrl: cleConfig.baseUrl,
        sessionProvider: deps.cleSessionProvider,
        deliver: async (payload) => {
          if (!deps.cleDeliver && !deps.onCleWebhookPayload && isV2SourceActive('cle')) {
            return 'sent';
          }
          deps.onCleWebhookPayload?.(payload);
          return cleV1Deliverer(payload);
        },
        webhookFetch: deps.cleWebhookFetch,
        clock: deps.clock,
        sleep: deps.cleSleep,
        logger,
      })
    : null;

  const gmailOAuthClient = gmailPollerConfig?.enabled
    ? new GmailOAuthClient({
        tokenFilePath: gmailPollerConfig.oauthTokenFile,
        fetch: deps.gmailFetch,
        clock: deps.clock,
        logger,
      })
    : null;

  const gmailPoller =
    gmailPollerConfig?.enabled && gmailOAuthClient
      ? new GmailPoller({
          oauthClient: gmailOAuthClient,
          deliver: deps.gmailDeliver,
          orcaWebhookUrl: gmailPollerConfig.orcaWebhookUrl ?? '',
          orcaWebhookSecret: gmailPollerConfig.orcaWebhookSecret ?? '',
          dryRun: config.dryRun || !gmailPollerConfig.orcaWebhookUrl,
          webhookMaxAttempts: config.webhookMaxAttempts,
          pollIntervalMs: gmailPollerConfig.intervalMs,
          delayMinutes: gmailPollerConfig.delayMinutes,
          maxWaitMs: gmailPollerConfig.maxWaitMs,
          deliverHandled: gmailPollerConfig.deliverHandled,
          maxBodyChars: gmailPollerConfig.bodyMaxChars,
          ownerEmail: gmailPollerConfig.ownerEmail,
          oauthTokenFilePath: gmailPollerConfig.oauthTokenFile,
          stateFilePath: gmailPollerConfig.stateFile,
          filterConfigFilePath: gmailPollerConfig.filterConfigFile,
          filterConfig: deps.gmailFilterConfig,
          fetch: deps.gmailFetch,
          webhookFetch: deps.gmailWebhookFetch,
          clock: deps.clock,
          logger,
          onWebhookPayload: deps.onGmailWebhookPayload,
          ...(cleSync
            ? {
                onCleNotification: (info) => {
                  void cleSync.triggerFromGmail(info).catch((err) => {
                    logger.warn('Gmail トリガーによる CLE 同期でエラーが発生しました', err);
                  });
                },
              }
            : {}),
        })
      : null;

  // --- v2 Control Plane, Event Bus, Unified FTS5 Repo, Adapters, Scheduler & Security ---
  const v2NowMs = deps.clock ? () => deps.clock!.now() : () => Date.now();
  const v2Clock = { nowMs: v2NowMs };
  const v2Db = store.getDatabase();
  migrateV2ControlPlaneSchema(v2Db);

  let ephemeralSecretsDir: string | null = null;
  const resolvedSecretsFile =
    deps.secretsFile ??
    config.secretsFile ??
    (() => {
      ephemeralSecretsDir = mkdtempSync(join(tmpdir(), 'osb-v2-secrets-'));
      return join(ephemeralSecretsDir, 'secrets.json');
    })();
  const v2SecretVault = new FileSecretVault(resolvedSecretsFile);
  const v2EventBus = new InMemoryDomainEventBus({
    onError: (err, ev) => {
      logger.warn(`v2 DomainEvent handler error (${ev.type})`, err);
    },
  });
  const v2IdGen = new UuidIdGenerator('v2');
  const v2StoragePolicyRepo = new SqliteStoragePolicyRepository(v2Db);
  const v2OutboxRepo = new SqliteOutboxRepository(v2Db);
  const v2ConfigRepo = new SqliteConfigRepository(v2Db);
  const v2CursorRepo = new SqlitePollerCursorRepository(v2Db);
  const v2TelemetryRepo = new SqliteTelemetryRepository(v2Db);
  const v2ReviewRepo = new SqliteReviewRepository(v2Db);
  const v2CommRepo = new UnifiedSqliteCommunicationRepository({
    db: v2Db,
    historyStore: store,
    policyRepo: v2StoragePolicyRepo,
  });
  const v2DailyReviewService = new DailyReviewService({
    configRepo: v2ConfigRepo,
    telemetryRepo: v2TelemetryRepo,
    reviewRepo: v2ReviewRepo,
    idGenerator: v2IdGen,
    eventBus: v2EventBus,
    clock: { nowMs: v2NowMs },
  });

  const v2SseHub = new SseBroadcastHub(deps.sseHeartbeatIntervalMs ?? 15_000);
  const v2ExtensionHeartbeat = new ExtensionHeartbeatTracker({
    stalenessThresholdMs: config.extensionHeartbeatStalenessMs,
    nowMs: v2NowMs,
  });

  isV2SourceActive = (source: string): boolean => {
    if (source === 'discord' && (deps.deliver || deps.onWebhookPayload)) return false;
    if (source === 'google_chat' && (deps.googleChatDeliver || deps.onGoogleChatWebhookPayload)) return false;
    if (source === 'gmail' && (deps.gmailDeliver || deps.onGmailWebhookPayload)) return false;
    if (source === 'cle' && (deps.cleDeliver || deps.onCleWebhookPayload)) return false;
    const rawTable = v2ConfigRepo.getEntry<unknown>('routing.table');
    if (!rawTable) return false;
    try {
      const table = parseRoutingTable(rawTable);
      return table.rules.some((r) => r.enabled) || table.defaultAction.type === 'deliver';
    } catch {
      return false;
    }
  };

  const v2DiscordAdapter = new DiscordV2Adapter({
    heartbeatTracker: v2ExtensionHeartbeat,
    getFilterConfig: () => config.filter,
    getSelfRolesByGuild: () => store.getAllSelfGuildRoles('discord'),
  });

  const v2GoogleChatOAuth =
    pollerOAuthClient ??
    sharedOAuthClient ??
    (gcPollerConfig && existsSync(gcPollerConfig.oauthTokenFile)
      ? new GoogleChatOAuthClient({
          tokenFilePath: gcPollerConfig.oauthTokenFile,
          fetch: deps.googleChatV2Fetch ?? pollerFetch,
          clock: deps.clock,
          logger,
        })
      : null);

  const v2GoogleChatAdapter: PollableSourceAdapterPort =
    deps.googleChatV2Adapter ??
    new GoogleChatV2Adapter({
      oauthClient: v2GoogleChatOAuth,
      ownerUserId: gcPollerConfig?.ownerUserId ?? gcConfig?.ownerUserId,
      ownerEmail: gcPollerConfig?.ownerEmail ?? gcConfig?.ownerEmail,
      includeMentionAll: gcPollerConfig?.includeMentionAll ?? gcConfig?.includeMentionAll,
      pollWindowMs: gcPollerConfig?.windowMs,
      maxSpaces: Math.max(100, gcPollerConfig?.maxSpaces ?? 100),
      fetch: deps.googleChatV2Fetch ?? pollerFetch,
      nowMs: v2NowMs,
    });

  const v2GmailOAuth =
    gmailOAuthClient ??
    (gmailPollerConfig && existsSync(gmailPollerConfig.oauthTokenFile)
      ? new GmailOAuthClient({
          tokenFilePath: gmailPollerConfig.oauthTokenFile,
          fetch: deps.gmailV2Fetch ?? deps.gmailFetch,
          clock: deps.clock,
          logger,
        })
      : null);

  const resolveActiveGmailFilterConfig = (): GmailFilterConfig | null => {
    if (deps.gmailFilterConfig) return deps.gmailFilterConfig;
    const stored = v2ConfigRepo.getEntry<unknown>('gmail.filters');
    if (stored && typeof stored === 'object') {
      try {
        return parseGmailFilterConfig(stored);
      } catch {
        // fallback to file below
      }
    }
    if (gmailPollerConfig?.filterConfigFile && existsSync(gmailPollerConfig.filterConfigFile)) {
      try {
        return parseGmailFilterConfig(JSON.parse(readFileSync(gmailPollerConfig.filterConfigFile, 'utf8')));
      } catch {
        return null;
      }
    }
    return null;
  };

  const v2GmailAdapter: PollableSourceAdapterPort =
    deps.gmailV2Adapter ??
    new GmailV2Adapter({
      oauthClient: v2GmailOAuth,
      eventBus: v2EventBus,
      ownerEmail: gmailPollerConfig?.ownerEmail,
      getFilterConfig: resolveActiveGmailFilterConfig,
      maxBodyChars: gmailPollerConfig?.bodyMaxChars,
      fetch: deps.gmailV2Fetch ?? deps.gmailFetch,
      nowMs: v2NowMs,
      logger,
    });

  let v2IngestUseCaseRef: IngestEnvelopeUseCase | null = null;
  const ingestCleEnvelopes = async (
    envelopes: CanonicalEnvelope[],
    nextLastSeenIso: string,
  ): Promise<CleEnvelopesIngestSummary> => {
    if (!v2IngestUseCaseRef || envelopes.length === 0) {
      return { ingestedCount: 0, duplicateCount: 0 };
    }
    let ingestedCount = 0;
    let duplicateCount = 0;
    let failedCount = 0;
    for (const env of envelopes) {
      try {
        const outcome = await v2IngestUseCaseRef.execute(env);
        if (outcome.status === 'duplicate') {
          duplicateCount += 1;
        } else {
          ingestedCount += 1;
        }
      } catch (err) {
        failedCount += 1;
        logger.warn(
          `CLE v2 封筒の取り込みに失敗しました (itemKey=${env.itemKey}, conv=${env.conversationKey}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    const existingCursor = v2CursorRepo.getCursor('cle');
    const nowIso = new Date(v2NowMs()).toISOString();
    v2CursorRepo.saveCursor({
      source: 'cle',
      cursor: {
        ...(existingCursor?.cursor ?? {}),
        ...(failedCount === 0 ? { lastSeenIso: nextLastSeenIso } : {}),
        lastSyncIso: nowIso,
      },
      lastPolledAt: existingCursor?.lastPolledAt ?? nowIso,
      lastSuccessAt: failedCount === 0 ? nowIso : (existingCursor?.lastSuccessAt ?? null),
      lastError: failedCount > 0 ? `Failed to ingest ${failedCount} CLE envelope(s)` : null,
      consecutiveFailures: failedCount > 0 ? (existingCursor?.consecutiveFailures ?? 0) + 1 : 0,
      updatedAt: nowIso,
    });
    return { ingestedCount, duplicateCount };
  };

  const v2CleAdapterImpl =
    deps.cleV2Adapter ??
    new CleV2Adapter({
      cleSync,
      store,
      eventBus: v2EventBus,
      telemetryRepo: v2TelemetryRepo,
      cursorRepo: v2CursorRepo,
      idGenerator: v2IdGen,
      logger,
      nowMs: v2NowMs,
      getLastSeenIso: () => {
        const cur = v2CursorRepo.getCursor('cle');
        return typeof cur?.cursor?.lastSeenIso === 'string' ? cur.cursor.lastSeenIso : null;
      },
      onEnvelopesCollected: async ({ envelopes, nextLastSeenIso }) => {
        return ingestCleEnvelopes(envelopes, nextLastSeenIso);
      },
    });

  const v2ManifestRegistry = new SourceManifestRegistry({
    store,
    commRepo: v2CommRepo,
  });
  v2ManifestRegistry.register(v2DiscordAdapter);
  v2ManifestRegistry.register(v2GoogleChatAdapter);
  v2ManifestRegistry.register(v2GmailAdapter);
  v2ManifestRegistry.register(v2CleAdapterImpl);

  const v2DefaultTiming = {
    slidingWindowMs: config.unrepliedDelayMs,
    maxWaitMs: config.unrepliedMaxWaitMs > 0 ? config.unrepliedMaxWaitMs : 5_400_000,
    startupGraceMs: config.startupGraceMs,
    deliverHandled: config.deliverHandled,
  };

  const v2IngestUseCase = new IngestEnvelopeUseCase({
    communicationRepo: v2CommRepo,
    outboxRepo: v2OutboxRepo,
    configRepo: v2ConfigRepo,
    telemetryRepo: v2TelemetryRepo,
    idGenerator: v2IdGen,
    clock: v2Clock,
    eventBus: v2EventBus,
    defaultTiming: v2DefaultTiming,
  });
  v2IngestUseCaseRef = v2IngestUseCase;

  const v2ManageConfigUseCase = new ManageConfigUseCase({
    configRepo: v2ConfigRepo,
    clock: v2Clock,
    eventBus: v2EventBus,
  });

  const v2DryRunUseCase = new EvaluateRoutingDryRunUseCase({
    communicationRepo: v2CommRepo,
    configRepo: v2ConfigRepo,
    clock: v2Clock,
  });

  const v2WebhookSink =
    deps.v2WebhookSink ??
    new MultiBotOrcaWebhookSink({
      dryRun: deps.v2DryRun ?? config.dryRun,
      fetch: deps.v2WebhookFetch,
      nowMs: v2NowMs,
      logger,
    });

  const v2FlushOutboxUseCase = new FlushDueOutboxUseCase({
    outboxRepo: v2OutboxRepo,
    communicationRepo: v2CommRepo,
    configRepo: v2ConfigRepo,
    secretVault: v2SecretVault,
    webhookSink: v2WebhookSink,
    telemetryRepo: v2TelemetryRepo,
    idGenerator: v2IdGen,
    clock: v2Clock,
    eventBus: v2EventBus,
    maxAttempts: config.webhookMaxAttempts,
  });

  const v2ReplayOutboxUseCase = new ReplayOutboxBatchUseCase({
    outboxRepo: v2OutboxRepo,
    telemetryRepo: v2TelemetryRepo,
    idGenerator: v2IdGen,
    configRepo: v2ConfigRepo,
    defaultTiming: v2DefaultTiming,
    clock: v2Clock,
    eventBus: v2EventBus,
    flushUseCase: v2FlushOutboxUseCase,
  });

  const v2ReconcileOutboxRoutingUseCase = new ReconcileOutboxRoutingUseCase({
    outboxRepo: v2OutboxRepo,
    configRepo: v2ConfigRepo,
    telemetryRepo: v2TelemetryRepo,
    idGenerator: v2IdGen,
    defaultTiming: v2DefaultTiming,
    clock: v2Clock,
  });

  const v2RunScheduledPollUseCase = new RunScheduledPollUseCase({
    cursorRepo: v2CursorRepo,
    ingestUseCase: v2IngestUseCase,
    telemetryRepo: v2TelemetryRepo,
    idGenerator: v2IdGen,
    clock: v2Clock,
    eventBus: v2EventBus,
  });

  const v2PollingScheduler = new PollingScheduler({
    pollUseCase: v2RunScheduledPollUseCase,
    cursorRepo: v2CursorRepo,
    configRepo: v2ConfigRepo,
    eventBus: v2EventBus,
    clock: v2Clock,
    onStateChange: (state) => {
      v2SseHub.broadcast('poller', state);
    },
  });

  v2PollingScheduler.registerAdapter(v2GoogleChatAdapter, {
    enabled: Boolean(gcPollerConfig?.enabled && v2GoogleChatOAuth),
    intervalMs: gcPollerConfig?.intervalMs ?? 180_000,
    cooldownMs: 5_000,
  });
  v2PollingScheduler.registerAdapter(v2GmailAdapter, {
    enabled: Boolean(gmailPollerConfig?.enabled && v2GmailOAuth),
    intervalMs: gmailPollerConfig?.intervalMs ?? 180_000,
    cooldownMs: 5_000,
  });
  v2PollingScheduler.registerAdapter(v2CleAdapterImpl, {
    enabled: Boolean(cleConfig?.enabled),
    intervalMs: 86_400_000,
    cooldownMs: cleConfig?.globalCooldownMs ?? 300_000,
  });

  const v2McpDataProvider = createSqliteDataProvider(store);
  if (cleSync) {
    v2McpDataProvider.syncCleNow = async (opts) => {
      const res = await cleSync.sync({ ...opts, trigger: 'mcp' });
      if (
        res.executed &&
        !opts?.suppressWebhook &&
        res.changesDetected > 0 &&
        v2CleAdapterImpl instanceof CleV2Adapter &&
        isV2SourceActive('cle')
      ) {
        const cur = v2CursorRepo.getCursor('cle');
        const lastSeenIso = typeof cur?.cursor?.lastSeenIso === 'string' ? cur.cursor.lastSeenIso : undefined;
        const envs = v2CleAdapterImpl.buildEnvelopesFromSyncResults([res], v2NowMs());
        if (envs.length > 0) {
          const nextIso = computeMaxEnvelopeTimestampIso(
            envs,
            lastSeenIso,
            new Date(v2NowMs()).toISOString(),
          );
          await ingestCleEnvelopes(envs, nextIso);
        }
      }
      return { ...res };
    };
  }
  const v2McpServer = new McpHistoryServer(v2McpDataProvider, {
    toolProfile: 'standard_reader',
  });
  const v2McpReviewerDataProvider: McpDataProvider = {
    ...v2McpDataProvider,
    reviewBegin: async (args) =>
      (await v2DailyReviewService.beginBatch(args)) as unknown as Record<string, unknown>,
    reviewReadThread: async (args) =>
      (await v2DailyReviewService.readThread(args)) as unknown as Record<string, unknown>,
    reviewCommit: async (args) =>
      (await v2DailyReviewService.commitBatch(args)) as unknown as Record<string, unknown>,
    reviewStatus: async (opts) =>
      (await v2DailyReviewService.getStatus(opts?.botId)) as unknown as Record<string, unknown>,
  };
  const v2McpReviewerServer = new McpHistoryServer(v2McpReviewerDataProvider, {
    toolProfile: 'reviewer',
  });
  const v2McpRegistry = new McpClientRegistry(v2TelemetryRepo, v2NowMs, (rawBotId) => {
    try {
      const rawDir = v2ConfigRepo.getEntry<unknown>(BOT_DIRECTORY_CONFIG_KEY);
      if (rawDir === null || rawDir === undefined) return rawBotId;
      const dir = parseBotDirectoryConfig(rawDir);
      return resolveCanonicalBotId(rawBotId, dir);
    } catch {
      return rawBotId;
    }
  });

  // Dedicated Read-Only Remote MCP listener (:48733) — completely isolated from :48731 and syncCleNow
  if (
    remoteMcpConfig?.enabled &&
    remoteMcpConfig.authMode === 'gateway_token' &&
    remoteMcpConfig.gatewayToken &&
    timingSafeCompareStrings(remoteMcpConfig.gatewayToken.trim(), config.bridgeToken.trim())
  ) {
    throw new ConfigError(
      'セキュリティポリシーにより REMOTE_MCP_GATEWAY_TOKEN に BRIDGE_TOKEN と同じ値は使用できません',
    );
  }
  const remoteMcp = remoteMcpConfig?.enabled
    ? createRemoteMcpServer({
        host: remoteMcpConfig.host,
        port: remoteMcpConfig.port,
        authMode: remoteMcpConfig.authMode,
        cfAccessTeamDomain: remoteMcpConfig.cfAccessTeamDomain,
        cfAccessAud: remoteMcpConfig.cfAccessAud,
        allowedEmails: remoteMcpConfig.allowedEmails,
        jwksCacheTtlMs: remoteMcpConfig.jwksCacheTtlMs,
        jwksFetch: deps.remoteMcpJwksFetch,
        jwksProvider: deps.remoteMcpJwksProvider,
        gatewayToken: remoteMcpConfig.gatewayToken,
        allowedHosts: remoteMcpConfig.allowedHosts,
        maxResponseBytes: remoteMcpConfig.maxResponseBytes,
        rateLimitMaxRequests: remoteMcpConfig.rateLimitPerMin,
        dataProvider: createSqliteDataProvider(store),
        mcpRegistry: v2McpRegistry,
        sseHub: v2SseHub,
        nowMs: v2NowMs,
        logger,
      })
    : null;

  const resolvedAuthStateFile =
    deps.authStateFile !== undefined ? deps.authStateFile : (config.authStateFile ?? null);

  const v2AuthLifecycle = new AuthLifecycleManager({
    config,
    secretVault: v2SecretVault,
    sseHub: v2SseHub,
    authStatePath: resolvedAuthStateFile,
    cleSync,
    logger,
    nowMs: v2NowMs,
    launchCleReauth: deps.launchCleReauth,
    launchGoogleOAuthReauth: deps.launchGoogleOAuthReauth,
  });

  let boundPort = config.port;
  const v2Security = new LocalWebSecurityMiddleware({
    bridgeToken: config.bridgeToken,
    getPort: () => boundPort,
    allowedExtensionIds: deps.allowedExtensionIds ?? config.allowedExtensionIds ?? [],
    allowedHosts: deps.allowedHosts ?? config.allowedHosts ?? [],
    allowedOrigins: deps.allowedOrigins ?? config.allowedOrigins ?? [],
    nowMs: v2NowMs,
    sessionPersistence: v2AuthLifecycle,
  });

  const v2TopologyInspector = new OrcaTopologyInspector({
    getExtensionStatus: () => v2ExtensionHeartbeat.getStatus(),
    getPollersStatus: () => v2PollingScheduler.getSnapshotSync(),
    getRoutingTable: async () => {
      const stored = v2ConfigRepo.getEntry<unknown>('routing.table');
      return stored
        ? parseRoutingTable(stored)
        : { version: 1, defaultAction: { type: 'store_only', reason: 'default' }, rules: [] };
    },
    getWebhookBotOptIn: () => {
      const stored = v2ConfigRepo.getEntry<unknown>(WEBHOOK_BOTS_CONFIG_KEY);
      if (stored === null || stored === undefined) return null;
      try {
        return parseWebhookBotOptInConfig(stored);
      } catch {
        return null;
      }
    },
    getBotDirectory: () => {
      const stored = v2ConfigRepo.getEntry<unknown>(BOT_DIRECTORY_CONFIG_KEY);
      if (stored === null || stored === undefined) return null;
      try {
        return parseBotDirectoryConfig(stored);
      } catch {
        return null;
      }
    },
    getWebhookTargets: () => {
      const stored = v2ConfigRepo.getEntry<unknown>(WEBHOOK_TARGETS_CONFIG_KEY);
      if (stored === null || stored === undefined) return null;
      try {
        return parseWebhookTargetsConfig(stored);
      } catch {
        return null;
      }
    },
    onBotDirectorySync: async (bots) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const snap = v2ConfigRepo.getSnapshot();
        const existingRaw = snap.entries[BOT_DIRECTORY_CONFIG_KEY];
        let existingBots: Record<string, ReturnType<typeof parseBotDirectoryConfig>['bots'][string]> = {};
        if (existingRaw !== undefined) {
          try {
            existingBots = parseBotDirectoryConfig(existingRaw).bots;
          } catch {
            existingBots = {};
          }
        }
        const merged = { ...structuredClone(existingBots) };
        for (const [id, syncedEntry] of Object.entries(bots)) {
          const prev = Object.hasOwn(merged, id) ? merged[id] : undefined;
          if (!prev || syncedEntry.updatedAt >= prev.updatedAt) {
            merged[id] = {
              ...syncedEntry,
              aliases: [
                ...new Set([...(prev?.aliases ?? []), ...syncedEntry.aliases]),
              ].filter((a) => a !== syncedEntry.currentName),
            };
          }
        }
        const nextEntries = {
          ...structuredClone(snap.entries),
          [BOT_DIRECTORY_CONFIG_KEY]: {
            version: 1,
            bots: merged,
          },
        };
        try {
          v2ConfigRepo.commitSnapshot({
            expectedRevision: snap.revisionId,
            entries: nextEntries,
            summary: 'Synced Orca Bot directory',
            changedAt: new Date(v2NowMs()).toISOString(),
          });
          return;
        } catch (err) {
          if (err instanceof OptimisticConcurrencyError && attempt < 2) {
            continue;
          }
          throw err;
        }
      }
    },
    getVaultSecretsMetadata: () => v2SecretVault.listMetadata(),
    getMcpClients: () => v2McpRegistry.listClients(),
    nowMs: v2NowMs,
    ...deps.topologyInspectorOptions,
  });

  const v2StaticSpaHandler = new StaticSpaHandler({
    distDir: deps.webConsoleDistDir,
  });

  const v2Router = new V2HttpRouter({
    security: v2Security,
    eventBus: v2EventBus,
    secretVault: v2SecretVault,
    outboxRepo: v2OutboxRepo,
    telemetryRepo: v2TelemetryRepo,
    manifestRegistry: v2ManifestRegistry,
    pollingScheduler: v2PollingScheduler,
    extensionHeartbeat: v2ExtensionHeartbeat,
    mcpHistoryServer: v2McpServer,
    mcpReviewerServer: v2McpReviewerServer,
    mcpRegistry: v2McpRegistry,
    topologyInspector: v2TopologyInspector,
    sseHub: v2SseHub,
    manageConfig: v2ManageConfigUseCase,
    dryRunUseCase: v2DryRunUseCase,
    flushOutboxUseCase: v2FlushOutboxUseCase,
    replayOutboxUseCase: v2ReplayOutboxUseCase,
    reconcileOutboxRoutingUseCase: v2ReconcileOutboxRoutingUseCase,
    dailyReviewService: v2DailyReviewService,
    historyStore: store,
    db: v2Db,
    dbFile: config.dbFile,
    commRepo: v2CommRepo,
    storagePolicyRepo: v2StoragePolicyRepo,
    authLifecycle: v2AuthLifecycle,
    getUptimeSec: () => Math.floor((Date.now() - startedAtMs) / 1000),
    v2WebhookFetch: deps.v2WebhookFetch,
    nowMs: v2NowMs,
  });

  v2EventBus.subscribe((event) => {
    if (event.type === 'outbox.enqueued' || event.type === 'outbox.delivered' || event.type === 'outbox.dead_lettered' || event.type === 'outbox.replayed') {
      v2SseHub.broadcast('outbox', event);
    } else if (event.type === 'config.updated') {
      v2SseHub.broadcast('config', event);
    } else if (event.type === 'poll.completed' || event.type === 'poll.failed' || event.type === 'source.sync_requested') {
      v2SseHub.broadcast('poller', event);
    } else if (
      event.type === 'review.batch_committed' ||
      event.type === 'review.cursor_reset' ||
      event.type === 'review.suspicious_bulk_skip'
    ) {
      v2SseHub.broadcast('review', event);
    }
  });

  const pendingV2Ingests = new Set<Promise<unknown>>();
  let v2OutboxTimer: ReturnType<typeof setInterval> | null = null;
  let v2ExtensionStaleTimer: ReturnType<typeof setInterval> | null = null;
  let v2AuthPruneTimer: ReturnType<typeof setInterval> | null = null;

  let webhookDelivered = 0;
  let webhookFailed = 0;

  const REASON_PRIORITY: Record<ForwardReason, number> = {
    allowed_channel: 1,
    role_mention: 2,
    mention: 3,
    dm: 4,
  };

  /**
   * 待機後の送信直前に SQLite の最新状態（削除・編集・自分返信・リアクション/スレッド反応・ロール宛て他者対応）を再検証する。
   * - `deliverHandled=true` (Plan A): 削除・自己ロール剥奪のみ除外し、対応済み会話は `handling` メタを付与して保持する。
   * - `deliverHandled=false` (レガシー): オーナー返信・反応・同ロール他者対応済みの保留を削除/キャンセルする。
   */
  function verifyPendingGroupBeforeDispatch(group: PendingGroup): PendingGroup | null {
    const msgIds = group.messages.map((m) => m.message.id);
    const statusMap = store.getMessagesStatus(group.conversationKey, msgIds);

    // 1. 削除済みメッセージを除外し、編集済み本文・編集時刻を最新化する
    let remaining = group.messages
      .filter((ev) => !statusMap.get(ev.message.id)?.isDeleted)
      .map((ev) => {
        const st = statusMap.get(ev.message.id);
        if (!st) return ev;
        if (st.content !== ev.message.content || st.editedTimestamp !== ev.message.editedTimestamp) {
          return {
            ...ev,
            message: {
              ...ev.message,
              content: st.content,
              ...(st.editedTimestamp ? { editedTimestamp: st.editedTimestamp } : {}),
            },
          };
        }
        return ev;
      });

    if (remaining.length === 0) return null;

    // 1b. 観測済み自己ロールの剥奪チェック（ロール対象外のため常に除外）
    const guildId = group.guild?.id;
    const hasRoleMentionItem = remaining.some((ev) => {
      const m = group.itemMeta?.[ev.message.id];
      return m?.reason === 'role_mention' && (m.matchedRoleIds?.length ?? 0) > 0;
    });
    if (guildId && hasRoleMentionItem) {
      const observedSelfRoles = store.getSelfGuildRoles(group.platform, guildId);
      if (observedSelfRoles !== null) {
        const excludeSet = new Set(config.filter.excludeRoleIds);
        const activeSelfSet = new Set(
          observedSelfRoles.filter((rid) => rid !== guildId && !excludeSet.has(rid)),
        );
        remaining = remaining.filter((ev) => {
          const m = group.itemMeta?.[ev.message.id];
          if (!m || m.reason !== 'role_mention' || !m.matchedRoleIds?.length) return true;
          return m.matchedRoleIds.some((rid) => activeSelfSet.has(rid));
        });
        if (remaining.length === 0) return null;
      }
    }

    const latestSelfSortKey = store.getLatestSelfMessageSortKey(
      group.conversationKey,
      config.filter.selfUserIds,
    );
    const ownerActivities = store.listOwnerActivitiesForConversation(group.platform, group.conversationKey);
    const activityTypesByMsg = new Map<string, Set<string>>();
    for (const act of ownerActivities) {
      let set = activityTypesByMsg.get(act.targetMessageId);
      if (!set) {
        set = new Set<string>();
        activityTypesByMsg.set(act.targetMessageId, set);
      }
      set.add(act.activityType);
    }
    for (const ev of remaining) {
      if (store.hasSelfMessageInThread(ev.message.id, group.platform, config.filter.selfUserIds)) {
        let set = activityTypesByMsg.get(ev.message.id);
        if (!set) {
          set = new Set<string>();
          activityTypesByMsg.set(ev.message.id, set);
        }
        set.add('thread_reply');
      }
    }

    if (config.deliverHandled) {
      const remainingIds = new Set(remaining.map((ev) => ev.message.id));
      const handledIds = new Set(
        (group.handling?.handledMessageIds ?? []).filter((id) => remainingIds.has(id)),
      );
      const peerHandledIds = new Set(
        (group.handling?.peerHandledMessageIds ?? []).filter((id) => remainingIds.has(id)),
      );

      let latestRemainingSortKey = '';
      for (const ev of remaining) {
        const sk = messageSortKey(ev);
        if (sk > latestRemainingSortKey) latestRemainingSortKey = sk;
      }

      let ownerReplied = Boolean(group.handling?.ownerReplied);
      let ownerReacted = Boolean(group.handling?.ownerReacted);
      let peerHandled = Boolean(group.handling?.peerHandled);
      let handledAt = group.handling?.handledAt ?? null;
      const signals = [...(group.handling?.signals ?? [])];
      const addSig = (sig: string) => {
        if (sig && !signals.includes(sig)) signals.push(sig);
      };

      // SQLite 自分発言チェック
      if (latestSelfSortKey) {
        for (const ev of remaining) {
          if (messageSortKey(ev) <= latestSelfSortKey) {
            handledIds.add(ev.message.id);
          }
        }
        if (latestSelfSortKey >= latestRemainingSortKey) {
          ownerReplied = true;
          addSig('owner_reply');
        }
      }

      // SQLite owner_activities + スレッド内自分発言チェック
      const matchedActivityMsgs = remaining.filter((ev) => activityTypesByMsg.has(ev.message.id));
      if (matchedActivityMsgs.length > 0) {
        let maxMatchedSortKey = '';
        const matchedTypes = new Set<string>();
        for (const ev of matchedActivityMsgs) {
          const sk = messageSortKey(ev);
          if (sk > maxMatchedSortKey) maxMatchedSortKey = sk;
          for (const t of activityTypesByMsg.get(ev.message.id) ?? []) {
            matchedTypes.add(t);
          }
        }

        const coversAll =
          config.reactionCancelScope === 'conversation' ||
          (config.reactionCancelScope === 'message_only'
            ? matchedActivityMsgs.length === remaining.length
            : maxMatchedSortKey >= latestRemainingSortKey);

        for (const ev of remaining) {
          if (config.reactionCancelScope === 'conversation') {
            handledIds.add(ev.message.id);
          } else if (config.reactionCancelScope === 'message_only') {
            if (activityTypesByMsg.has(ev.message.id)) handledIds.add(ev.message.id);
          } else if (messageSortKey(ev) <= maxMatchedSortKey) {
            handledIds.add(ev.message.id);
          }
        }

        if (coversAll) {
          if (matchedTypes.has('thread_reply')) {
            ownerReplied = true;
            addSig('owner_thread_reply');
          }
          if (matchedTypes.has('reaction_add') || matchedTypes.has('thread_create')) {
            ownerReacted = true;
            for (const t of matchedTypes) {
              if (t === 'reaction_add' || t === 'thread_create') addSig(t);
            }
          }
        }
      }

      // 同ロール他者対応チェック（キャッシュヒット時）
      if (guildId && hasRoleMentionItem) {
        const pendingMsgMap = new Map(remaining.map((m) => [m.message.id, m]));
        for (const ev of remaining) {
          const m = group.itemMeta?.[ev.message.id];
          if (!m || m.reason !== 'role_mention' || !m.peerCancelable || !m.matchedRoleIds?.length) {
            continue;
          }
          const itemSk = messageSortKey(ev);
          const matchedSet = new Set(m.matchedRoleIds);
          let peerResponded = false;

          const laterMsgs = store.listNonSelfHumanMessagesAfter(
            group.conversationKey,
            itemSk,
            config.filter.selfUserIds,
          );
          for (const later of laterMsgs) {
            if (later.authorId === ev.message.authorId) continue;
            if (later.replyToMessageId && later.replyToMessageId !== ev.message.id) {
              const replyTarget = pendingMsgMap.get(later.replyToMessageId);
              const targetAuthorId = replyTarget?.message.authorId ?? later.replyToAuthorId;
              const targetSortKey = replyTarget ? messageSortKey(replyTarget) : later.replyToSortKey;
              const sameAuthorEarlier =
                Boolean(ev.message.authorId) &&
                targetAuthorId === ev.message.authorId &&
                (!targetSortKey || itemSk <= targetSortKey);
              if (!sameAuthorEarlier) {
                continue;
              }
            }
            const cached = memberRoleCache.get(group.platform, guildId, later.authorId);
            if (cached && !cached.isBot && cached.roleIds.some((rid) => matchedSet.has(rid))) {
              peerResponded = true;
              break;
            }
          }

          if (!peerResponded) {
            const threadAuthors = store.listNonSelfHumanAuthorsInThread(
              ev.message.id,
              group.platform,
              config.filter.selfUserIds,
            );
            for (const authorId of threadAuthors) {
              if (authorId === ev.message.authorId) continue;
              const cached = memberRoleCache.get(group.platform, guildId, authorId);
              if (cached && !cached.isBot && cached.roleIds.some((rid) => matchedSet.has(rid))) {
                peerResponded = true;
                break;
              }
            }
          }

          if (peerResponded) {
            peerHandledIds.add(ev.message.id);
            handledIds.add(ev.message.id);
          }
        }

        if (peerHandledIds.size > 0 && remaining.every((ev) => handledIds.has(ev.message.id))) {
          peerHandled = true;
          addSig('peer_handled');
        }
      }

      if ((ownerReplied || ownerReacted || peerHandled) && handledAt === null) {
        handledAt = group.lastSeenAt;
      }

      const nextHandling: PendingHandlingState = {
        ownerReplied,
        ownerReacted,
        peerHandled,
        archived: false,
        handledAt,
        signals,
        handledMessageIds: [...handledIds],
        peerHandledMessageIds: [...peerHandledIds],
      };

      const oldMeta = group.itemMeta ?? {};
      const nextMeta: Record<string, PendingMessageMeta> = {};
      let bestReason: ForwardReason = oldMeta[remaining[0]!.message.id]?.reason ?? group.reason;
      for (const ev of remaining) {
        const m = oldMeta[ev.message.id] ?? {
          reason: group.reason,
          enqueuedAt: group.lastSeenAt,
          delayMs: group.delayMs,
          peerCancelable: false,
        };
        nextMeta[ev.message.id] = m;
        if (REASON_PRIORITY[m.reason] > REASON_PRIORITY[bestReason]) {
          bestReason = m.reason;
        }
      }

      return {
        ...group,
        reason: bestReason,
        handling: nextHandling,
        itemMeta: nextMeta,
        messages: remaining,
      };
    }

    // レガシー動作 (deliverHandled=false): オーナー返信・リアクション・同ロール他者対応済みの保留を除外
    if (latestSelfSortKey) {
      remaining = remaining.filter((ev) => messageSortKey(ev) > latestSelfSortKey);
      if (remaining.length === 0) return null;
    }

    const reactedIds = new Set(activityTypesByMsg.keys());
    const matchedReacted = remaining.filter((ev) => reactedIds.has(ev.message.id));
    if (matchedReacted.length > 0) {
      if (config.reactionCancelScope === 'conversation') {
        return null;
      }
      if (config.reactionCancelScope === 'message_only') {
        remaining = remaining.filter((ev) => !reactedIds.has(ev.message.id));
      } else {
        let maxReactedSortKey = '';
        for (const ev of matchedReacted) {
          const sk = messageSortKey(ev);
          if (sk > maxReactedSortKey) maxReactedSortKey = sk;
        }
        remaining = remaining.filter((ev) => messageSortKey(ev) > maxReactedSortKey);
      }
    }

    if (remaining.length === 0) return null;

    if (guildId && hasRoleMentionItem) {
      const pendingMsgMap = new Map(remaining.map((m) => [m.message.id, m]));
      remaining = remaining.filter((ev) => {
        const m = group.itemMeta?.[ev.message.id];
        if (!m || m.reason !== 'role_mention' || !m.peerCancelable || !m.matchedRoleIds?.length) {
          return true;
        }
        const itemSk = messageSortKey(ev);
        const matchedSet = new Set(m.matchedRoleIds);

        const laterMsgs = store.listNonSelfHumanMessagesAfter(
          group.conversationKey,
          itemSk,
          config.filter.selfUserIds,
        );
        for (const later of laterMsgs) {
          if (later.authorId === ev.message.authorId) continue;
          if (later.replyToMessageId && later.replyToMessageId !== ev.message.id) {
            const replyTarget = pendingMsgMap.get(later.replyToMessageId);
            const targetAuthorId = replyTarget?.message.authorId ?? later.replyToAuthorId;
            const targetSortKey = replyTarget ? messageSortKey(replyTarget) : later.replyToSortKey;
            const sameAuthorEarlier =
              Boolean(ev.message.authorId) &&
              targetAuthorId === ev.message.authorId &&
              (!targetSortKey || itemSk <= targetSortKey);
            if (!sameAuthorEarlier) {
              continue;
            }
          }
          const cached = memberRoleCache.get(group.platform, guildId, later.authorId);
          if (cached && !cached.isBot && cached.roleIds.some((rid) => matchedSet.has(rid))) {
            return false;
          }
        }

        const threadAuthors = store.listNonSelfHumanAuthorsInThread(
          ev.message.id,
          group.platform,
          config.filter.selfUserIds,
        );
        for (const authorId of threadAuthors) {
          if (authorId === ev.message.authorId) continue;
          const cached = memberRoleCache.get(group.platform, guildId, authorId);
          if (cached && !cached.isBot && cached.roleIds.some((rid) => matchedSet.has(rid))) {
            return false;
          }
        }

        return true;
      });
    }

    if (remaining.length === 0) return null;

    if (remaining.length === group.messages.length) {
      return {
        ...group,
        messages: remaining,
      };
    }

    // 一部メッセージ除外時は残存メッセージから reason / firstSeenAt / lastSeenAt / delayMs / itemMeta を再計算
    const oldMeta = group.itemMeta ?? {};
    const nextMeta: Record<string, PendingMessageMeta> = {};
    let bestReason: ForwardReason = oldMeta[remaining[0]!.message.id]?.reason ?? group.reason;
    let firstSeenAt = Infinity;
    let lastSeenAt = -Infinity;
    let minDelayMs = Infinity;

    for (const ev of remaining) {
      const m = oldMeta[ev.message.id] ?? {
        reason: group.reason,
        enqueuedAt: group.lastSeenAt,
        delayMs: group.delayMs,
        peerCancelable: false,
      };
      nextMeta[ev.message.id] = m;
      if (REASON_PRIORITY[m.reason] > REASON_PRIORITY[bestReason]) {
        bestReason = m.reason;
      }
      if (m.enqueuedAt < firstSeenAt) firstSeenAt = m.enqueuedAt;
      if (m.enqueuedAt > lastSeenAt) lastSeenAt = m.enqueuedAt;
      if (m.delayMs < minDelayMs) minDelayMs = m.delayMs;
    }

    return {
      ...group,
      reason: bestReason,
      firstSeenAt: Number.isFinite(firstSeenAt) ? firstSeenAt : group.firstSeenAt,
      lastSeenAt: Number.isFinite(lastSeenAt) ? lastSeenAt : group.lastSeenAt,
      delayMs: Number.isFinite(minDelayMs) ? minDelayMs : group.delayMs,
      itemMeta: nextMeta,
      messages: remaining,
    };
  }

  const tracker = new PendingTracker({
    unrepliedDelayMs: config.unrepliedDelayMs,
    maxWaitMs: config.unrepliedMaxWaitMs,
    pendingMaxAgeMs: config.pendingMaxAgeMs,
    startupGraceMs: config.startupGraceMs,
    reactionCancelScope: config.reactionCancelScope,
    deliverHandled: config.deliverHandled,
    resolveDelayMs: (event, reason) =>
      resolveDelayMs(event, reason, {
        unrepliedDelayMs: config.unrepliedDelayMs,
        overrides: config.timingOverrides,
      }),
    beforeDispatch: verifyPendingGroupBeforeDispatch,
    store: pendingStore,
    clock: deps.clock,
    logger,
    onDue: async ({ group }) => {
      const excludeIds = new Set(group.messages.map((m) => m.message.id));
      const recentContext = store.buildRecentContext(group.conversationKey, excludeIds, {
        maxMessages: config.webhookContextMaxMessages,
        maxChars: config.webhookContextMaxChars,
        selfUserIds: config.filter.selfUserIds,
      });
      const seenContextIds = new Set(recentContext.map((c) => c.id));
      for (const m of group.messages) {
        const threadConvKey = `${group.platform}:channel:${m.message.id}`;
        const threadContext = store.buildRecentContext(threadConvKey, excludeIds, {
          maxMessages: Math.min(4, config.webhookContextMaxMessages),
          maxChars: Math.min(1000, config.webhookContextMaxChars),
          selfUserIds: config.filter.selfUserIds,
        });
        for (const item of threadContext) {
          if (!seenContextIds.has(item.id)) {
            seenContextIds.add(item.id);
            recentContext.push(item);
          }
        }
      }
      const nowMs = deps.clock ? deps.clock.now() : Date.now();

      const allUserIds: string[] = [];
      const allRoleIds: string[] = [];
      const attachmentTargets: Array<{ conversationKey: string; messageId: string }> = [];

      for (const m of group.messages) {
        const extracted = extractMentionIdsFromText(m.message.content);
        allUserIds.push(...extracted.userIds, ...m.message.mentionedUserIds);
        allRoleIds.push(...extracted.roleIds, ...(m.message.mentionedRoleIds ?? []));
        const matched = group.itemMeta?.[m.message.id]?.matchedRoleIds;
        if (matched) {
          for (const rid of matched) allRoleIds.push(rid);
        }
        if (m.message.attachments.length > 0) {
          attachmentTargets.push({ conversationKey: group.conversationKey, messageId: m.message.id });
        }
      }

      const mentionCtx = store.getMentionResolutionContext(
        group.platform,
        group.guild?.id ?? null,
        allUserIds,
        allRoleIds,
        config.filter.selfUserIds,
      );

      const attachmentMetaMap = new Map<
        string,
        { localPath: string | null; downloadStatus: AttachmentDownloadStatus }
      >();
      if (attachmentTargets.length > 0) {
        const dbAtts = store.getAttachmentsForMessages(group.platform, attachmentTargets);
        const prefix = `${group.conversationKey}:`;
        for (const [k, val] of dbAtts.entries()) {
          if (k.startsWith(prefix)) {
            attachmentMetaMap.set(k.slice(prefix.length), val);
          }
        }
      }

      const payload = buildOrcaWebhookPayload(group, recentContext, nowMs, {
        roleNameMap: mentionCtx.roleDirectory,
        userDirectory: mentionCtx.userDirectory,
        selfUserIds: mentionCtx.selfUserIds,
        attachmentMetaMap,
      });
      deps.onWebhookPayload?.(payload);
      const result = await deliver(payload);
      if (result === 'sent' || result === 'dry-run') {
        webhookDelivered += 1;
      } else {
        webhookFailed += 1;
      }
    },
  });

  const ingestStats = {
    eventsReceived: 0,
    eventsRejected: 0,
    eventsForwarded: 0,
    eventsCanceledByOwner: 0,
    canceledByActivity: 0,
    canceledByPeer: 0,
    eventsHandledByOwner: 0,
    handledByActivity: 0,
    handledByPeer: 0,
    activitiesAccepted: 0,
    eventsStoredOnly: 0,
    deletionsApplied: 0,
    coverageObservations: 0,
    sessionEvents: 0,
  };

  function resolveActivityIsSelf(activity: NormalizedActivityEvent): boolean {
    if (activity.isSelf) return true;
    return Boolean(activity.actorId && config.filter.selfUserIds.includes(activity.actorId));
  }

  function handleParentThreadStarterIfAny(event: NormalizedMessageEvent): {
    canceled: number;
    handled: number;
  } {
    const parentId = event.channel.parentId ?? store.getParentChannelId(event.conversationKey);
    const occurredAt = event.message.timestamp ?? event.message.capturedAt;
    const atMs = deps.clock ? deps.clock.now() : Date.now();

    if (parentId) {
      const parentConvKey = `${event.platform}:channel:${parentId}`;
      store.recordOwnerActivity({
        platform: event.platform,
        conversationKey: parentConvKey,
        targetMessageId: event.channel.id,
        activityType: 'thread_reply',
        occurredAt,
      });
      if (config.deliverHandled) {
        const marked = tracker.markActivityHandled({
          conversationKey: parentConvKey,
          targetMessageId: event.channel.id,
          type: 'owner_replied',
          signal: 'owner_thread_reply',
          scope: config.reactionCancelScope,
          atMs,
        });
        return { canceled: 0, handled: marked ? 1 : 0 };
      }
      return {
        canceled: tracker.cancelByActivity({
          conversationKey: parentConvKey,
          targetMessageId: event.channel.id,
          scope: config.reactionCancelScope,
        }),
        handled: 0,
      };
    }

    // 親チャンネル ID が未登録でも、保留メッセージ群に threadId と一致する起点メッセージがあれば保険処理
    if (config.deliverHandled) {
      const marked = tracker.markActivityHandledByTargetMessageId({
        targetMessageId: event.channel.id,
        type: 'owner_replied',
        signal: 'owner_thread_reply',
        scope: config.reactionCancelScope,
        atMs,
      });
      return { canceled: 0, handled: marked };
    }
    return {
      canceled: tracker.cancelByTargetMessageId(event.channel.id, config.reactionCancelScope),
      handled: 0,
    };
  }

  function ingestParsedBatch(input: {
    rawEvents: readonly unknown[];
    rawDeletions: readonly unknown[];
    rawActivities: readonly unknown[];
    rawCoverage: readonly unknown[];
    rawSessions: readonly unknown[];
    rawDirectory: unknown;
    rawSelfRoles: readonly unknown[];
    rawMemberRoles: readonly unknown[];
  }): IngestSummary {
    const summary: IngestSummary = {
      accepted: 0,
      forwarded: 0,
      canceled: 0,
      canceledByActivity: 0,
      canceledByPeer: 0,
      handledByOwner: 0,
      handledByActivity: 0,
      handledByPeer: 0,
      activitiesAccepted: 0,
      storedOnly: 0,
      duplicates: 0,
      deletionsApplied: 0,
      coverageUpdated: 0,
      sessionsUpdated: 0,
      directoryUpdated: 0,
      selfRolesUpdated: 0,
      memberRolesUpdated: 0,
      rejected: 0,
      errors: [],
    };

    const validEvents: NormalizedMessageEvent[] = [];
    for (const raw of input.rawEvents) {
      const parsed = parseNormalizedMessageEvent(raw);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validEvents.push(parsed.value);
    }

    const validDeletions: NormalizedMessageDeleteEvent[] = [];
    for (const rawDel of input.rawDeletions) {
      const parsed = parseNormalizedMessageDeleteEvent(rawDel);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validDeletions.push(parsed.value);
    }

    const validSelfActivities: NormalizedActivityEvent[] = [];
    const peerThreadActivities: NormalizedActivityEvent[] = [];
    for (const rawAct of input.rawActivities) {
      const parsed = parseNormalizedActivityEvent(rawAct);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      if (resolveActivityIsSelf(parsed.value)) {
        validSelfActivities.push(parsed.value);
      } else if (
        parsed.value.activityType === 'thread_create' &&
        parsed.value.guildId &&
        parsed.value.actorId
      ) {
        // 他メンバーの新規スレッド作成はメモリ内ロール照合のみに使い、SQLite・ログには一切保存せず即破棄する
        peerThreadActivities.push(parsed.value);
      }
    }

    const validCoverage: CoverageObservation[] = [];
    for (const rawObs of input.rawCoverage) {
      const parsed = parseCoverageObservation(rawObs);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validCoverage.push(parsed.value);
    }

    const validSessions: OnlineSessionEvent[] = [];
    for (const rawSess of input.rawSessions) {
      const parsed = parseOnlineSessionEvent(rawSess);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validSessions.push(parsed.value);
    }

    let validDirectory: DirectoryUpdatePayload | undefined;
    if (input.rawDirectory !== undefined && input.rawDirectory !== null) {
      const parsedDir = parseDirectoryUpdate(input.rawDirectory);
      if (parsedDir.ok) {
        validDirectory = parsedDir.value;
      } else {
        summary.rejected += 1;
        summary.errors.push(parsedDir.error);
      }
    }

    const validSelfRoles: SelfRoleUpdateEvent[] = [];
    for (const rawSr of input.rawSelfRoles) {
      const parsed = parseSelfRoleUpdateEvent(rawSr);
      if (!parsed.ok) {
        summary.rejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validSelfRoles.push(parsed.value);
    }

    const validMemberRoles: MemberRoleUpdateEvent[] = [];
    for (const rawMr of input.rawMemberRoles) {
      const parsed = parseMemberRoleUpdateEvent(rawMr);
      if (!parsed.ok) {
        summary.rejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      if (config.filter.selfUserIds.includes(parsed.value.userId)) {
        validSelfRoles.push({
          platform: parsed.value.platform,
          guildId: parsed.value.guildId,
          roleIds: parsed.value.roleIds,
          source: 'guild-member-update',
          updatedAt: parsed.value.updatedAt,
        });
      } else {
        validMemberRoles.push(parsed.value);
      }
    }

    // 第三者の GUILD_MEMBER_UPDATE は揮発キャッシュのみ更新し、SQLite には絶対に保存しない
    for (const mr of validMemberRoles) {
      memberRoleCache.updateIfPresentOrRoom(mr.platform, mr.guildId, mr.userId, mr.roleIds, mr.isBot);
      summary.memberRolesUpdated += 1;
    }

    // 1. 単一トランザクションで SQLite へ原子格納（フィルタ非依存で全サーバー保存）
    if (
      validEvents.length > 0 ||
      validDeletions.length > 0 ||
      validCoverage.length > 0 ||
      validSessions.length > 0 ||
      validDirectory ||
      validSelfRoles.length > 0
    ) {
      const batchRes = store.ingestBatch({
        ...(validEvents.length > 0 ? { events: validEvents } : {}),
        ...(validDeletions.length > 0 ? { deletions: validDeletions } : {}),
        ...(validCoverage.length > 0 ? { coverageObservations: validCoverage } : {}),
        ...(validSessions.length > 0 ? { sessionEvents: validSessions } : {}),
        ...(validDirectory ? { directory: validDirectory } : {}),
        ...(validSelfRoles.length > 0 ? { selfRoles: validSelfRoles } : {}),
      });
      summary.deletionsApplied = batchRes.deletionsApplied;
      summary.coverageUpdated = batchRes.coverageUpdated;
      summary.sessionsUpdated = batchRes.sessionsUpdated;
      summary.directoryUpdated = batchRes.directoryUpdated;
      summary.selfRolesUpdated = batchRes.selfRolesUpdated;
      ingestStats.deletionsApplied += batchRes.deletionsApplied;
      ingestStats.coverageObservations += batchRes.coverageUpdated;
      ingestStats.sessionEvents += batchRes.sessionsUpdated;
    }

    // 非同期添付ダウンロードをキュー投入（SQLite 保存や HTTP 応答をブロックしない）
    if (validEvents.length > 0) {
      attachmentManager.enqueueFromEvents(validEvents);
    }

    // 自己所属ロールの最新マップ（SQLite 永続済み）をロードしてフィルタ評価に利用
    const selfRolesByGuild = store.getAllSelfGuildRoles('discord');
    const useV2Discord = isV2SourceActive('discord');
    const markV2PeerHandled = (conversationKey: string, detail: string) => {
      if (!useV2Discord) return;
      const nowMs = v2NowMs();
      const nowIso = new Date(nowMs).toISOString();
      for (const batch of v2OutboxRepo.findOpenBatchesByConversation(conversationKey)) {
        const win = DebounceWindow.restore(batch.windowState);
        win.markHandling('peer_handled', nowMs, detail);
        const nextState = win.snapshot();
        v2OutboxRepo.saveBatch({
          ...batch,
          status: nextState.status === 'canceled' ? 'canceled' : batch.status,
          handlingStatus: nextState.handlingStatus,
          windowState: nextState,
          dueAt: new Date(nextState.dueAtMs).toISOString(),
          updatedAt: nowIso,
        });
      }
    };

    // 2. フィルタ判定（揮発キャッシュ更新 → 同ロール他者キャンセル → DM / 個人宛て / ロール宛て / allowedChannels）
    for (const event of validEvents) {
      summary.accepted += 1;
      ingestStats.eventsReceived += 1;

      const isSelf = resolveIsSelf(event, config.filter.selfUserIds);
      const isRealtimeCreate = event.deliveryMode === 'realtime' && event.eventType === 'message_create';

      if (isRealtimeCreate && !isSelf && event.scope === 'guild' && event.guild?.id && event.message.authorId) {
        const guildId = event.guild.id;
        const authorId = event.message.authorId;

        if (event.message.authorIsBot) {
          if (Array.isArray(event.message.authorRoleIds)) {
            memberRoleCache.set(event.platform, guildId, authorId, event.message.authorRoleIds, true);
          }
        } else {
          if (Array.isArray(event.message.authorRoleIds)) {
            memberRoleCache.set(event.platform, guildId, authorId, event.message.authorRoleIds, false);
          }
          const cached = memberRoleCache.get(event.platform, guildId, authorId);
          const responderRoles = Array.isArray(event.message.authorRoleIds)
            ? event.message.authorRoleIds
            : cached && !cached.isBot
              ? cached.roleIds
              : [];

          if (responderRoles.length > 0) {
            let peerAffected = 0;
            const replyTargetId =
              event.message.referenceType === 'reply' ? event.message.replyTo?.messageId ?? null : null;
            const peerFn = config.deliverHandled
              ? tracker.markPeerHandledRoleMentions.bind(tracker)
              : tracker.cancelRoleMentionsByPeer.bind(tracker);
            const peerByTargetFn = config.deliverHandled
              ? tracker.markPeerHandledRoleMentionsByTargetMessageId.bind(tracker)
              : tracker.cancelRoleMentionsByTargetMessageId.bind(tracker);

            if (replyTargetId && tracker.hasPendingMessage(event.conversationKey, replyTargetId)) {
              peerAffected += peerFn({
                conversationKey: event.conversationKey,
                responderAuthorId: authorId,
                responderRoleIds: responderRoles,
                targetMessageId: replyTargetId,
                includeEarlierFromSameAuthor: true,
              });
            } else {
              peerAffected += peerFn({
                conversationKey: event.conversationKey,
                responderAuthorId: authorId,
                responderRoleIds: responderRoles,
                beforeSortKey: messageSortKey(event),
              });
            }

            const parentId = event.channel.parentId ?? store.getParentChannelId(event.conversationKey);
            if (parentId) {
              peerAffected += peerFn({
                conversationKey: `${event.platform}:channel:${parentId}`,
                responderAuthorId: authorId,
                responderRoleIds: responderRoles,
                targetMessageId: event.channel.id,
                includeEarlierFromSameAuthor: false,
              });
            } else {
              peerAffected += peerByTargetFn({
                responderAuthorId: authorId,
                responderRoleIds: responderRoles,
                targetMessageId: event.channel.id,
              });
            }

            if (peerAffected > 0) {
              markV2PeerHandled(event.conversationKey, `peer:${authorId}`);
              if (parentId) {
                markV2PeerHandled(`${event.platform}:channel:${parentId}`, `peer:${authorId}`);
              }
              if (config.deliverHandled) {
                summary.handledByPeer += peerAffected;
                ingestStats.handledByPeer += peerAffected;
                logger.info(
                  `同ロール他メンバーの対応を検知し peer_handled を記録しました (${peerAffected} 件, ${event.conversationKey})`,
                );
              } else {
                summary.canceled += peerAffected;
                summary.canceledByPeer += peerAffected;
                ingestStats.canceledByPeer += peerAffected;
                logger.info(
                  `同ロール他メンバーの対応を検知しロール宛て保留 ${peerAffected} 件をキャンセルしました (${event.conversationKey})`,
                );
              }
            }
          }
        }
      }

      const decision = evaluateMessageEvent(event, config.filter, { selfRolesByGuild });
      if (decision.action === 'cancel_pending') {
        if (config.deliverHandled) {
          const selfMarked = tracker.markOwnerReplied({
            conversationKey: event.conversationKey,
            signal: 'owner_reply',
          });
          const parentRes = handleParentThreadStarterIfAny(event);
          const totalHandled = (selfMarked ? 1 : 0) + parentRes.handled;
          summary.handledByOwner += totalHandled;
          ingestStats.eventsHandledByOwner += totalHandled;
          if (parentRes.handled > 0) {
            summary.handledByActivity += parentRes.handled;
            ingestStats.handledByActivity += parentRes.handled;
          }
          if (totalHandled > 0) {
            logger.info(`オーナー返信を検知し owner_replied を記録しました (${event.conversationKey})`);
          }
        } else {
          const selfCanceled = tracker.cancel(event.conversationKey);
          const parentRes = handleParentThreadStarterIfAny(event);
          const totalCanceled = selfCanceled + parentRes.canceled;
          summary.canceled += totalCanceled;
          ingestStats.eventsCanceledByOwner += totalCanceled;
          if (parentRes.canceled > 0) {
            summary.canceledByActivity += parentRes.canceled;
            ingestStats.canceledByActivity += parentRes.canceled;
          }
          if (totalCanceled > 0) {
            logger.info(`オーナー返信を検知し保留 ${totalCanceled} 件をキャンセルしました (${event.conversationKey})`);
          }
        }
      } else if (decision.action === 'forward' && decision.reason) {
        if (useV2Discord) {
          summary.forwarded += 1;
          ingestStats.eventsForwarded += 1;
        } else {
          const enq = tracker.enqueue(event, decision.reason, {
            matchedRoleIds: decision.matchedRoleIds,
            peerCancelable: decision.peerCancelable,
          });
          if (enq === 'added') {
            summary.forwarded += 1;
            ingestStats.eventsForwarded += 1;
          } else {
            summary.duplicates += 1;
          }
        }
      } else {
        summary.storedOnly += 1;
        ingestStats.eventsStoredOnly += 1;

        // REST backfill で取り込んだ自分返信（スマホ等でのオフライン返信同期）
        if (event.deliveryMode === 'backfill' && isSelf) {
          const selfSk = messageSortKey(event);
          if (config.deliverHandled) {
            const bfMarked = tracker.markOwnerReplied({
              conversationKey: event.conversationKey,
              selfSortKey: selfSk,
              signal: 'owner_reply_backfill',
            });
            const parentRes = handleParentThreadStarterIfAny(event);
            const totalHandled = (bfMarked ? 1 : 0) + parentRes.handled;
            summary.handledByOwner += totalHandled;
            ingestStats.eventsHandledByOwner += totalHandled;
            if (parentRes.handled > 0) {
              summary.handledByActivity += parentRes.handled;
              ingestStats.handledByActivity += parentRes.handled;
            }
            if (totalHandled > 0) {
              logger.info(`REST 同期のオーナー返信により owner_replied を記録しました (${event.conversationKey})`);
            }
          } else {
            const bfCanceled = tracker.cancelIfOlderOrEqual(event.conversationKey, selfSk);
            const parentRes = handleParentThreadStarterIfAny(event);
            const totalCanceled = bfCanceled + parentRes.canceled;
            summary.canceled += totalCanceled;
            ingestStats.eventsCanceledByOwner += totalCanceled;
            if (parentRes.canceled > 0) {
              summary.canceledByActivity += parentRes.canceled;
              ingestStats.canceledByActivity += parentRes.canceled;
            }
            if (totalCanceled > 0) {
              logger.info(`REST 同期のオーナー返信により保留 ${totalCanceled} 件をキャンセルしました (${event.conversationKey})`);
            }
          }
        } else if (
          event.deliveryMode === 'backfill' &&
          event.eventType === 'history_message' &&
          !isSelf &&
          event.scope === 'guild' &&
          event.guild?.id &&
          event.message.authorId &&
          !event.message.authorIsBot
        ) {
          const cached = memberRoleCache.get(event.platform, event.guild.id, event.message.authorId);
          if (cached && !cached.isBot && cached.roleIds.length > 0) {
            const peerFn = config.deliverHandled
              ? tracker.markPeerHandledRoleMentions.bind(tracker)
              : tracker.cancelRoleMentionsByPeer.bind(tracker);
            let bfPeerAffected = peerFn({
              conversationKey: event.conversationKey,
              responderAuthorId: event.message.authorId,
              responderRoleIds: cached.roleIds,
              beforeSortKey: messageSortKey(event),
            });
            const parentId = event.channel.parentId ?? store.getParentChannelId(event.conversationKey);
            if (parentId) {
              bfPeerAffected += peerFn({
                conversationKey: `${event.platform}:channel:${parentId}`,
                responderAuthorId: event.message.authorId,
                responderRoleIds: cached.roleIds,
                targetMessageId: event.channel.id,
                includeEarlierFromSameAuthor: false,
              });
            }
            if (bfPeerAffected > 0) {
              if (config.deliverHandled) {
                summary.handledByPeer += bfPeerAffected;
                ingestStats.handledByPeer += bfPeerAffected;
                logger.info(
                  `REST 同期の同ロール他メンバー対応により peer_handled を記録しました (${bfPeerAffected} 件, ${event.conversationKey})`,
                );
              } else {
                summary.canceled += bfPeerAffected;
                summary.canceledByPeer += bfPeerAffected;
                ingestStats.canceledByPeer += bfPeerAffected;
                logger.info(
                  `REST 同期の同ロール他メンバー対応によりロール宛て保留 ${bfPeerAffected} 件をキャンセルしました (${event.conversationKey})`,
                );
              }
            }
          }
        }
      }
    }

    // 3. 自分の反応イベント（リアクション付与・メッセージ起点スレッド作成）を保存＆処理
    for (const act of validSelfActivities) {
      summary.activitiesAccepted += 1;
      ingestStats.activitiesAccepted += 1;
      store.recordOwnerActivity({
        platform: act.platform,
        conversationKey: act.conversationKey,
        targetMessageId: act.targetMessageId,
        activityType: act.activityType,
        occurredAt: act.occurredAt,
      });

      if (config.deliverHandled) {
        const marked = tracker.markActivityHandled({
          conversationKey: act.conversationKey,
          targetMessageId: act.targetMessageId,
          type: 'owner_reacted',
          signal: act.activityType,
          scope: config.reactionCancelScope,
        });
        if (marked) {
          summary.handledByOwner += 1;
          summary.handledByActivity += 1;
          ingestStats.eventsHandledByOwner += 1;
          ingestStats.handledByActivity += 1;
          logger.info(
            `オーナー反応 (${act.activityType}) を検知し owner_reacted を記録しました (${act.conversationKey})`,
          );
        }
      } else {
        const canceled = tracker.cancelByActivity({
          conversationKey: act.conversationKey,
          targetMessageId: act.targetMessageId,
          scope: config.reactionCancelScope,
        });
        if (canceled > 0) {
          summary.canceled += canceled;
          summary.canceledByActivity += canceled;
          ingestStats.eventsCanceledByOwner += canceled;
          ingestStats.canceledByActivity += canceled;
          logger.info(
            `オーナー反応 (${act.activityType}) を検知し保留 ${canceled} 件をキャンセルしました (${act.conversationKey})`,
          );
        }
      }
    }

    // 3b. 他メンバーの新規スレッド作成（揮発キャッシュヒット時のみロール宛て保留処理・非永続）
    for (const act of peerThreadActivities) {
      if (!act.guildId || !act.actorId) continue;
      const cached = memberRoleCache.get(act.platform, act.guildId, act.actorId);
      if (!cached || cached.isBot || cached.roleIds.length === 0) continue;
      if (config.deliverHandled) {
        const matched = tracker.markPeerHandledRoleMentions({
          conversationKey: act.conversationKey,
          responderAuthorId: act.actorId,
          responderRoleIds: cached.roleIds,
          targetMessageId: act.targetMessageId,
          includeEarlierFromSameAuthor: false,
        });
        if (matched > 0) {
          summary.handledByPeer += matched;
          ingestStats.handledByPeer += matched;
          logger.info(
            `同ロール他メンバーのスレッド作成を検知し peer_handled を記録しました (${matched} 件, ${act.conversationKey})`,
          );
        }
      } else {
        const canceled = tracker.cancelRoleMentionsByPeer({
          conversationKey: act.conversationKey,
          responderAuthorId: act.actorId,
          responderRoleIds: cached.roleIds,
          targetMessageId: act.targetMessageId,
          includeEarlierFromSameAuthor: false,
        });
        if (canceled > 0) {
          summary.canceled += canceled;
          summary.canceledByPeer += canceled;
          ingestStats.canceledByPeer += canceled;
          logger.info(
            `同ロール他メンバーのスレッド作成を検知しロール宛て保留 ${canceled} 件をキャンセルしました (${act.conversationKey})`,
          );
        }
      }
    }

    // 4. 待機中のメッセージが送信者により削除された場合は保留バッチから除外
    for (const del of validDeletions) {
      const removed = tracker.removeMessages(del.conversationKey, del.messageIds);
      if (removed > 0) {
        logger.info(`削除イベントにより保留バッチから ${removed} 件を除外しました (${del.conversationKey})`);
      }
    }

    // 5. v2 Control Plane へ CanonicalEnvelope を非同期供給（ルーティングテーブル未設定時は store_only）
    if (validEvents.length > 0 || validSelfActivities.length > 0) {
      const v2Envelopes = v2DiscordAdapter.normalizePushEvent({
        events: validEvents,
        activities: validSelfActivities,
      });
      if (v2Envelopes.length > 0) {
        const ingestPromise = (async () => {
          for (const env of v2Envelopes) {
            try {
              await v2IngestUseCase.execute(env);
            } catch (err) {
              logger.warn('v2 Discord envelope ingest failed', err);
            }
          }
        })().finally(() => {
          pendingV2Ingests.delete(ingestPromise);
        });
        pendingV2Ingests.add(ingestPromise);
      }
    }

    return summary;
  }

  function ingestRawEvents(rawItems: readonly unknown[]): IngestSummary {
    return ingestParsedBatch({
      rawEvents: rawItems,
      rawDeletions: [],
      rawActivities: [],
      rawCoverage: [],
      rawSessions: [],
      rawDirectory: undefined,
      rawSelfRoles: [],
      rawMemberRoles: [],
    });
  }

  function ingestRawBody(rawBody: unknown): IngestSummary {
    if (Array.isArray(rawBody)) {
      return ingestRawEvents(rawBody);
    }
    if (rawBody && typeof rawBody === 'object') {
      const obj = rawBody as Record<string, unknown>;
      const isEnvelope =
        Array.isArray(obj.events) ||
        Array.isArray(obj.deletions) ||
        Array.isArray(obj.activities) ||
        Array.isArray(obj.coverageObservations) ||
        Array.isArray(obj.sessionEvents) ||
        Array.isArray(obj.selfRoles) ||
        Array.isArray(obj.memberRoles) ||
        obj.directory !== undefined;

      if (isEnvelope) {
        return ingestParsedBatch({
          rawEvents: Array.isArray(obj.events) ? obj.events : [],
          rawDeletions: Array.isArray(obj.deletions) ? obj.deletions : [],
          rawActivities: Array.isArray(obj.activities) ? obj.activities : [],
          rawCoverage: Array.isArray(obj.coverageObservations) ? obj.coverageObservations : [],
          rawSessions: Array.isArray(obj.sessionEvents) ? obj.sessionEvents : [],
          rawDirectory: obj.directory,
          rawSelfRoles: Array.isArray(obj.selfRoles) ? obj.selfRoles : [],
          rawMemberRoles: Array.isArray(obj.memberRoles) ? obj.memberRoles : [],
        });
      }
    }
    return ingestRawEvents([rawBody]);
  }

  function getV2PollerLiveStats(
    source: 'google_chat' | 'gmail' | 'cle',
    pendingCountsBySource: Record<string, number>,
  ) {
    const runtime = v2PollingScheduler.getSnapshotSync(source)[0] ?? null;
    const adapterHealthRaw = v2ManifestRegistry.getAdapter(source)?.getHealth();
    const adapterHealth =
      adapterHealthRaw && !(adapterHealthRaw instanceof Promise) ? adapterHealthRaw : null;
    const cursor = v2CursorRepo.getCursor(source);
    const metrics = v2TelemetryRepo.queryMetrics({ pipeline: source });
    let pollSuccessCount = 0;
    let pollErrorCount = 0;
    let deliveredCount = 0;
    for (const m of metrics) {
      if (m.metric === 'poll_success') pollSuccessCount += m.count;
      else if (m.metric === 'poll_error') pollErrorCount += m.count;
      else if (m.metric === 'delivered') deliveredCount += m.count;
    }
    const pendingCount = pendingCountsBySource[source] ?? 0;
    return {
      enabled: runtime?.enabled ?? false,
      running: runtime?.running ?? false,
      intervalMs: runtime?.intervalMs ?? 180_000,
      lastPollAt: cursor?.lastPolledAt ?? runtime?.lastPolledAt ?? adapterHealth?.lastPollAt ?? null,
      lastSuccessAt: cursor?.lastSuccessAt ?? null,
      nextPollAt: runtime?.nextPollAt ?? null,
      pollCycles: pollSuccessCount + pollErrorCount,
      pollSuccessCount,
      errors: pollErrorCount,
      consecutiveFailures: cursor?.consecutiveFailures ?? runtime?.consecutiveFailures ?? 0,
      lastError: cursor?.lastError ?? runtime?.lastError ?? adapterHealth?.lastError ?? null,
      dispatchedBatches: deliveredCount,
      pendingCount,
      authStatus: runtime?.authStatus ?? 'unknown',
      healthDetail: adapterHealth?.detail ?? runtime?.healthDetail ?? null,
      cursor: cursor?.cursor ?? null,
    };
  }

  function getStats(): Record<string, unknown> {
    const historyStats = store.getStats();
    const pendingCountsBySource = v2OutboxRepo.countBatchesByStatusGroupedBySource('pending');
    const v2GoogleChatStats = getV2PollerLiveStats('google_chat', pendingCountsBySource);
    const v2GmailStats = getV2PollerLiveStats('gmail', pendingCountsBySource);
    const v2CleStats = getV2PollerLiveStats('cle', pendingCountsBySource);
    const googleChatV2Active = isV2SourceActive('google_chat');
    const gmailV2Active = isV2SourceActive('gmail');
    const cleV2Active = isV2SourceActive('cle');

    const baseGoogleChatPoller = googleChatPoller
      ? googleChatPoller.getStats()
      : {
          enabled: false,
          intervalMs: gcPollerConfig?.intervalMs ?? 180_000,
          debounceMs: gcPollerConfig?.debounceMs ?? 1_800_000,
          maxWaitMs: gcPollerConfig?.maxWaitMs ?? 5_400_000,
          deliverHandled: gcPollerConfig?.deliverHandled ?? true,
          windowMs: gcPollerConfig?.windowMs ?? 7_200_000,
          pollCycles: 0,
          activeSpacesScanned: 0,
          dispatchedBatches: 0,
          dispatchedUnreplied: 0,
          dispatchedHandled: 0,
          flushedByMaxWait: 0,
          handledByOwnerReply: 0,
          handledByOwnerReaction: 0,
          skippedByOwnerReply: 0,
          skippedByOwnerReaction: 0,
          errors: 0,
          lastPollAt: null,
        };

    const baseGmailPoller = gmailPoller
      ? gmailPoller.getStats()
      : {
          enabled: false,
          authenticated: gmailPollerConfig ? existsSync(gmailPollerConfig.oauthTokenFile) : false,
          lastPollAt: null,
          pendingCount: 0,
          intervalMs: gmailPollerConfig?.intervalMs ?? 180_000,
          delayMinutes: gmailPollerConfig?.delayMinutes ?? 30,
          maxWaitMinutes: Math.round((gmailPollerConfig?.maxWaitMs ?? 5_400_000) / 60_000),
          deliverHandled: gmailPollerConfig?.deliverHandled ?? true,
          pollCycles: 0,
          messagesEvaluated: 0,
          dispatchedBatches: 0,
          dispatchedUnreplied: 0,
          dispatchedHandled: 0,
          flushedByMaxWait: 0,
          handledByOwnerReply: 0,
          handledByArchive: 0,
          skippedByNoiseFilter: 0,
          skippedByOwnerReply: 0,
          skippedByArchive: 0,
          skippedByRead: 0,
          errors: 0,
          historyId: null,
        };

    const baseCleStatus = cleSync
      ? cleSync.getStatus()
      : (() => {
          const cleDb = store.getCleStats();
          return {
            enabled: false,
            authState: 'ok',
            lastSyncAt: null,
            lastDailySyncAt: null,
            dailySyncTimeJst: cleConfig?.dailySyncTimeJst ?? '03:45',
            coursesCount: cleDb.coursesCount,
            activeCoursesCount: cleDb.activeCoursesCount,
            assignmentsCount: cleDb.assignmentsCount,
            unsubmittedAssignmentsCount: cleDb.unsubmittedAssignmentsCount,
            globalCooldownRemainingSec: 0,
            syncing: false,
            queuedWebhookCourses: 0,
          };
        })();

    return {
      uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      ingest: { ...ingestStats },
      tracker: tracker.getStats(),
      history: historyStats,
      filterSummary: {
        mentionGuildMode: config.filter.mentionGuildMode,
        allowedGuildCount: config.filter.allowedGuildIds.length,
        includeRoleMentions: config.filter.includeRoleMentions,
        roleMentionPeerCancel: config.filter.roleMentionPeerCancel,
        includeEveryoneMentions: config.filter.includeEveryoneMentions,
        ignoreBots: config.filter.ignoreBots,
        includeGroupDms: config.filter.includeGroupDms,
        unrepliedDelayMs: config.unrepliedDelayMs,
        maxWaitMs: config.unrepliedMaxWaitMs,
        reactionCancelScope: config.reactionCancelScope,
        deliverHandled: config.deliverHandled,
      },
      storage: {
        engine: 'sqlite',
        walMode: historyStats.walMode,
        dbConfigured: config.dbFile !== null,
        retentionDays: config.dbRetentionDays,
      },
      onlineSessionActive: historyStats.onlineSessionActive,
      attachments: attachmentManager.getStats(),
      webhook: {
        configured: config.orcaWebhookUrl.length > 0 && !config.dryRun,
        signed: config.orcaWebhookSecret.length > 0,
        dryRun: config.dryRun || config.orcaWebhookUrl.length === 0,
        delivered: webhookDelivered,
        failed: webhookFailed,
      },
      googleChatWebhook: googleChatWebhook
        ? googleChatWebhook.getStats()
        : {
            enabled: false,
            host: gcConfig?.host ?? '127.0.0.1',
            port: gcConfig?.port ?? 48732,
            pendingCount: 0,
            precheckEnabled: Boolean(gcConfig?.precheckEnabled),
            cancelledByOwnerReply: 0,
            cancelledByOwnerReaction: 0,
            precheckErrors: 0,
            pingEnabled: false,
            pingRequests: 0,
            pingFetchedMessages: 0,
            pingEnqueuedMessages: 0,
            pingErrors: 0,
          },
      remoteMcp: remoteMcp
        ? remoteMcp.getStats()
        : {
            enabled: false,
            host: remoteMcpConfig?.host ?? '127.0.0.1',
            port: remoteMcpConfig?.port ?? 48733,
            authMode: remoteMcpConfig?.authMode ?? 'cloudflare_access',
            totalRequests: 0,
            authRejected: 0,
            rateLimited: 0,
            toolCalls: 0,
            toolErrors: 0,
          },
      googleChatPoller: googleChatV2Active
        ? {
            ...baseGoogleChatPoller,
            mode: 'v2',
            enabled: v2GoogleChatStats.enabled,
            intervalMs: v2GoogleChatStats.intervalMs,
            pollCycles: v2GoogleChatStats.pollCycles,
            dispatchedBatches: v2GoogleChatStats.dispatchedBatches,
            pendingCount: v2GoogleChatStats.pendingCount,
            errors: v2GoogleChatStats.errors,
            lastPollAt: v2GoogleChatStats.lastPollAt,
            lastSuccessAt: v2GoogleChatStats.lastSuccessAt,
            nextPollAt: v2GoogleChatStats.nextPollAt,
            lastError: v2GoogleChatStats.lastError,
          }
        : baseGoogleChatPoller,
      gmailPoller: gmailV2Active
        ? {
            ...baseGmailPoller,
            mode: 'v2',
            enabled: v2GmailStats.enabled,
            authenticated: Boolean(
              v2GmailOAuth && (gmailPollerConfig ? existsSync(gmailPollerConfig.oauthTokenFile) : true),
            ),
            lastPollAt: v2GmailStats.lastPollAt,
            lastSuccessAt: v2GmailStats.lastSuccessAt,
            nextPollAt: v2GmailStats.nextPollAt,
            pendingCount: v2GmailStats.pendingCount,
            intervalMs: v2GmailStats.intervalMs,
            pollCycles: v2GmailStats.pollCycles,
            dispatchedBatches: v2GmailStats.dispatchedBatches,
            errors: v2GmailStats.errors,
            lastError: v2GmailStats.lastError,
            historyId:
              typeof v2GmailStats.cursor?.historyId === 'string'
                ? v2GmailStats.cursor.historyId
                : baseGmailPoller.historyId,
          }
        : baseGmailPoller,
      cle: cleV2Active
        ? {
            ...baseCleStatus,
            mode: 'v2',
            v2Poller: {
              enabled: v2CleStats.enabled,
              lastPollAt: v2CleStats.lastPollAt,
              lastSuccessAt: v2CleStats.lastSuccessAt,
              nextPollAt: v2CleStats.nextPollAt,
              pollCycles: v2CleStats.pollCycles,
              dispatchedBatches: v2CleStats.dispatchedBatches,
              pendingCount: v2CleStats.pendingCount,
              errors: v2CleStats.errors,
              lastError: v2CleStats.lastError,
              syncRequestedCount:
                typeof v2CleStats.healthDetail?.syncRequestedCount === 'number'
                  ? v2CleStats.healthDetail.syncRequestedCount
                  : 0,
            },
          }
        : baseCleStatus,
      v2Pollers: {
        google_chat: {
          active: googleChatV2Active,
          enabled: v2GoogleChatStats.enabled,
          lastPollAt: v2GoogleChatStats.lastPollAt,
          lastSuccessAt: v2GoogleChatStats.lastSuccessAt,
          nextPollAt: v2GoogleChatStats.nextPollAt,
          pollCycles: v2GoogleChatStats.pollCycles,
          dispatchedBatches: v2GoogleChatStats.dispatchedBatches,
          pendingCount: v2GoogleChatStats.pendingCount,
          errors: v2GoogleChatStats.errors,
        },
        gmail: {
          active: gmailV2Active,
          enabled: v2GmailStats.enabled,
          lastPollAt: v2GmailStats.lastPollAt,
          lastSuccessAt: v2GmailStats.lastSuccessAt,
          nextPollAt: v2GmailStats.nextPollAt,
          pollCycles: v2GmailStats.pollCycles,
          dispatchedBatches: v2GmailStats.dispatchedBatches,
          pendingCount: v2GmailStats.pendingCount,
          errors: v2GmailStats.errors,
          historyId:
            typeof v2GmailStats.cursor?.historyId === 'string'
              ? v2GmailStats.cursor.historyId
              : null,
        },
        cle: {
          active: cleV2Active,
          enabled: v2CleStats.enabled,
          lastPollAt: v2CleStats.lastPollAt,
          lastSuccessAt: v2CleStats.lastSuccessAt,
          nextPollAt: v2CleStats.nextPollAt,
          pollCycles: v2CleStats.pollCycles,
          dispatchedBatches: v2CleStats.dispatchedBatches,
          pendingCount: v2CleStats.pendingCount,
          errors: v2CleStats.errors,
          syncRequestedCount:
            typeof v2CleStats.healthDetail?.syncRequestedCount === 'number'
              ? v2CleStats.healthDetail.syncRequestedCount
              : 0,
        },
      },
    };
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (!v2Security.validateHost(req)) {
          sendJson(res, 403, { ok: false, error: 'forbidden_host' });
          return;
        }

        const method = req.method ?? 'GET';
        const url = new URL(req.url ?? '/', `http://${config.host}:${boundPort || config.port}`);

        const v2Handled = await v2Router.handleRequest(req, res, url);
        if (v2Handled) {
          return;
        }

        const spaHandled = v2StaticSpaHandler.handleRequest(req, res, url);
        if (spaHandled) {
          return;
        }

        const authStatus = verifyBearerToken(req.headers.authorization, config.bridgeToken);

        // GET /v1/health: 稼働確認（トークン付きなら認証検証も同時に実施）
        if (method === 'GET' && url.pathname === '/v1/health') {
          if (authStatus === 'invalid') {
            sendJson(res, 401, { ok: false, error: 'unauthorized' });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            service: 'orca-social-bridge',
            version: BRIDGE_VERSION,
            auth: authStatus,
            stats: getStats(),
          });
          return;
        }

        // 以下はすべて Bearer 認証必須
        if (authStatus !== 'ok') {
          sendJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }

        if (method === 'POST' && url.pathname === '/v1/events') {
          const parsedBody = await readJsonBody(req);
          if (!parsedBody.ok) {
            sendJson(res, parsedBody.status, { ok: false, error: parsedBody.error });
            return;
          }

          const summary = ingestRawBody(parsedBody.value);
          if (pendingV2Ingests.size > 0) {
            await Promise.allSettled([...pendingV2Ingests]);
          }
          const totalAcceptedAnything =
            summary.accepted +
            summary.activitiesAccepted +
            summary.deletionsApplied +
            summary.coverageUpdated +
            summary.sessionsUpdated +
            summary.directoryUpdated +
            summary.selfRolesUpdated +
            summary.memberRolesUpdated;

          if (totalAcceptedAnything === 0 && summary.rejected > 0) {
            sendJson(res, 400, { ok: false, error: summary.errors[0] ?? '不正なイベントです', ...summary });
            return;
          }

          sendJson(res, 202, { ok: true, ...summary });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/conversations') {
          const platform = url.searchParams.get('platform') ?? undefined;
          const scopeRaw = url.searchParams.get('scope');
          const scope =
            scopeRaw && ['dm', 'guild', 'group', 'unknown'].includes(scopeRaw)
              ? (scopeRaw as ConversationScope)
              : undefined;
          const query = url.searchParams.get('q') ?? undefined;
          const limitRaw = Number(url.searchParams.get('limit') ?? '50');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 50;

          const conversations = store.listConversations({ platform, scope, query, limit });
          sendJson(res, 200, { ok: true, count: conversations.length, conversations });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/conversations/active') {
          const scopeRaw = url.searchParams.get('scope');
          const scope =
            scopeRaw && ['dm', 'guild', 'group', 'unknown'].includes(scopeRaw)
              ? (scopeRaw as ConversationScope)
              : undefined;
          const limitRaw = Number(url.searchParams.get('limit') ?? '50');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 50;
          try {
            const activeResult = store.listActiveConversations({
              after: url.searchParams.get('after') ?? undefined,
              before: url.searchParams.get('before') ?? undefined,
              platform: url.searchParams.get('platform') ?? undefined,
              scope,
              guildId: url.searchParams.get('guildId') ?? undefined,
              guildName: url.searchParams.get('guildName') ?? undefined,
              limit,
            });
            sendJson(res, 200, { ok: true, ...activeResult });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: (err as Error).message });
          }
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/spaces') {
          const platform = url.searchParams.get('platform') ?? undefined;
          const query = url.searchParams.get('q') ?? undefined;
          const spaces = store.listSpaces({
            platform,
            query,
            allowedGuildIds: config.filter.allowedGuildIds,
            mentionGuildMode: config.filter.mentionGuildMode,
          });
          sendJson(res, 200, { ok: true, count: spaces.length, spaces });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/roles') {
          const guildId = (url.searchParams.get('guildId') ?? '').trim();
          const platform = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          if (!guildId) {
            sendJson(res, 400, { ok: false, error: 'guildId クエリパラメータが必須です' });
            return;
          }
          const observedSelf = store.getSelfGuildRoles(platform, guildId);
          const selfRoleIds = observedSelf ?? [];
          const selfSet = new Set(selfRoleIds);
          const excludeSet = new Set(config.filter.excludeRoleIds);
          const noPeerCancelSet = new Set(config.filter.noPeerCancelRoleIds);
          const catalog = store.listSpaceRoles(platform, guildId);
          const roles = catalog.map((r) => ({
            id: r.roleId,
            name: r.name,
            isSelfMember: selfSet.has(r.roleId),
            excluded: excludeSet.has(r.roleId),
            noPeerCancel: noPeerCancelSet.has(r.roleId),
            updatedAt: r.updatedAt,
          }));
          sendJson(res, 200, {
            ok: true,
            platform,
            guildId,
            observedSelfRoles: observedSelf !== null,
            selfRoleCount: selfRoleIds.length,
            selfRoleIds,
            roles,
          });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/config/filters') {
          sendJson(res, 200, buildFiltersConfigPayload());
          return;
        }

        if (method === 'PUT' && url.pathname === '/v1/config/filters') {
          const parsedBody = await readJsonBody(req);
          if (!parsedBody.ok) {
            sendJson(res, parsedBody.status, { ok: false, error: parsedBody.error });
            return;
          }

          let candidate: unknown = parsedBody.value;
          if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
            const obj = candidate as Record<string, unknown>;
            if ('config' in obj && Object.keys(obj).length === 1) {
              candidate = obj.config;
            }
          }

          let parsedFilters: ParsedFiltersFile;
          let normalizedRaw: FiltersFileSchema;
          try {
            parsedFilters = parseFiltersObject(candidate);
            normalizedRaw = sanitizeFiltersFileSchema(candidate);
          } catch (err) {
            const secrets = [config.bridgeToken, config.orcaWebhookUrl, ...secretRedactions].filter(
              (s) => s.length > 0,
            );
            const rawMsg = err instanceof Error ? err.message : 'filters 設定の検証に失敗しました';
            sendJson(res, 400, { ok: false, error: maskSecretsInText(rawMsg, secrets) });
            return;
          }

          const nextFilter = mergeFilterConfig(parsedFilters.filter, envFilterOverrides);
          const nextTiming = mergeTimingConfig(parsedFilters.timing, envTimingOverrides);

          mkdirSync(dirname(filtersTargetPath), { recursive: true });
          const tmpPath = `${filtersTargetPath}.${process.pid}.${Date.now()}.tmp`;
          try {
            writeFileSync(tmpPath, `${JSON.stringify(normalizedRaw, null, 2)}\n`, 'utf8');
            renameSync(tmpPath, filtersTargetPath);
          } catch (err) {
            try {
              if (existsSync(tmpPath)) unlinkSync(tmpPath);
            } catch {
              // 一時ファイル削除失敗は無視
            }
            throw err;
          }

          config.filter = nextFilter;
          config.unrepliedDelayMs = nextTiming.unrepliedDelayMs;
          config.unrepliedMaxWaitMs = nextTiming.maxWaitMs;
          config.debounceMs = nextTiming.unrepliedDelayMs;
          config.maxWaitMs = nextTiming.maxWaitMs;
          config.pendingMaxAgeMs = nextTiming.pendingMaxAgeMs;
          config.startupGraceMs = nextTiming.startupGraceMs;
          config.reactionCancelScope = nextTiming.reactionCancelScope;
          config.deliverHandled = nextTiming.deliverHandled;
          config.timingOverrides = nextTiming.overrides ?? {};
          config.filtersFilePath = filtersTargetPath;
          config.rawFilters = normalizedRaw;

          tracker.updateTimingConfig({
            unrepliedDelayMs: nextTiming.unrepliedDelayMs,
            maxWaitMs: nextTiming.maxWaitMs,
            pendingMaxAgeMs: nextTiming.pendingMaxAgeMs,
            startupGraceMs: nextTiming.startupGraceMs,
            reactionCancelScope: nextTiming.reactionCancelScope,
            deliverHandled: nextTiming.deliverHandled,
          });

          const resolveSetting = <T>(
            envVal: T | undefined,
            nextFileVal: T | undefined,
            prevFileVal: T | undefined,
            currentVal: T,
            defaultVal: T,
          ): T => {
            if (envVal !== undefined) return envVal;
            if (nextFileVal !== undefined) return nextFileVal;
            return prevFileVal !== undefined ? defaultVal : currentVal;
          };

          const nextAttachmentAutoDownload = resolveSetting(
            envAttachmentOverrides.autoDownload,
            parsedFilters.attachments?.autoDownload,
            currentRawFilters.attachments?.autoDownload,
            config.attachmentAutoDownload,
            true,
          );
          const nextAttachmentMaxBytes = resolveSetting(
            envAttachmentOverrides.maxBytes,
            parsedFilters.attachments?.maxBytes,
            currentRawFilters.attachments?.maxBytes,
            config.attachmentMaxBytes,
            25 * 1024 * 1024,
          );
          const nextAttachmentRetentionDays = resolveSetting(
            envAttachmentOverrides.retentionDays,
            parsedFilters.attachments?.retentionDays,
            currentRawFilters.attachments?.retentionDays,
            config.attachmentRetentionDays,
            90,
          );
          const nextAttachmentMaxTotalBytes = resolveSetting(
            envAttachmentOverrides.maxTotalBytes,
            parsedFilters.attachments?.maxTotalBytes,
            currentRawFilters.attachments?.maxTotalBytes,
            config.attachmentMaxTotalBytes,
            5 * 1024 * 1024 * 1024,
          );

          config.attachmentAutoDownload = nextAttachmentAutoDownload;
          config.attachmentMaxBytes = nextAttachmentMaxBytes;
          config.attachmentRetentionDays = nextAttachmentRetentionDays;
          config.attachmentMaxTotalBytes = nextAttachmentMaxTotalBytes;

          attachmentManager.updateConfig({
            filter: nextFilter,
            enabled: nextAttachmentAutoDownload,
            maxBytes: nextAttachmentMaxBytes,
            retentionDays: nextAttachmentRetentionDays,
            maxTotalBytes: nextAttachmentMaxTotalBytes,
          });

          currentRawFilters = normalizedRaw;
          filtersFileExists = true;

          logger.info(
            `filters 設定を保存しホットリロードしました (mentionGuildMode=${config.filter.mentionGuildMode}, allowedGuilds=${config.filter.allowedGuildIds.length}, allowedChannels=${config.filter.allowedChannelIds.length}, unrepliedDelayMs=${config.unrepliedDelayMs})`,
          );

          sendJson(res, 200, buildFiltersConfigPayload());
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/pending') {
          const nowMs = deps.clock ? deps.clock.now() : Date.now();
          const pending = tracker.snapshot().map((g) => {
            const matchedRoleIds: string[] = [];
            let roleMentionCount = 0;
            for (const m of g.messages) {
              const meta = g.itemMeta?.[m.message.id];
              if (meta?.reason === 'role_mention') {
                roleMentionCount += 1;
              }
              if (meta?.matchedRoleIds) {
                for (const rid of meta.matchedRoleIds) {
                  if (!matchedRoleIds.includes(rid)) matchedRoleIds.push(rid);
                }
              }
            }
            const handling = resolveWebhookHandlingMeta(g.handling);
            return {
              conversationKey: g.conversationKey,
              platform: g.platform,
              scope: g.scope,
              reason: g.reason,
              handlingStatus: handling.status,
              handling,
              guild: g.guild,
              channel: g.channel,
              messageCount: g.messages.length,
              roleMentionCount,
              matchedRoleIds,
              firstQueuedAt: new Date(g.firstSeenAt).toISOString(),
              lastMessageAt: new Date(g.lastSeenAt).toISOString(),
              dueAt: new Date(g.deadline).toISOString(),
              ...(g.maxDeadline !== null ? { maxDueAt: new Date(g.maxDeadline).toISOString() } : {}),
              remainingMs: Math.max(0, g.deadline - nowMs),
              restoredAfterRestart: Boolean(g.restoredAfterRestart),
            };
          });
          sendJson(res, 200, { ok: true, count: pending.length, pending });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/messages') {
          const rawConvKey = (url.searchParams.get('conversationKey') ?? '').trim();
          const rawChannelId = (url.searchParams.get('channelId') ?? '').trim();
          const platformHint = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          const conversationKey = rawConvKey || (rawChannelId ? `${platformHint}:channel:${rawChannelId}` : '');
          if (!conversationKey) {
            sendJson(res, 400, { ok: false, error: 'conversationKey または channelId クエリパラメータが必須です' });
            return;
          }

          const messageId = (url.searchParams.get('messageId') ?? '').trim();
          const includeDeleted = parseOptionalBoolParam(url.searchParams.get('includeDeleted'));

          if (messageId) {
            const before = Number(url.searchParams.get('before') ?? '10');
            const after = Number(url.searchParams.get('after') ?? '10');
            const resolveReferences = parseOptionalBoolParam(url.searchParams.get('resolveReferences')) ?? true;
            const guildIdHint = (url.searchParams.get('guildId') ?? '').trim() || null;
            const ctx = store.getMessageContext(conversationKey, messageId, {
              before: Number.isFinite(before) ? Math.floor(before) : 10,
              after: Number.isFinite(after) ? Math.floor(after) : 10,
              includeDeleted: includeDeleted ?? true,
              resolveReferences,
              guildIdHint,
              platformHint,
            });
            sendJson(res, 200, { ok: true, ...ctx });
            return;
          }

          const limitRaw = Number(url.searchParams.get('limit') ?? '20');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 20;
          const beforeMessageId = (url.searchParams.get('beforeMessageId') ?? '').trim() || undefined;
          const recent = store.getRecentMessagesWithCoverage(conversationKey, {
            limit,
            beforeMessageId,
            includeDeleted: includeDeleted ?? true,
          });
          sendJson(res, 200, {
            ok: true,
            conversationKey,
            count: recent.messages.length,
            messages: recent.messages,
            coverage: recent.coverage,
          });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/messages/range') {
          const rawConvKey = (url.searchParams.get('conversationKey') ?? '').trim();
          const rawChannelId = (url.searchParams.get('channelId') ?? '').trim();
          const platformHint = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          const conversationKey = rawConvKey || (rawChannelId ? `${platformHint}:channel:${rawChannelId}` : '');
          const after = (url.searchParams.get('after') ?? '').trim();
          if (!conversationKey || !after) {
            sendJson(res, 400, { ok: false, error: 'conversationKey と after クエリパラメータが必須です' });
            return;
          }
          const limitRaw = Number(url.searchParams.get('limit') ?? '100');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 100;
          try {
            const rangeResult = store.getMessagesInRange({
              conversationKey,
              after,
              before: url.searchParams.get('before') ?? undefined,
              afterMessageId: url.searchParams.get('afterMessageId') ?? undefined,
              limit,
              includeDeleted: parseOptionalBoolParam(url.searchParams.get('includeDeleted')) ?? false,
            });
            sendJson(res, 200, { ok: true, ...rangeResult });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: (err as Error).message });
          }
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/search') {
          const scopeRaw = url.searchParams.get('scope');
          const scope =
            scopeRaw && ['dm', 'guild', 'group', 'unknown'].includes(scopeRaw)
              ? (scopeRaw as ConversationScope)
              : undefined;
          const sortRaw = url.searchParams.get('sort');
          const sort: SearchSortOrder =
            sortRaw === 'oldest' || sortRaw === 'relevance' || sortRaw === 'hybrid' || sortRaw === 'newest'
              ? sortRaw
              : 'newest';
          const limitRaw = Number(url.searchParams.get('limit') ?? '20');
          const offsetRaw = Number(url.searchParams.get('offset') ?? '0');

          try {
            const result = store.searchMessages({
              query: url.searchParams.get('q') ?? undefined,
              platform: url.searchParams.get('platform') ?? undefined,
              scope,
              guildId: url.searchParams.get('guildId') ?? undefined,
              guildName: url.searchParams.get('guildName') ?? undefined,
              channelId: url.searchParams.get('channelId') ?? undefined,
              channelName: url.searchParams.get('channelName') ?? undefined,
              conversationKey: url.searchParams.get('conversationKey') ?? undefined,
              authorId: url.searchParams.get('authorId') ?? undefined,
              authorName: url.searchParams.get('authorName') ?? undefined,
              after: url.searchParams.get('after') ?? undefined,
              before: url.searchParams.get('before') ?? undefined,
              hasAttachments: parseOptionalBoolParam(url.searchParams.get('hasAttachments')),
              hasForwards: parseOptionalBoolParam(url.searchParams.get('hasForwards')),
              hasUrl: parseOptionalBoolParam(url.searchParams.get('hasUrl')),
              isArchived: parseOptionalBoolParam(url.searchParams.get('isArchived')),
              crawlPolicy: url.searchParams.get('crawlPolicy') ?? undefined,
              isSelf: parseOptionalBoolParam(url.searchParams.get('isSelf')),
              mentionsSelf: parseOptionalBoolParam(url.searchParams.get('mentionsSelf')),
              authorIsBot: parseOptionalBoolParam(url.searchParams.get('authorIsBot')),
              includeDeleted: parseOptionalBoolParam(url.searchParams.get('includeDeleted')) ?? false,
              includeTotalCount: parseOptionalBoolParam(url.searchParams.get('includeTotalCount')) ?? false,
              sort,
              limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 20,
              offset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0,
            });
            sendJson(res, 200, { ok: true, ...result });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: (err as Error).message });
          }
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/coverage') {
          const rawConvKey = (url.searchParams.get('conversationKey') ?? '').trim();
          const rawChannelId = (url.searchParams.get('channelId') ?? '').trim();
          const platform = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          const conversationKey = rawConvKey || (rawChannelId ? `${platform}:channel:${rawChannelId}` : '');
          if (!conversationKey) {
            sendJson(res, 400, { ok: false, error: 'conversationKey または channelId が必須です' });
            return;
          }
          const report = store.getChannelCoverage(conversationKey, {
            after: url.searchParams.get('after') ?? undefined,
            before: url.searchParams.get('before') ?? undefined,
          });
          sendJson(res, 200, { ok: true, ...report });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/coverage/summary') {
          const platform = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          const summary = store.getCoverageSummary({
            platform,
            includeExcluded: parseOptionalBoolParam(url.searchParams.get('includeExcluded')),
            includeInaccessible: parseOptionalBoolParam(url.searchParams.get('includeInaccessible')),
            includeNonText: parseOptionalBoolParam(url.searchParams.get('includeNonText')),
            q: url.searchParams.get('q') ?? undefined,
            allowedGuildIds: config.filter.allowedGuildIds,
            mentionGuildMode: config.filter.mentionGuildMode,
          });
          sendJson(res, 200, { ok: true, ...summary });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/coverage/space') {
          const spaceId = (url.searchParams.get('spaceId') ?? '').trim();
          if (!spaceId) {
            sendJson(res, 400, { ok: false, error: 'spaceId クエリパラメータが必須です' });
            return;
          }
          const platform = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          const statusRaw = (url.searchParams.get('status') ?? '').trim();
          const validStatuses = new Set<ChannelCoverageStatus>([
            'complete',
            'empty',
            'gapped',
            'partial',
            'unstarted',
            'excluded',
          ]);
          if (statusRaw && !validStatuses.has(statusRaw as ChannelCoverageStatus)) {
            sendJson(res, 400, { ok: false, error: `不正な status パラメータです: ${statusRaw}` });
            return;
          }
          const spaceReport = store.getSpaceCoverage({
            spaceId,
            platform,
            status: statusRaw ? (statusRaw as ChannelCoverageStatus) : undefined,
            q: url.searchParams.get('q') ?? undefined,
            includeExcluded: parseOptionalBoolParam(url.searchParams.get('includeExcluded')),
            includeInaccessible: parseOptionalBoolParam(url.searchParams.get('includeInaccessible')),
            includeNonText: parseOptionalBoolParam(url.searchParams.get('includeNonText')),
            allowedGuildIds: config.filter.allowedGuildIds,
            mentionGuildMode: config.filter.mentionGuildMode,
          });
          sendJson(res, 200, { ok: true, ...spaceReport });
          return;
        }

        if (method === 'PATCH' && url.pathname === '/v1/coverage/policy') {
          const parsedBody = await readJsonBody(req);
          if (!parsedBody.ok) {
            sendJson(res, parsedBody.status, { ok: false, error: parsedBody.error });
            return;
          }
          if (!parsedBody.value || typeof parsedBody.value !== 'object' || Array.isArray(parsedBody.value)) {
            sendJson(res, 400, { ok: false, error: 'リクエストボディは JSON オブジェクトである必要があります' });
            return;
          }
          const bodyObj = parsedBody.value as Record<string, unknown>;
          const targetType = bodyObj.targetType;
          const id = typeof bodyObj.id === 'string' ? bodyObj.id.trim() : '';
          const platform =
            typeof bodyObj.platform === 'string' && bodyObj.platform.trim().length > 0
              ? bodyObj.platform.trim()
              : 'discord';
          const policy = bodyObj.policy;

          if (targetType !== 'space' && targetType !== 'conversation') {
            sendJson(res, 400, { ok: false, error: "targetType は 'space' または 'conversation' が必須です" });
            return;
          }
          if (!id || id.length > 180) {
            sendJson(res, 400, { ok: false, error: 'id が不正です' });
            return;
          }
          if (policy !== 'default' && policy !== 'priority' && policy !== 'excluded') {
            sendJson(res, 400, { ok: false, error: "policy は 'default' | 'priority' | 'excluded' が必須です" });
            return;
          }

          if (targetType === 'space') {
            store.setSpaceCrawlPolicy(platform, id, policy as CrawlPolicy);
            sendJson(res, 200, { ok: true, targetType, id, platform, policy });
            return;
          }

          const convKey = id.includes(':') ? id : `${platform}:channel:${id}`;
          const updated = store.setConversationCrawlPolicy(convKey, policy as CrawlPolicy);
          if (!updated) {
            sendJson(res, 404, { ok: false, error: `対象の会話が見つかりません: ${convKey}` });
            return;
          }
          sendJson(res, 200, { ok: true, targetType, id: convKey, platform, policy });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/cle/status') {
          if (cleSync) {
            sendJson(res, 200, { ok: true, ...cleSync.getStatus() });
            return;
          }
          const cleDb = store.getCleStats();
          sendJson(res, 200, {
            ok: true,
            enabled: false,
            authState: 'ok',
            lastSyncAt: null,
            lastDailySyncAt: null,
            dailySyncTimeJst: cleConfig?.dailySyncTimeJst ?? '03:45',
            coursesCount: cleDb.coursesCount,
            activeCoursesCount: cleDb.activeCoursesCount,
            assignmentsCount: cleDb.assignmentsCount,
            unsubmittedAssignmentsCount: cleDb.unsubmittedAssignmentsCount,
            globalCooldownRemainingSec: 0,
            courseCooldownsRemainingSec: {},
            syncing: false,
            queuedWebhookCourses: 0,
          });
          return;
        }

        if (method === 'POST' && url.pathname === '/v1/cle/sync') {
          if (!cleSync) {
            sendJson(res, 503, { ok: false, error: 'CLE 統合が無効化されています (CLE_ENABLED=true で有効化)' });
            return;
          }
          const parsedBody = await readOptionalJsonBody(req);
          if (!parsedBody.ok) {
            sendJson(res, parsedBody.status, { ok: false, error: parsedBody.error });
            return;
          }
          if (!parsedBody.value || typeof parsedBody.value !== 'object' || Array.isArray(parsedBody.value)) {
            sendJson(res, 400, { ok: false, error: 'リクエストボディは JSON オブジェクトである必要があります' });
            return;
          }
          const bodyObj = parsedBody.value as Record<string, unknown>;
          const courseId =
            typeof bodyObj.courseId === 'string' && bodyObj.courseId.trim().length > 0
              ? bodyObj.courseId.trim()
              : undefined;
          const force = typeof bodyObj.force === 'boolean' ? bodyObj.force : false;
          const suppressWebhook =
            typeof bodyObj.suppressWebhook === 'boolean' ? bodyObj.suppressWebhook : false;

          const result = await cleSync.sync({
            courseId,
            force,
            suppressWebhook,
            trigger: 'manual',
          });
          if (
            result.executed &&
            !suppressWebhook &&
            result.changesDetected > 0 &&
            v2CleAdapterImpl instanceof CleV2Adapter &&
            isV2SourceActive('cle')
          ) {
            const cur = v2CursorRepo.getCursor('cle');
            const lastSeenIso = typeof cur?.cursor?.lastSeenIso === 'string' ? cur.cursor.lastSeenIso : undefined;
            const envs = v2CleAdapterImpl.buildEnvelopesFromSyncResults([result], v2NowMs());
            if (envs.length > 0) {
              const nextIso = computeMaxEnvelopeTimestampIso(
                envs,
                lastSeenIso,
                new Date(v2NowMs()).toISOString(),
              );
              await ingestCleEnvelopes(envs, nextIso);
            }
          }
          if (result.rateLimited) {
            res.setHeader('Retry-After', String(result.retryAfterSec));
            sendJson(res, 429, result);
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/cle/courses') {
          const currentTermOnly = parseOptionalBoolParam(url.searchParams.get('currentTermOnly')) ?? false;
          const includeUnavailable =
            parseOptionalBoolParam(url.searchParams.get('includeUnavailable')) ?? false;
          const termId = url.searchParams.get('termId') ?? undefined;
          const query = url.searchParams.get('q') ?? undefined;
          const courses = store.listCleCourses({
            currentTermOnly,
            includeUnavailable,
            termId,
            query,
          });
          sendJson(res, 200, { ok: true, count: courses.length, courses });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/cle/assignments') {
          const statusRaw = (url.searchParams.get('status') ?? 'all').trim();
          const status = ['unsubmitted', 'submitted', 'graded', 'all'].includes(statusRaw)
            ? (statusRaw as 'unsubmitted' | 'submitted' | 'graded' | 'all')
            : 'all';
          const courseId = url.searchParams.get('courseId') ?? undefined;
          const dueBefore = url.searchParams.get('dueBefore') ?? undefined;
          const includePast = parseOptionalBoolParam(url.searchParams.get('includePast')) ?? true;
          const limitRaw = Number(url.searchParams.get('limit') ?? '200');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 200;
          const assignments = store.listCleAssignments({
            status,
            courseId,
            dueBefore,
            includePast,
            limit,
          });
          sendJson(res, 200, { ok: true, count: assignments.length, assignments });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'not_found' });
      } catch (err) {
        logger.error('HTTP リクエスト処理中に予期せぬ例外が発生しました', err);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'internal_error' });
        }
      }
    })();
  });

  const v2Handle: BridgeV2ControlPlane = {
    db: v2Db,
    eventBus: v2EventBus,
    secretVault: v2SecretVault,
    commRepo: v2CommRepo,
    outboxRepo: v2OutboxRepo,
    configRepo: v2ConfigRepo,
    cursorRepo: v2CursorRepo,
    telemetryRepo: v2TelemetryRepo,
    storagePolicyRepo: v2StoragePolicyRepo,
    reviewRepo: v2ReviewRepo,
    manifestRegistry: v2ManifestRegistry,
    pollingScheduler: v2PollingScheduler,
    extensionHeartbeat: v2ExtensionHeartbeat,
    mcpRegistry: v2McpRegistry,
    topologyInspector: v2TopologyInspector,
    security: v2Security,
    authLifecycle: v2AuthLifecycle,
    sseHub: v2SseHub,
    ingestUseCase: v2IngestUseCase,
    flushOutboxUseCase: v2FlushOutboxUseCase,
    replayOutboxUseCase: v2ReplayOutboxUseCase,
    reconcileOutboxRoutingUseCase: v2ReconcileOutboxRoutingUseCase,
    manageConfigUseCase: v2ManageConfigUseCase,
    dryRunUseCase: v2DryRunUseCase,
    dailyReviewService: v2DailyReviewService,
    issueAuthTicket: (ttlMs) => v2Security.issueOneTimeTicket(ttlMs),
  };

  return {
    server,
    store,
    tracker,
    attachmentManager,
    googleChatWebhook,
    remoteMcp,
    googleChatPoller,
    gmailPoller,
    cleSync,
    logger,
    v2: v2Handle,
    async start() {
      if (config.dbFile && config.dbFile !== ':memory:') {
        const alreadyMigrated = Boolean(
          v2Db.prepare('SELECT 1 FROM v2_migrations WHERE name = ?').get(LEGACY_MIGRATION_NAME),
        );
        if (!alreadyMigrated && (config.envFilePath || config.filtersFilePath)) {
          const targetBotMapping = await v2TopologyInspector.resolveBotMappingForWebhookUrls({
            discord: config.orcaWebhookUrl || undefined,
            google_chat: gcPollerConfig?.orcaWebhookUrl || undefined,
            gmail: gmailPollerConfig?.orcaWebhookUrl || undefined,
            cle: cleConfig?.orcaWebhookUrl || undefined,
          });
          const migrator = new LegacyConfigMigrator({
            db: v2Db,
            secretVault: v2SecretVault,
            paths: {
              ...(config.envFilePath ? { envFile: config.envFilePath } : {}),
              ...(config.filtersFilePath ? { filtersFile: config.filtersFilePath } : {}),
              ...(gmailPollerConfig?.filterConfigFile && existsSync(gmailPollerConfig.filterConfigFile)
                ? { gmailFilterConfigFile: gmailPollerConfig.filterConfigFile }
                : {}),
              ...(cleConfig?.configFile && existsSync(cleConfig.configFile)
                ? { cleConfigFile: cleConfig.configFile }
                : {}),
              ...(config.pendingFile && existsSync(config.pendingFile)
                ? { pendingFile: config.pendingFile }
                : {}),
              ...(gcPollerConfig?.stateFile && existsSync(gcPollerConfig.stateFile)
                ? { googleChatPollerStateFile: gcPollerConfig.stateFile }
                : {}),
              ...(gmailPollerConfig?.stateFile && existsSync(gmailPollerConfig.stateFile)
                ? { gmailPollerStateFile: gmailPollerConfig.stateFile }
                : {}),
              ...(cleConfig?.pollerStateFile && existsSync(cleConfig.pollerStateFile)
                ? { clePollerStateFile: cleConfig.pollerStateFile }
                : {}),
            },
            nowMs: v2NowMs,
            targetBotMapping,
          });
          const migResult = migrator.migrate();
          if (!migResult.alreadyMigrated) {
            logger.info(
              `v2 自動マイグレーションを完了しました (secrets=${migResult.importedSecrets.length}, configs=${migResult.importedConfigKeys.length}, cursors=${migResult.importedPollerCursors.length}, pending=${migResult.importedPendingBatches})`,
            );
          }
        }
        if (config.bridgeToken && !v2SecretVault.getSecret('bridge.token')) {
          v2SecretVault.setSecret('bridge.token', config.bridgeToken, new Date(v2NowMs()).toISOString());
        }
      }
      const optInMig = ensureWebhookBotOptInMigrated({
        db: v2Db,
        secretVault: v2SecretVault,
        nowMs: v2NowMs,
      });
      if (optInMig.applied) {
        logger.info(
          `v2 Webhook 対象 Bot オプトインを引き継ぎました (bots=${optInMig.optInBotIds.join(', ') || 'none'})`,
        );
      }
      if (config.dbFile && config.dbFile !== ':memory:') {
        const alreadyBotIdMigrated = Boolean(
          v2Db.prepare('SELECT 1 FROM v2_migrations WHERE name = ?').get(BOT_ID_CANONICAL_MIGRATION_NAME),
        );
        if (!alreadyBotIdMigrated) {
          const needsDiscovery = hasLegacyBotReferences(v2Db, v2SecretVault);
          const discovered = needsDiscovery
            ? await v2TopologyInspector.discoverBotsWithWebhooks()
            : { orcaCliAvailable: true, partialDiscovery: false, bots: [] };
          const botIdMig = migrateToCanonicalBotIds({
            db: v2Db,
            secretVault: v2SecretVault,
            discoveredBots: discovered.bots,
            orcaCliAvailable: discovered.orcaCliAvailable,
            partialDiscovery: discovered.partialDiscovery,
            nowMs: v2NowMs,
          });
          if (botIdMig.applied) {
            logger.info(
              `v2 Bot ID 正規化マイグレーションを完了しました (bots=${Object.keys(botIdMig.migratedBotMappings).length}, refs=${Object.keys(botIdMig.migratedWebhookRefs).length}, outbox=${botIdMig.updatedOutboxBatches}, events=${botIdMig.updatedDeliveryEvents}, metrics=${botIdMig.mergedMetricRows})`,
            );
          } else if (botIdMig.deferredReason) {
            logger.warn(
              `v2 Bot ID 正規化マイグレーションを保留しました (${botIdMig.deferredReason}, unresolved=${botIdMig.unresolvedRefs.length})`,
            );
          }
        }
      }
      const reviewBootstrapped = await v2DailyReviewService.ensureBootstrappedIfNeeded();
      if (reviewBootstrapped) {
        logger.info('v2 daily-review 初期ブートストラップ（直近 04:00 JST 境界）を完了しました');
      }
      attachmentManager.start();
      tracker.start();
      v2SseHub.start();
      if (v2CleAdapterImpl instanceof CleV2Adapter) {
        v2CleAdapterImpl.startEventSubscriptions();
      }
      await v2PollingScheduler.start();
      const flushInterval = Math.max(500, deps.outboxFlushIntervalMs ?? 5_000);
      v2OutboxTimer = setInterval(() => {
        void v2FlushOutboxUseCase.execute().catch((err) => {
          logger.warn('v2 outbox scheduled flush error', err);
        });
      }, flushInterval);
      v2OutboxTimer.unref?.();
      const staleCheckInterval = Math.min(
        10_000,
        Math.max(500, Math.floor((config.extensionHeartbeatStalenessMs ?? 120_000) / 3)),
      );
      v2ExtensionStaleTimer = setInterval(() => {
        const staleStatus = v2ExtensionHeartbeat.checkStaleTransition();
        if (staleStatus) {
          v2TopologyInspector.invalidateCache();
          v2SseHub.broadcast('extension', staleStatus);
        }
      }, staleCheckInterval);
      v2ExtensionStaleTimer.unref?.();
      v2AuthLifecycle.pruneExpiredSessions(v2NowMs());
      v2AuthPruneTimer = setInterval(() => {
        v2AuthLifecycle.pruneExpiredSessions(v2NowMs());
      }, 60 * 60 * 1000);
      v2AuthPruneTimer.unref?.();
      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          server.once('error', rejectListen);
          server.listen(config.port, '127.0.0.1', () => {
            server.off('error', rejectListen);
            const addr = server.address();
            boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
            resolveListen();
          });
        });
        if (googleChatWebhook) {
          await googleChatWebhook.start();
        }
        if (remoteMcp) {
          await remoteMcp.start();
        }
        if (googleChatPoller && !isV2SourceActive('google_chat')) {
          if (gcPollerConfig && !existsSync(gcPollerConfig.oauthTokenFile)) {
            logger.warn(
              `GOOGLE_CHAT_POLL_ENABLED=true ですが OAuth トークンファイルが見つかりません (${gcPollerConfig.oauthTokenFile})。先に pnpm run gchat:auth を実行してください。`,
            );
          }
          googleChatPoller.start();
        }
        if (gmailPoller && !isV2SourceActive('gmail')) {
          if (gmailPollerConfig && !existsSync(gmailPollerConfig.oauthTokenFile)) {
            logger.warn(
              `GMAIL_POLL_ENABLED=true ですが OAuth トークンファイルが見つかりません (${gmailPollerConfig.oauthTokenFile})。先に pnpm run gmail:auth を実行してください。`,
            );
          }
          if (gmailPollerConfig && !gmailPollerConfig.orcaWebhookUrl) {
            logger.warn(
              'GMAIL_POLL_ENABLED=true ですが ORCA_GMAIL_WEBHOOK_URL が未設定のため Webhook 送信はドライラン（スキップ）で動作します。',
            );
          }
          gmailPoller.start();
        }
        if (cleSync) {
          cleSync.start();
        }
      } catch (err) {
        if (cleSync) {
          await cleSync.stop();
        }
        if (gmailPoller) {
          await gmailPoller.stop();
        }
        if (googleChatPoller) {
          await googleChatPoller.stop();
        }
        if (googleChatWebhook) {
          await googleChatWebhook.stop();
        }
        if (remoteMcp) {
          await remoteMcp.stop();
        }
        tracker.stop();
        await tracker.whenIdle();
        await attachmentManager.stop();
        if (v2OutboxTimer) {
          clearInterval(v2OutboxTimer);
          v2OutboxTimer = null;
        }
        if (v2ExtensionStaleTimer) {
          clearInterval(v2ExtensionStaleTimer);
          v2ExtensionStaleTimer = null;
        }
        if (v2AuthPruneTimer) {
          clearInterval(v2AuthPruneTimer);
          v2AuthPruneTimer = null;
        }
        if (v2CleAdapterImpl instanceof CleV2Adapter) {
          v2CleAdapterImpl.stopEventSubscriptions();
          await v2CleAdapterImpl.whenIdle();
        }
        await v2PollingScheduler.stop();
        v2SseHub.stop();
        server.closeAllConnections?.();
        if (server.listening) {
          await new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          });
        }
        throw err;
      }
      return {
        host: '127.0.0.1',
        port: boundPort,
        url: `http://127.0.0.1:${boundPort}`,
      };
    },
    async stop() {
      if (v2OutboxTimer) {
        clearInterval(v2OutboxTimer);
        v2OutboxTimer = null;
      }
      if (v2ExtensionStaleTimer) {
        clearInterval(v2ExtensionStaleTimer);
        v2ExtensionStaleTimer = null;
      }
      if (v2AuthPruneTimer) {
        clearInterval(v2AuthPruneTimer);
        v2AuthPruneTimer = null;
      }
      v2AuthLifecycle.flushAuthState();
      if (v2CleAdapterImpl instanceof CleV2Adapter) {
        v2CleAdapterImpl.stopEventSubscriptions();
        await v2CleAdapterImpl.whenIdle();
      }
      await v2PollingScheduler.stop();
      v2SseHub.stop();
      if (pendingV2Ingests.size > 0) {
        await Promise.allSettled([...pendingV2Ingests]);
      }
      if (cleSync) {
        await cleSync.stop();
      }
      if (gmailPoller) {
        await gmailPoller.stop();
      }
      if (googleChatPoller) {
        await googleChatPoller.stop();
      }
      if (googleChatWebhook) {
        await googleChatWebhook.stop();
      }
      if (remoteMcp) {
        await remoteMcp.stop();
      }
      tracker.stop();
      await tracker.whenIdle();
      await attachmentManager.stop();
      server.closeAllConnections?.();
      if (server.listening) {
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        });
      }
      // 終了時に WAL チェックポイントを実施してから SQLite をクリーンに閉じる
      store.close(true);
      if (ephemeralSecretsDir) {
        try {
          rmSync(ephemeralSecretsDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    },
    ingestRawEvents,
    ingestRawBody,
    getStats,
  };
}
