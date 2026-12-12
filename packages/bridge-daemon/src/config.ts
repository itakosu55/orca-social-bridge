// ローカル常駐ブリッジ設定ローダー（filters.local.json + .env 読み込み・ループバック強制・トークン・SQLite 設定管理）

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  mergeFilterConfig,
  mergeTimingConfig,
  parseFiltersObject,
  sanitizeFiltersFileSchema,
  type AttachmentSettingsConfig,
  type FilterConfig,
  type FiltersFileSchema,
  type MentionGuildMode,
  type ParsedFiltersFile,
  type ReactionCancelScope,
  type TimingConfig,
  type TimingOverridesConfig,
} from '@orca-social-bridge/core';
import { decodeWebhookSecret } from '@orca-social-bridge/orca-sink';
import { DEFAULT_EXTENSION_STALENESS_MS } from './adapters/extension-heartbeat.js';
import { parseDailySyncTimeJst } from './cle-sync.js';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface GoogleChatWebhookConfig {
  enabled: boolean;
  /** ループバックアドレスのみ許可（127.0.0.1 / localhost / ::1） */
  host: string;
  port: number;
  /** 第 1 認証用 URL パスシークレット（有効時は 16 文字以上必須） */
  pathSecret: string;
  /** 第 2 認証用 JSON ボディ内トークン（推奨・設定時は必須照合） */
  bodyToken?: string;
  /** Sliding Window 未返信待機時間（ms、既定 1,800,000 = 30 分） */
  debounceMs: number;
  /** 連続メンション・会話継続時の最大待機上限（ms、既定 5,400,000 = 90 分） */
  maxWaitMs: number;
  /** Google Chat 専用 Orca Webhook URL（未設定時は ORCA_WEBHOOK_URL にフォールバック） */
  orcaWebhookUrl?: string;
  /** Google Chat 専用 Orca Webhook 署名シークレット（未設定時は ORCA_WEBHOOK_SECRET にフォールバック） */
  orcaWebhookSecret?: string;
  /** 30 分後事前返信・リアクション確認の有効/無効（未設定・auto時はトークンファイル存在で自動判定） */
  precheckEnabled: boolean;
  /** Google Chat 読み取り専用 OAuth トークンファイルパス */
  oauthTokenFile: string;
  /** gchat:auth CLI 用デスクトップアプリ OAuth クライアント JSON パス */
  oauthClientFile?: string;
  /** オーナーの Google Chat User ID 上書き（例: users/123...） */
  ownerUserId?: string;
  /** オーナーのメールアドレス上書き */
  ownerEmail?: string;
  /** ping モード時の過去遡りウィンドウ（ms、既定 300,000 = 5 分） */
  pingLookbackMs: number;
  /** 1 回の ping で messages.list を照会するアクティブスペース数上限（既定 20） */
  pingMaxSpaces: number;
  /** ping モード時に @all / MENTION_ALL をメンション対象に含めるか（既定 true） */
  includeMentionAll: boolean;
}

export interface GoogleChatPollerConfig {
  enabled: boolean;
  /** ポーリング間隔（ms、既定 180,000 = 3 分、最小安全下限 10,000） */
  intervalMs: number;
  /** 過去どこまでのアクティブスペース・メッセージを走査するか（ms、既定 7,200,000 = 2 時間） */
  windowMs: number;
  /** 1 回のポーリングで走査するアクティブスペース数上限（既定 20） */
  maxSpaces: number;
  /** 処理済みメッセージ ID カーソル保存先 JSON ファイルパス */
  stateFile: string;
  /** Sliding Window 未返信待機時間（ms、既定 1,800,000 = 30 分） */
  debounceMs: number;
  /** 連続メンション・会話継続時の最大待機上限（ms、既定 5,400,000 = 90 分） */
  maxWaitMs: number;
  /** Plan A: オーナー返信・リアクション済みスレッドも handlingStatus 付きで配送するか（既定 true） */
  deliverHandled: boolean;
  /** @all / MENTION_ALL をメンション対象に含めるか（既定 true） */
  includeMentionAll: boolean;
  /** Google Chat 読み取り専用 OAuth トークンファイルパス */
  oauthTokenFile: string;
  /** オーナーの Google Chat User ID 上書き（例: users/123...） */
  ownerUserId?: string;
  /** オーナーのメールアドレス上書き */
  ownerEmail?: string;
  /** Google Chat 専用 Orca Webhook URL（未設定時は ORCA_WEBHOOK_URL にフォールバック） */
  orcaWebhookUrl?: string;
  /** Google Chat 専用 Orca Webhook 署名シークレット（未設定時は ORCA_WEBHOOK_SECRET にフォールバック） */
  orcaWebhookSecret?: string;
}

export interface GmailPollerConfig {
  enabled: boolean;
  /** ポーリング間隔（ms、既定 180,000 = 3 分、最小安全下限 10,000） */
  intervalMs: number;
  /** 未返信・未アーカイブ遅延時間（分、既定 30） */
  delayMinutes: number;
  /** 続報・会話継続時の最大待機上限（ms、既定 5,400,000 = 90 分、0 で無制限） */
  maxWaitMs: number;
  /** Plan A: オーナー返信・アーカイブ済みスレッドも handlingStatus 付きで配送するか（既定 true） */
  deliverHandled: boolean;
  /** 1 メッセージあたり bodyText 上限文字数（既定 4000） */
  bodyMaxChars: number;
  /** Gmail 読み取り専用 OAuth トークンファイルパス */
  oauthTokenFile: string;
  /** gmail:auth CLI 用デスクトップアプリ OAuth クライアント JSON パス */
  oauthClientFile?: string;
  /** カーソル（historyId・処理済み messageId・保留スレッド）保存先 JSON パス */
  stateFile: string;
  /** 3 層フィルタ設定 JSON ファイルパス */
  filterConfigFile: string;
  /** オーナーメールアドレス上書き */
  ownerEmail?: string;
  /** Gmail 専用 Orca Webhook URL（未設定時は安全にスキップ・既存 ORCA_WEBHOOK_URL へは誤送信しない） */
  orcaWebhookUrl?: string;
  /** Gmail 専用 Orca Webhook 署名シークレット */
  orcaWebhookSecret?: string;
}

export interface CleIntegrationConfig {
  enabled: boolean;
  profileDir: string;
  credentialsFile: string;
  configFile: string;
  pollerStateFile: string;
  dailySyncTimeJst: string;
  orcaWebhookUrl?: string;
  orcaWebhookSecret?: string;
  debounceMs: number;
  maxWaitMs: number;
  globalCooldownMs: number;
  courseCooldownMs: number;
  attachmentRetentionDays: number;
  requestIntervalMs: number;
  browserPath?: string;
  baseUrl: string;
}

export type RemoteMcpAuthMode = 'cloudflare_access' | 'gateway_token';

export interface RemoteMcpConfig {
  enabled: boolean;
  /** ループバックアドレスのみ許可（127.0.0.1 固定） */
  host: '127.0.0.1';
  port: number;
  authMode: RemoteMcpAuthMode;
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
  allowedEmails: string[];
  gatewayToken?: string;
  allowedHosts: string[];
  maxResponseBytes: number;
  rateLimitPerMin: number;
  jwksCacheTtlMs: number;
}

export interface BridgeDaemonConfig {
  /** セキュリティ上 127.0.0.1 に固定 */
  host: '127.0.0.1';
  port: number;
  bridgeToken: string;
  tokenAutoGenerated: boolean;
  orcaWebhookUrl: string;
  /** Standard Webhooks 署名シークレット（任意・未設定時は空文字） */
  orcaWebhookSecret: string;
  dryRun: boolean;
  filter: FilterConfig;
  /** 主設定: 最後の通知対象メッセージからの未反応待機時間（ms） */
  unrepliedDelayMs: number;
  /** 連投時の強制上限（ms、0 = 上限なし） */
  unrepliedMaxWaitMs: number;
  /** レガシー互換エイリアス（unrepliedDelayMs と同値） */
  debounceMs: number;
  /** レガシー互換エイリアス（unrepliedMaxWaitMs と同値） */
  maxWaitMs: number;
  /** 再起動・スリープ復帰時の滞留破棄上限（ms、0 = 無制限） */
  pendingMaxAgeMs: number;
  /** 起動・スリープ復帰時の猶予時間（ms） */
  startupGraceMs: number;
  /** 複数保留時の部分リアクション／スレッド作成キャンセル範囲 */
  reactionCancelScope: ReactionCancelScope;
  /** Plan A: 対応済み会話も handlingStatus 付きで配送するか（既定 true） */
  deliverHandled: boolean;
  /** チャンネル／サーバー／通知理由ごとの待機時間オーバーライド */
  timingOverrides: TimingOverridesConfig;
  /** レガシー DEBOUNCE_MS 経由で待機時間が解決されたか（起動時移行案内用） */
  usedLegacyDebounce: boolean;
  /** 読み込んだ filters JSON ファイルパス（未読込時は null） */
  filtersFilePath: string | null;
  /** filters.local.json の読み書き対象パス（未作成時も含む） */
  filtersTargetPath?: string;
  /** 起動時に読み込んだ filters JSON の生構造（{ id, label } 保持用） */
  rawFilters?: FiltersFileSchema | null;
  /** .env / 環境変数による FilterConfig オーバーライド（ホットリロード再マージ用） */
  envFilterOverrides?: Partial<FilterConfig>;
  /** .env / 環境変数による TimingConfig オーバーライド（ホットリロード再マージ用） */
  envTimingOverrides?: Partial<TimingConfig>;
  /** .env / 環境変数による添付設定オーバーライド（ホットリロード再マージ用） */
  envAttachmentOverrides?: AttachmentSettingsConfig;
  /** .env / 環境変数により上書きされているドット記法キー一覧 */
  overriddenByEnv?: string[];
  /** Phase 2 SQLite データベースファイルパス（null 時はインメモリ ':memory:'） */
  dbFile: string | null;
  /** SQLite メッセージ保持日数（0 = 無制限保持） */
  dbRetentionDays: number;
  /** Phase 1 互換・自動移行元 JSON ファイルパス（任意） */
  historyFile: string | null;
  pendingFile: string | null;
  historyMaxPerConversation: number;
  historyMaxConversations: number;
  webhookMaxAttempts: number;
  webhookContextMaxMessages: number;
  webhookContextMaxChars: number;
  attachmentAutoDownload: boolean;
  attachmentsDir: string;
  attachmentMaxBytes: number;
  attachmentRetentionDays: number;
  attachmentMaxTotalBytes: number;
  /** Google Chat 外部 Webhook 受信＆未返信待機設定（既定 OFF） */
  googleChatWebhook?: GoogleChatWebhookConfig;
  /** Google Chat REST API 定期ポーリング設定（既定 OFF） */
  googleChatPoller?: GoogleChatPollerConfig;
  /** Gmail REST API ローカル定期ポーリング設定（既定 OFF） */
  gmailPoller?: GmailPollerConfig;
  /** 大阪大学 CLE 統合設定（既定 OFF） */
  cle?: CleIntegrationConfig;
  /** v2 Physical 0600 Secret Vault file path (null => ephemeral temp file for in-memory tests) */
  secretsFile?: string | null;
  /** v2 Physical 0600 Auth State file path (sessions & passkeys; null => in-memory only) */
  authStateFile?: string | null;
  /** v2 Resolved .env file path if present (null when nonexistent or suppressed in tests) */
  envFilePath?: string | null;
  /** v2 Allowed Extension IDs for local CSRF origin validation */
  allowedExtensionIds?: string[];
  /** v2 Allowed external hostnames (e.g. Tailscale Serve *.ts.net) for Host & CSRF Origin validation */
  allowedHosts?: string[];
  /** v2 Optional explicit allowed origins (e.g. https://host.example.ts.net) for CSRF validation */
  allowedOrigins?: string[];
  /** v2 Extension heartbeat staleness threshold in ms (default 45,000) */
  extensionHeartbeatStalenessMs?: number;
  /** Read-Only Remote MCP 専用リスナー設定（既定 OFF・ポート完全分離） */
  remoteMcp?: RemoteMcpConfig;
}

/**
 * 依存ゼロの簡易 .env パーサ。
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadEnvFile(envPath: string): Record<string, string> {
  if (!existsSync(envPath)) return {};
  return parseDotEnv(readFileSync(envPath, 'utf8'));
}

function hasEnvValue(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === '') return defaultValue;
  const lower = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
  if (['0', 'false', 'no', 'off'].includes(lower)) return false;
  throw new ConfigError(`真偽値として解釈できません: ${value}`);
}

function parseAutoBool(value: string | undefined, autoValue: boolean): boolean {
  if (value === undefined || value.trim() === '') return autoValue;
  if (value.trim().toLowerCase() === 'auto') return autoValue;
  return parseBool(value, autoValue);
}

function parseNonNegInt(value: string | undefined, defaultValue: number, name: string): number {
  if (value === undefined || value.trim() === '') return defaultValue;
  const num = Number(value.trim());
  if (!Number.isInteger(num) || num < 0) {
    throw new ConfigError(`${name} は 0 以上の整数で指定してください: ${value}`);
  }
  return num;
}

function parseCsvList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseMentionGuildMode(value: string | undefined): MentionGuildMode {
  const lower = value?.trim().toLowerCase();
  if (lower === 'allowlist' || lower === 'all') return lower;
  throw new ConfigError(`MENTION_GUILD_MODE は 'allowlist' または 'all' で指定してください: ${value}`);
}

const GOOGLE_CHAT_LOOPBACK_HOSTS = new Map<string, string>([
  ['127.0.0.1', '127.0.0.1'],
  ['localhost', 'localhost'],
  ['::1', '::1'],
  ['[::1]', '::1'],
]);

function parseGoogleChatWebhookHost(value: string | undefined): string {
  const raw = (value ?? '127.0.0.1').trim();
  const normalized = GOOGLE_CHAT_LOOPBACK_HOSTS.get(raw.toLowerCase());
  if (!normalized) {
    throw new ConfigError(
      `セキュリティポリシーにより GOOGLE_CHAT_WEBHOOK_HOST はループバックアドレス（127.0.0.1 / localhost / ::1）のみ許可されています（指定値: ${raw}）`,
    );
  }
  return normalized;
}

function parseRemoteMcpHost(value: string | undefined): '127.0.0.1' {
  const raw = (value ?? '127.0.0.1').trim();
  if (raw !== '127.0.0.1') {
    throw new ConfigError(
      `セキュリティポリシーにより REMOTE_MCP_HOST は 127.0.0.1 のみ許可されています（指定値: ${raw}）`,
    );
  }
  return '127.0.0.1';
}

function parseRemoteMcpAuthMode(value: string | undefined): RemoteMcpAuthMode {
  const lower = (value ?? 'cloudflare_access').trim().toLowerCase();
  if (lower === 'cloudflare_access' || lower === 'gateway_token') {
    return lower;
  }
  throw new ConfigError(
    `REMOTE_MCP_AUTH_MODE は 'cloudflare_access' または 'gateway_token' で指定してください: ${value}`,
  );
}

function normalizeTeamDomainForConfig(rawDomain: string): string {
  const trimmed = rawDomain.trim();
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ConfigError(`REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN の形式が不正です: ${trimmed}`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new ConfigError(`REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN の形式が不正です: ${trimmed}`);
  }
  return parsed.hostname.toLowerCase();
}

function parseReactionCancelScope(value: string | undefined): ReactionCancelScope {
  const lower = value?.trim().toLowerCase();
  if (lower === 'up_to_message' || lower === 'message_only' || lower === 'conversation') {
    return lower;
  }
  throw new ConfigError(
    `REACTION_CANCEL_SCOPE は 'up_to_message' / 'message_only' / 'conversation' で指定してください: ${value}`,
  );
}

/**
 * filters.local.json（または FILTERS_FILE）および環境変数・.env ファイルからローカルブリッジ設定を読み込む。
 * 優先順位: コード内既定値 < filters.local.json < 明示指定された .env / 環境変数
 */
export function loadBridgeConfig(
  env: Record<string, string | undefined> = process.env,
  opts: { cwd?: string; envFile?: string; filtersFile?: string } = {},
): BridgeDaemonConfig {
  const cwd = opts.cwd ?? process.cwd();
  const envFilePath = opts.envFile ? resolve(cwd, opts.envFile) : resolve(cwd, '.env');
  const fromFile = loadEnvFile(envFilePath);
  const merged: Record<string, string | undefined> = { ...fromFile, ...env };

  const rawHost = (merged.HOST ?? '127.0.0.1').trim();
  if (rawHost !== '127.0.0.1') {
    throw new ConfigError(
      `セキュリティポリシーにより HOST は 127.0.0.1 のみ許可されています（指定値: ${rawHost}）`,
    );
  }

  const port = parseNonNegInt(merged.PORT, 48731, 'PORT');
  if (port > 65535) {
    throw new ConfigError(`PORT の範囲が不正です: ${port}`);
  }

  const requireToken = parseBool(merged.REQUIRE_BRIDGE_TOKEN, false);
  const rawToken = (merged.BRIDGE_TOKEN ?? '').trim();
  let bridgeToken = rawToken;
  let tokenAutoGenerated = false;

  if (!bridgeToken) {
    if (requireToken) {
      throw new ConfigError('BRIDGE_TOKEN が未設定です（REQUIRE_BRIDGE_TOKEN=1 のため起動を中止しました）');
    }
    bridgeToken = randomBytes(24).toString('base64url');
    tokenAutoGenerated = true;
  }

  const orcaWebhookUrl = (merged.ORCA_WEBHOOK_URL ?? '').trim();
  if (orcaWebhookUrl) {
    try {
      const parsed = new URL(orcaWebhookUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('http/https 以外');
      }
    } catch {
      throw new ConfigError('ORCA_WEBHOOK_URL が有効な http(s) URL ではありません');
    }
  }

  const orcaWebhookSecret = (merged.ORCA_WEBHOOK_SECRET ?? '').trim();
  if (orcaWebhookSecret) {
    try {
      decodeWebhookSecret(orcaWebhookSecret);
    } catch {
      // シークレット値はエラーメッセージへ絶対に含めない
      throw new ConfigError(
        'ORCA_WEBHOOK_SECRET の形式が不正です（whsec_ プレフィックス付きの有効な Base64 文字列を指定してください）',
      );
    }
  }

  // filters.local.json / FILTERS_FILE の読み込み
  const explicitFiltersRaw = opts.filtersFile ?? (hasEnvValue(merged.FILTERS_FILE) ? merged.FILTERS_FILE.trim() : undefined);
  let filtersFilePath: string | null = null;
  const defaultFiltersPath = resolve(cwd, './filters.local.json');
  let filtersTargetPath = defaultFiltersPath;
  let parsedFilters: ParsedFiltersFile = { filter: {}, timing: {} };
  let rawFilters: FiltersFileSchema | null = null;

  const parseLoadedFiltersFile = (filePath: string) => {
    let jsonObj: unknown;
    try {
      jsonObj = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw new ConfigError(`filters 設定の JSON パースに失敗しました: ${(err as Error).message}`);
    }
    try {
      parsedFilters = parseFiltersObject(jsonObj);
      rawFilters = sanitizeFiltersFileSchema(jsonObj);
    } catch (err) {
      throw new ConfigError((err as Error).message);
    }
  };

  if (explicitFiltersRaw !== undefined) {
    const resolved = resolve(cwd, explicitFiltersRaw);
    if (!existsSync(resolved)) {
      throw new ConfigError(`指定された FILTERS_FILE が見つかりません: ${resolved}`);
    }
    filtersFilePath = resolved;
    filtersTargetPath = resolved;
    parseLoadedFiltersFile(resolved);
  } else if (opts.envFile === undefined || existsSync(defaultFiltersPath)) {
    // テスト等で __nonexistent__.env を明示したケースでも ./filters.local.json がリポジトリ直下に存在する可能性はない前提だが、
    // テストの独立性のため opts.envFile === '__nonexistent__.env' 時は自動読込を抑止する
    if (opts.envFile !== '__nonexistent__.env' && existsSync(defaultFiltersPath)) {
      filtersFilePath = defaultFiltersPath;
      parseLoadedFiltersFile(defaultFiltersPath);
    }
  }

  const envFilterOverrides: Partial<FilterConfig> = {};
  const overriddenByEnv: string[] = [];
  if (hasEnvValue(merged.INCLUDE_DMS)) {
    envFilterOverrides.includeDms = parseBool(merged.INCLUDE_DMS, true);
    overriddenByEnv.push('dm.enabled');
  }
  if (hasEnvValue(merged.INCLUDE_GROUP_DMS)) {
    envFilterOverrides.includeGroupDms = parseBool(merged.INCLUDE_GROUP_DMS, true);
    overriddenByEnv.push('dm.includeGroupDms');
  }
  if (hasEnvValue(merged.INCLUDE_MENTIONS)) {
    envFilterOverrides.includeMentions = parseBool(merged.INCLUDE_MENTIONS, true);
    overriddenByEnv.push('mentions.enabled');
  }
  if (hasEnvValue(merged.MENTION_GUILD_MODE)) {
    envFilterOverrides.mentionGuildMode = parseMentionGuildMode(merged.MENTION_GUILD_MODE);
    overriddenByEnv.push('mentions.guildMode');
  }
  if (hasEnvValue(merged.INCLUDE_ROLE_MENTIONS)) {
    envFilterOverrides.includeRoleMentions = parseBool(merged.INCLUDE_ROLE_MENTIONS, true);
    overriddenByEnv.push('mentions.roles.enabled');
  }
  if (hasEnvValue(merged.ROLE_MENTION_PEER_CANCEL)) {
    envFilterOverrides.roleMentionPeerCancel = parseBool(merged.ROLE_MENTION_PEER_CANCEL, true);
    overriddenByEnv.push('mentions.roles.peerCancelEnabled');
  }
  if (hasEnvValue(merged.EXCLUDE_ROLE_IDS)) {
    envFilterOverrides.excludeRoleIds = parseCsvList(merged.EXCLUDE_ROLE_IDS);
    overriddenByEnv.push('mentions.roles.excludeRoleIds');
  }
  if (hasEnvValue(merged.NO_PEER_CANCEL_ROLE_IDS)) {
    envFilterOverrides.noPeerCancelRoleIds = parseCsvList(merged.NO_PEER_CANCEL_ROLE_IDS);
    overriddenByEnv.push('mentions.roles.noPeerCancelRoleIds');
  }
  if (hasEnvValue(merged.INCLUDE_EVERYONE_MENTIONS)) {
    envFilterOverrides.includeEveryoneMentions = parseBool(merged.INCLUDE_EVERYONE_MENTIONS, false);
    overriddenByEnv.push('mentions.includeEveryone');
  }
  if (hasEnvValue(merged.ALLOWED_GUILD_IDS)) {
    envFilterOverrides.allowedGuildIds = parseCsvList(merged.ALLOWED_GUILD_IDS);
    overriddenByEnv.push('mentions.allowedGuilds');
  }
  if (hasEnvValue(merged.ALLOWED_CHANNEL_IDS)) {
    envFilterOverrides.allowedChannelIds = parseCsvList(merged.ALLOWED_CHANNEL_IDS);
    overriddenByEnv.push('allowedChannels');
  }
  if (hasEnvValue(merged.EXCLUDE_GUILD_IDS)) {
    envFilterOverrides.excludeGuildIds = parseCsvList(merged.EXCLUDE_GUILD_IDS);
    overriddenByEnv.push('exclude.guildIds');
  }
  if (hasEnvValue(merged.EXCLUDE_CHANNEL_IDS)) {
    envFilterOverrides.excludeChannelIds = parseCsvList(merged.EXCLUDE_CHANNEL_IDS);
    overriddenByEnv.push('exclude.channelIds');
  }
  if (hasEnvValue(merged.EXCLUDE_AUTHOR_IDS)) {
    envFilterOverrides.excludeAuthorIds = parseCsvList(merged.EXCLUDE_AUTHOR_IDS);
    overriddenByEnv.push('exclude.authorIds');
  }
  if (hasEnvValue(merged.IGNORE_BOTS)) {
    envFilterOverrides.ignoreBots = parseBool(merged.IGNORE_BOTS, true);
    overriddenByEnv.push('bots.ignore');
  }
  if (hasEnvValue(merged.ALLOWED_BOT_AUTHOR_IDS)) {
    envFilterOverrides.allowedBotAuthorIds = parseCsvList(merged.ALLOWED_BOT_AUTHOR_IDS);
    overriddenByEnv.push('bots.allowAuthorIds');
  }
  if (hasEnvValue(merged.SELF_USER_IDS)) {
    envFilterOverrides.selfUserIds = parseCsvList(merged.SELF_USER_IDS);
    overriddenByEnv.push('selfUserIds');
  }

  const effectiveFilter = mergeFilterConfig(parsedFilters.filter, envFilterOverrides);

  // Timing 設定解決（UNREPLIED_DELAY_MS 優先、未設定時のみ DEBOUNCE_MS フォールバック）
  const envTimingOverrides: Partial<TimingConfig> = {};
  let usedLegacyDebounce = false;

  if (hasEnvValue(merged.UNREPLIED_DELAY_MS)) {
    envTimingOverrides.unrepliedDelayMs = parseNonNegInt(merged.UNREPLIED_DELAY_MS, 1_800_000, 'UNREPLIED_DELAY_MS');
    overriddenByEnv.push('timing.unrepliedDelayMs');
  } else if (hasEnvValue(merged.DEBOUNCE_MS)) {
    // filters.local.json があっても明示指定の環境変数が上書きする
    envTimingOverrides.unrepliedDelayMs = parseNonNegInt(merged.DEBOUNCE_MS, 1_800_000, 'DEBOUNCE_MS');
    usedLegacyDebounce = true;
    overriddenByEnv.push('timing.unrepliedDelayMs');
  }

  if (hasEnvValue(merged.UNREPLIED_MAX_WAIT_MS)) {
    envTimingOverrides.maxWaitMs = parseNonNegInt(merged.UNREPLIED_MAX_WAIT_MS, 0, 'UNREPLIED_MAX_WAIT_MS');
    overriddenByEnv.push('timing.maxWaitMs');
  } else if (usedLegacyDebounce && hasEnvValue(merged.MAX_WAIT_MS)) {
    envTimingOverrides.maxWaitMs = parseNonNegInt(merged.MAX_WAIT_MS, 0, 'MAX_WAIT_MS');
    overriddenByEnv.push('timing.maxWaitMs');
  }

  if (hasEnvValue(merged.PENDING_MAX_AGE_MS)) {
    envTimingOverrides.pendingMaxAgeMs = parseNonNegInt(merged.PENDING_MAX_AGE_MS, 86_400_000, 'PENDING_MAX_AGE_MS');
    overriddenByEnv.push('timing.pendingMaxAgeMs');
  }
  if (hasEnvValue(merged.STARTUP_GRACE_MS)) {
    envTimingOverrides.startupGraceMs = parseNonNegInt(merged.STARTUP_GRACE_MS, 15_000, 'STARTUP_GRACE_MS');
    overriddenByEnv.push('timing.startupGraceMs');
  }
  if (hasEnvValue(merged.REACTION_CANCEL_SCOPE)) {
    envTimingOverrides.reactionCancelScope = parseReactionCancelScope(merged.REACTION_CANCEL_SCOPE);
    overriddenByEnv.push('timing.reactionCancelScope');
  }
  if (hasEnvValue(merged.DELIVER_HANDLED)) {
    envTimingOverrides.deliverHandled = parseBool(merged.DELIVER_HANDLED, true);
    overriddenByEnv.push('timing.deliverHandled');
  }

  const effectiveTiming = mergeTimingConfig(parsedFilters.timing, envTimingOverrides);

  const hasExplicitDbFile = merged.DB_FILE !== undefined;
  const hasExplicitHistoryFile = merged.HISTORY_FILE !== undefined;
  const historyFileRaw = (merged.HISTORY_FILE ?? './data/history.json').trim();
  const resolvedHistoryFile = historyFileRaw ? resolve(cwd, historyFileRaw) : null;

  let resolvedDbFile: string | null;
  if (hasExplicitDbFile) {
    const dbRaw = (merged.DB_FILE ?? '').trim();
    resolvedDbFile = dbRaw ? (dbRaw === ':memory:' ? ':memory:' : resolve(cwd, dbRaw)) : null;
  } else if (hasExplicitHistoryFile && resolvedHistoryFile) {
    // レガシー設定（HISTORY_FILE のみ指定）では同一ディレクトリに bridge.sqlite を配置し自動移行させる
    resolvedDbFile = resolve(dirname(resolvedHistoryFile), 'bridge.sqlite');
  } else {
    resolvedDbFile = resolve(cwd, './data/bridge.sqlite');
  }

  const dbRetentionDays = parseNonNegInt(merged.DB_RETENTION_DAYS, 0, 'DB_RETENTION_DAYS');
  const pendingFileRaw = (merged.PENDING_FILE ?? './data/pending.json').trim();

  const defaultDataDir =
    resolvedDbFile && resolvedDbFile !== ':memory:'
      ? dirname(resolvedDbFile)
      : resolve(cwd, './data');
  const attachmentsDirRaw = (merged.ATTACHMENTS_DIR ?? '').trim();
  const attachmentsDir = attachmentsDirRaw ? resolve(cwd, attachmentsDirRaw) : resolve(defaultDataDir, 'attachments');

  const envAttachmentOverrides: AttachmentSettingsConfig = {};
  if (hasEnvValue(merged.ATTACHMENT_AUTO_DOWNLOAD)) {
    envAttachmentOverrides.autoDownload = parseBool(merged.ATTACHMENT_AUTO_DOWNLOAD, true);
    overriddenByEnv.push('attachments.autoDownload');
  }
  if (hasEnvValue(merged.ATTACHMENT_MAX_BYTES)) {
    envAttachmentOverrides.maxBytes = parseNonNegInt(
      merged.ATTACHMENT_MAX_BYTES,
      25 * 1024 * 1024,
      'ATTACHMENT_MAX_BYTES',
    );
    overriddenByEnv.push('attachments.maxBytes');
  }
  if (hasEnvValue(merged.ATTACHMENT_RETENTION_DAYS)) {
    envAttachmentOverrides.retentionDays = parseNonNegInt(
      merged.ATTACHMENT_RETENTION_DAYS,
      90,
      'ATTACHMENT_RETENTION_DAYS',
    );
    overriddenByEnv.push('attachments.retentionDays');
  }
  if (hasEnvValue(merged.ATTACHMENT_MAX_TOTAL_BYTES)) {
    envAttachmentOverrides.maxTotalBytes = parseNonNegInt(
      merged.ATTACHMENT_MAX_TOTAL_BYTES,
      5 * 1024 * 1024 * 1024,
      'ATTACHMENT_MAX_TOTAL_BYTES',
    );
    overriddenByEnv.push('attachments.maxTotalBytes');
  }

  const attachmentAutoDownload =
    envAttachmentOverrides.autoDownload ?? parsedFilters.attachments?.autoDownload ?? true;
  const attachmentMaxBytes =
    envAttachmentOverrides.maxBytes ?? parsedFilters.attachments?.maxBytes ?? 25 * 1024 * 1024;
  const attachmentRetentionDays =
    envAttachmentOverrides.retentionDays ?? parsedFilters.attachments?.retentionDays ?? 90;
  const attachmentMaxTotalBytes =
    envAttachmentOverrides.maxTotalBytes ??
    parsedFilters.attachments?.maxTotalBytes ??
    5 * 1024 * 1024 * 1024;

  // Google Chat 外部 Webhook 受信設定（既定 OFF・ループバック限定・ポート完全分離）
  const googleChatWebhookEnabled = parseBool(merged.GOOGLE_CHAT_WEBHOOK_ENABLED, false);
  const googleChatWebhookHost = parseGoogleChatWebhookHost(merged.GOOGLE_CHAT_WEBHOOK_HOST);
  const googleChatWebhookPort = parseNonNegInt(
    merged.GOOGLE_CHAT_WEBHOOK_PORT,
    48732,
    'GOOGLE_CHAT_WEBHOOK_PORT',
  );
  if (googleChatWebhookPort > 65535) {
    throw new ConfigError(`GOOGLE_CHAT_WEBHOOK_PORT の範囲が不正です: ${googleChatWebhookPort}`);
  }
  if (googleChatWebhookPort !== 0 && googleChatWebhookPort === port) {
    throw new ConfigError(
      `GOOGLE_CHAT_WEBHOOK_PORT (${googleChatWebhookPort}) はメインの PORT (${port}) と重複できません`,
    );
  }

  const googleChatWebhookPathSecret = (merged.GOOGLE_CHAT_WEBHOOK_PATH_SECRET ?? '').trim();
  if (googleChatWebhookEnabled) {
    if (googleChatWebhookPathSecret.length < 16) {
      throw new ConfigError(
        'GOOGLE_CHAT_WEBHOOK_ENABLED=true の場合は GOOGLE_CHAT_WEBHOOK_PATH_SECRET に 16 文字以上のシークレットを設定してください',
      );
    }
    if (/[/\\?#\s]/.test(googleChatWebhookPathSecret)) {
      throw new ConfigError(
        'GOOGLE_CHAT_WEBHOOK_PATH_SECRET に空白や URL 区切り文字（/ ? # \\）は使用できません',
      );
    }
  }

  const rawGoogleChatBodyToken = (merged.GOOGLE_CHAT_WEBHOOK_BODY_TOKEN ?? '').trim();
  const googleChatWebhookBodyToken = rawGoogleChatBodyToken.length > 0 ? rawGoogleChatBodyToken : undefined;
  const googleChatDebounceMs = parseNonNegInt(
    merged.GOOGLE_CHAT_DEBOUNCE_MS,
    1_800_000,
    'GOOGLE_CHAT_DEBOUNCE_MS',
  );
  const googleChatMaxWaitMs = parseNonNegInt(
    merged.GOOGLE_CHAT_MAX_WAIT_MS,
    5_400_000,
    'GOOGLE_CHAT_MAX_WAIT_MS',
  );
  const googleChatPollerDeliverHandled = parseBool(merged.GOOGLE_CHAT_DELIVER_HANDLED, true);

  const rawGoogleChatOrcaUrl = (merged.GOOGLE_CHAT_ORCA_WEBHOOK_URL ?? '').trim();
  if (rawGoogleChatOrcaUrl) {
    try {
      const parsed = new URL(rawGoogleChatOrcaUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('http/https 以外');
      }
    } catch {
      throw new ConfigError('GOOGLE_CHAT_ORCA_WEBHOOK_URL が有効な http(s) URL ではありません');
    }
  }
  const googleChatOrcaWebhookUrl = rawGoogleChatOrcaUrl || orcaWebhookUrl || undefined;

  const rawGoogleChatOrcaSecret = (merged.GOOGLE_CHAT_ORCA_WEBHOOK_SECRET ?? '').trim();
  if (rawGoogleChatOrcaSecret) {
    try {
      decodeWebhookSecret(rawGoogleChatOrcaSecret);
    } catch {
      throw new ConfigError(
        'GOOGLE_CHAT_ORCA_WEBHOOK_SECRET の形式が不正です（whsec_ プレフィックス付きの有効な Base64 文字列を指定してください）',
      );
    }
  }
  const googleChatOrcaWebhookSecret = rawGoogleChatOrcaSecret || orcaWebhookSecret || undefined;

  const rawGoogleChatTokenFile = (merged.GOOGLE_CHAT_OAUTH_TOKEN_FILE ?? './data/google-chat-oauth.json').trim();
  const googleChatOAuthTokenFile = resolve(
    cwd,
    rawGoogleChatTokenFile || './data/google-chat-oauth.json',
  );
  const googleChatPrecheckEnabled = parseAutoBool(
    merged.GOOGLE_CHAT_PRECHECK_ENABLED,
    existsSync(googleChatOAuthTokenFile),
  );
  const googleChatOAuthClientFile = hasEnvValue(merged.GOOGLE_CHAT_OAUTH_CLIENT_FILE)
    ? resolve(cwd, merged.GOOGLE_CHAT_OAUTH_CLIENT_FILE.trim())
    : undefined;
  const googleChatOwnerUserId = hasEnvValue(merged.GOOGLE_CHAT_OWNER_USER_ID)
    ? merged.GOOGLE_CHAT_OWNER_USER_ID.trim()
    : undefined;
  const googleChatOwnerEmail = hasEnvValue(merged.GOOGLE_CHAT_OWNER_EMAIL)
    ? merged.GOOGLE_CHAT_OWNER_EMAIL.trim()
    : undefined;
  const googleChatPingLookbackMs = parseNonNegInt(
    merged.GOOGLE_CHAT_PING_LOOKBACK_MS,
    300_000,
    'GOOGLE_CHAT_PING_LOOKBACK_MS',
  );
  const googleChatPingMaxSpaces = Math.max(
    1,
    parseNonNegInt(merged.GOOGLE_CHAT_PING_MAX_SPACES, 20, 'GOOGLE_CHAT_PING_MAX_SPACES'),
  );
  const googleChatIncludeMentionAll = parseBool(merged.GOOGLE_CHAT_INCLUDE_MENTION_ALL, true);

  // Google Chat REST API 定期ポーリング設定（既定 OFF・外部 Webhook ポート不要）
  const googleChatPollEnabled = parseBool(merged.GOOGLE_CHAT_POLL_ENABLED, false);
  const googleChatPollIntervalMs = Math.max(
    10_000,
    parseNonNegInt(merged.GOOGLE_CHAT_POLL_INTERVAL_MS, 180_000, 'GOOGLE_CHAT_POLL_INTERVAL_MS'),
  );
  const googleChatPollWindowMs = parseNonNegInt(
    merged.GOOGLE_CHAT_POLL_WINDOW_MS,
    7_200_000,
    'GOOGLE_CHAT_POLL_WINDOW_MS',
  );
  const googleChatPollMaxSpaces = Math.max(
    1,
    parseNonNegInt(merged.GOOGLE_CHAT_POLL_MAX_SPACES, 20, 'GOOGLE_CHAT_POLL_MAX_SPACES'),
  );
  const rawPollerStateFile = (
    merged.GOOGLE_CHAT_POLLER_STATE_FILE ?? './data/google-chat-poller-state.json'
  ).trim();
  const googleChatPollerStateFile = resolve(
    cwd,
    rawPollerStateFile || './data/google-chat-poller-state.json',
  );

  // Gmail REST API ローカル定期ポーリング設定（既定 OFF・SQLite 非保存）
  const gmailPollEnabled = parseBool(merged.GMAIL_POLL_ENABLED, false);
  const gmailPollIntervalMs = Math.max(
    10_000,
    parseNonNegInt(merged.GMAIL_POLL_INTERVAL_MS, 180_000, 'GMAIL_POLL_INTERVAL_MS'),
  );
  const gmailDelayMinutes = parseNonNegInt(merged.GMAIL_DELAY_MINUTES, 30, 'GMAIL_DELAY_MINUTES');
  const gmailMaxWaitMs = hasEnvValue(merged.GMAIL_MAX_WAIT_MINUTES)
    ? parseNonNegInt(merged.GMAIL_MAX_WAIT_MINUTES, 90, 'GMAIL_MAX_WAIT_MINUTES') * 60_000
    : parseNonNegInt(merged.GMAIL_MAX_WAIT_MS, 5_400_000, 'GMAIL_MAX_WAIT_MS');
  const gmailDeliverHandled = parseBool(merged.GMAIL_DELIVER_HANDLED, true);
  const gmailBodyMaxChars = Math.max(
    100,
    parseNonNegInt(merged.GMAIL_BODY_MAX_CHARS, 4000, 'GMAIL_BODY_MAX_CHARS'),
  );
  const rawGmailTokenFile = (merged.GMAIL_OAUTH_TOKEN_FILE ?? './data/gmail-oauth.json').trim();
  const gmailOAuthTokenFile = resolve(cwd, rawGmailTokenFile || './data/gmail-oauth.json');
  const gmailOAuthClientFile = hasEnvValue(merged.GMAIL_OAUTH_CLIENT_FILE)
    ? resolve(cwd, merged.GMAIL_OAUTH_CLIENT_FILE.trim())
    : undefined;
  const rawGmailStateFile = (merged.GMAIL_POLLER_STATE_FILE ?? './data/gmail-poller-state.json').trim();
  const gmailPollerStateFile = resolve(cwd, rawGmailStateFile || './data/gmail-poller-state.json');
  const rawGmailFilterConfigFile = (
    merged.GMAIL_FILTER_CONFIG_FILE ?? './data/gmail-filter-config.json'
  ).trim();
  const gmailFilterConfigFile = resolve(
    cwd,
    rawGmailFilterConfigFile || './data/gmail-filter-config.json',
  );
  const gmailOwnerEmail = hasEnvValue(merged.GMAIL_OWNER_EMAIL)
    ? merged.GMAIL_OWNER_EMAIL.trim().toLowerCase()
    : undefined;

  const rawGmailOrcaUrl = (merged.ORCA_GMAIL_WEBHOOK_URL ?? '').trim();
  if (rawGmailOrcaUrl) {
    try {
      const parsed = new URL(rawGmailOrcaUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('http/https 以外');
      }
    } catch {
      throw new ConfigError('ORCA_GMAIL_WEBHOOK_URL が有効な http(s) URL ではありません');
    }
  }
  const gmailOrcaWebhookUrl = rawGmailOrcaUrl || undefined;

  const rawGmailOrcaSecret = (merged.ORCA_GMAIL_WEBHOOK_SECRET ?? '').trim();
  if (rawGmailOrcaSecret) {
    try {
      decodeWebhookSecret(rawGmailOrcaSecret);
    } catch {
      throw new ConfigError(
        'ORCA_GMAIL_WEBHOOK_SECRET の形式が不正です（whsec_ プレフィックス付きの有効な Base64 文字列を指定してください）',
      );
    }
  }
  const gmailOrcaWebhookSecret = rawGmailOrcaSecret || undefined;

  // 大阪大学 CLE 統合設定（既定 OFF）
  const cleEnabled = parseBool(merged.CLE_ENABLED, false);
  const cleProfileDir = resolve(
    cwd,
    (merged.CLE_PROFILE_DIR ?? './data/cle-browser-profile').trim() || './data/cle-browser-profile',
  );
  const cleCredentialsFile = resolve(
    cwd,
    (merged.CLE_CREDENTIALS_FILE ?? './data/cle-credentials.json').trim() || './data/cle-credentials.json',
  );
  const cleConfigFile = resolve(
    cwd,
    (merged.CLE_CONFIG_FILE ?? './data/cle-config.json').trim() || './data/cle-config.json',
  );
  const clePollerStateFile = resolve(
    cwd,
    (merged.CLE_POLLER_STATE_FILE ?? './data/cle-poller-state.json').trim() || './data/cle-poller-state.json',
  );
  let cleDailySyncTimeJst = '03:45';
  try {
    cleDailySyncTimeJst = parseDailySyncTimeJst(merged.CLE_DAILY_SYNC_TIME).normalized;
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }
  const rawCleOrcaUrl = (merged.ORCA_CLE_WEBHOOK_URL ?? '').trim();
  if (rawCleOrcaUrl) {
    try {
      const parsed = new URL(rawCleOrcaUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('http/https 以外');
      }
    } catch {
      throw new ConfigError('ORCA_CLE_WEBHOOK_URL が有効な http(s) URL ではありません');
    }
  }
  const cleOrcaWebhookUrl = rawCleOrcaUrl || orcaWebhookUrl || undefined;

  const rawCleOrcaSecret = (merged.ORCA_CLE_WEBHOOK_SECRET ?? '').trim();
  if (rawCleOrcaSecret) {
    try {
      decodeWebhookSecret(rawCleOrcaSecret);
    } catch {
      throw new ConfigError(
        'ORCA_CLE_WEBHOOK_SECRET の形式が不正です（whsec_ プレフィックス付きの有効な Base64 文字列を指定してください）',
      );
    }
  }
  const cleOrcaWebhookSecret = rawCleOrcaSecret || orcaWebhookSecret || undefined;

  const cleDebounceMs = parseNonNegInt(merged.CLE_DEBOUNCE_MS, 1_800_000, 'CLE_DEBOUNCE_MS');
  const cleMaxWaitMs = parseNonNegInt(merged.CLE_MAX_WAIT_MS, 5_400_000, 'CLE_MAX_WAIT_MS');
  const cleGlobalCooldownMs = parseNonNegInt(
    merged.CLE_GLOBAL_COOLDOWN_MS,
    300_000,
    'CLE_GLOBAL_COOLDOWN_MS',
  );
  const cleCourseCooldownMs = parseNonNegInt(
    merged.CLE_COURSE_COOLDOWN_MS,
    120_000,
    'CLE_COURSE_COOLDOWN_MS',
  );
  const cleAttachmentRetentionDays = parseNonNegInt(
    merged.CLE_ATTACHMENT_RETENTION_DAYS,
    90,
    'CLE_ATTACHMENT_RETENTION_DAYS',
  );
  const cleRequestIntervalMs = parseNonNegInt(
    merged.CLE_REQUEST_INTERVAL_MS,
    400,
    'CLE_REQUEST_INTERVAL_MS',
  );
  const cleBrowserPath = hasEnvValue(merged.CLE_BROWSER_PATH)
    ? merged.CLE_BROWSER_PATH.trim()
    : undefined;
  const cleBaseUrl =
    (merged.CLE_BASE_URL ?? 'https://www.cle.osaka-u.ac.jp').trim().replace(/\/+$/, '') ||
    'https://www.cle.osaka-u.ac.jp';

  const resolvedEnvFilePath =
    opts.envFile !== '__nonexistent__.env' && existsSync(envFilePath) ? envFilePath : null;
  const secretsFileRaw = (merged.SECRETS_FILE ?? '').trim();
  const secretsFile = secretsFileRaw
    ? resolve(cwd, secretsFileRaw)
    : resolvedDbFile && resolvedDbFile !== ':memory:'
      ? resolve(dirname(resolvedDbFile), 'secrets.json')
      : null;
  const authStateFileRaw = (merged.AUTH_STATE_FILE ?? '').trim();
  const authStateFile = authStateFileRaw
    ? resolve(cwd, authStateFileRaw)
    : resolvedDbFile && resolvedDbFile !== ':memory:'
      ? resolve(dirname(resolvedDbFile), 'auth-state.json')
      : null;
  const allowedExtensionIds = parseCsvList(merged.ALLOWED_EXTENSION_IDS);
  const allowedHosts = parseCsvList(merged.ALLOWED_HOSTS);
  const allowedOrigins = parseCsvList(merged.ALLOWED_ORIGINS);
  const extensionHeartbeatStalenessMs = Math.max(
    1_000,
    parseNonNegInt(
      merged.EXTENSION_HEARTBEAT_STALENESS_MS,
      DEFAULT_EXTENSION_STALENESS_MS,
      'EXTENSION_HEARTBEAT_STALENESS_MS',
    ),
  );

  // Read-Only Remote MCP 専用リスナー設定（既定 OFF・ループバック限定・ポート完全分離）
  const remoteMcpEnabled = parseBool(merged.REMOTE_MCP_ENABLED, false);
  const remoteMcpHost = parseRemoteMcpHost(merged.REMOTE_MCP_HOST);
  const remoteMcpPort = parseNonNegInt(merged.REMOTE_MCP_PORT, 48733, 'REMOTE_MCP_PORT');
  if (remoteMcpPort > 65535) {
    throw new ConfigError(`REMOTE_MCP_PORT の範囲が不正です: ${remoteMcpPort}`);
  }
  if (remoteMcpEnabled && remoteMcpPort !== 0) {
    if (remoteMcpPort === port) {
      throw new ConfigError(
        `REMOTE_MCP_PORT (${remoteMcpPort}) はメインの PORT (${port}) と重複できません`,
      );
    }
    if (googleChatWebhookEnabled && googleChatWebhookPort !== 0 && remoteMcpPort === googleChatWebhookPort) {
      throw new ConfigError(
        `REMOTE_MCP_PORT (${remoteMcpPort}) は GOOGLE_CHAT_WEBHOOK_PORT (${googleChatWebhookPort}) と重複できません`,
      );
    }
  }

  const remoteMcpAuthMode = parseRemoteMcpAuthMode(merged.REMOTE_MCP_AUTH_MODE);
  const rawTeamDomain = (merged.REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN ?? '').trim();
  const remoteMcpCfAccessTeamDomain = rawTeamDomain
    ? normalizeTeamDomainForConfig(rawTeamDomain)
    : undefined;
  const remoteMcpCfAccessAud = (merged.REMOTE_MCP_CF_ACCESS_AUD ?? '').trim() || undefined;
  const remoteMcpAllowedEmails = parseCsvList(merged.REMOTE_MCP_ALLOWED_EMAILS).map((e) =>
    e.toLowerCase(),
  );
  const remoteMcpGatewayToken = (merged.REMOTE_MCP_GATEWAY_TOKEN ?? '').trim() || undefined;
  const remoteMcpAllowedHosts = parseCsvList(merged.REMOTE_MCP_ALLOWED_HOSTS);
  const remoteMcpMaxResponseBytes = Math.max(
    1024,
    parseNonNegInt(
      merged.REMOTE_MCP_MAX_RESPONSE_BYTES,
      262_144,
      'REMOTE_MCP_MAX_RESPONSE_BYTES',
    ),
  );
  const remoteMcpRateLimitPerMin = Math.max(
    1,
    parseNonNegInt(
      merged.REMOTE_MCP_RATE_LIMIT_PER_MIN,
      120,
      'REMOTE_MCP_RATE_LIMIT_PER_MIN',
    ),
  );
  const remoteMcpJwksCacheTtlMs = Math.max(
    1000,
    parseNonNegInt(
      merged.REMOTE_MCP_JWKS_CACHE_TTL_MS,
      600_000,
      'REMOTE_MCP_JWKS_CACHE_TTL_MS',
    ),
  );

  if (remoteMcpEnabled) {
    if (remoteMcpAuthMode === 'cloudflare_access') {
      if (!remoteMcpCfAccessTeamDomain) {
        throw new ConfigError(
          'REMOTE_MCP_ENABLED=true (cloudflare_access) の場合は REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN を設定してください',
        );
      }
      if (!remoteMcpCfAccessAud) {
        throw new ConfigError(
          'REMOTE_MCP_ENABLED=true (cloudflare_access) の場合は REMOTE_MCP_CF_ACCESS_AUD を設定してください',
        );
      }
      if (remoteMcpAllowedEmails.length === 0) {
        throw new ConfigError(
          'REMOTE_MCP_ENABLED=true (cloudflare_access) の場合は REMOTE_MCP_ALLOWED_EMAILS に 1 件以上のメールアドレスを設定してください',
        );
      }
    } else if (remoteMcpAuthMode === 'gateway_token') {
      if (!remoteMcpGatewayToken || remoteMcpGatewayToken.length < 16) {
        throw new ConfigError(
          'REMOTE_MCP_ENABLED=true (gateway_token) の場合は REMOTE_MCP_GATEWAY_TOKEN に 16 文字以上のシークレットを設定してください',
        );
      }
      if (remoteMcpGatewayToken === bridgeToken) {
        throw new ConfigError(
          'セキュリティポリシーにより REMOTE_MCP_GATEWAY_TOKEN に BRIDGE_TOKEN と同じ値は使用できません',
        );
      }
    }
  }

  return {
    host: '127.0.0.1',
    port,
    bridgeToken,
    tokenAutoGenerated,
    orcaWebhookUrl,
    orcaWebhookSecret,
    dryRun: parseBool(merged.DRY_RUN, false),
    filter: effectiveFilter,
    unrepliedDelayMs: effectiveTiming.unrepliedDelayMs,
    unrepliedMaxWaitMs: effectiveTiming.maxWaitMs,
    debounceMs: effectiveTiming.unrepliedDelayMs,
    maxWaitMs: effectiveTiming.maxWaitMs,
    pendingMaxAgeMs: effectiveTiming.pendingMaxAgeMs,
    startupGraceMs: effectiveTiming.startupGraceMs,
    reactionCancelScope: effectiveTiming.reactionCancelScope,
    deliverHandled: effectiveTiming.deliverHandled,
    timingOverrides: effectiveTiming.overrides ?? {},
    usedLegacyDebounce,
    filtersFilePath,
    filtersTargetPath,
    rawFilters,
    envFilterOverrides,
    envTimingOverrides,
    envAttachmentOverrides,
    overriddenByEnv,
    dbFile: resolvedDbFile,
    dbRetentionDays,
    historyFile: resolvedHistoryFile,
    pendingFile: pendingFileRaw ? resolve(cwd, pendingFileRaw) : null,
    historyMaxPerConversation: Math.max(
      1,
      parseNonNegInt(merged.HISTORY_MAX_PER_CONVERSATION, 100, 'HISTORY_MAX_PER_CONVERSATION'),
    ),
    historyMaxConversations: Math.max(
      1,
      parseNonNegInt(merged.HISTORY_MAX_CONVERSATIONS, 200, 'HISTORY_MAX_CONVERSATIONS'),
    ),
    webhookMaxAttempts: Math.max(1, parseNonNegInt(merged.WEBHOOK_MAX_ATTEMPTS, 5, 'WEBHOOK_MAX_ATTEMPTS')),
    webhookContextMaxMessages: parseNonNegInt(
      merged.WEBHOOK_CONTEXT_MAX_MESSAGES,
      12,
      'WEBHOOK_CONTEXT_MAX_MESSAGES',
    ),
    webhookContextMaxChars: Math.max(
      100,
      parseNonNegInt(merged.WEBHOOK_CONTEXT_MAX_CHARS, 3000, 'WEBHOOK_CONTEXT_MAX_CHARS'),
    ),
    attachmentAutoDownload,
    attachmentsDir,
    attachmentMaxBytes,
    attachmentRetentionDays,
    attachmentMaxTotalBytes,
    googleChatWebhook: {
      enabled: googleChatWebhookEnabled,
      host: googleChatWebhookHost,
      port: googleChatWebhookPort,
      pathSecret: googleChatWebhookPathSecret,
      ...(googleChatWebhookBodyToken ? { bodyToken: googleChatWebhookBodyToken } : {}),
      debounceMs: googleChatDebounceMs,
      maxWaitMs: googleChatMaxWaitMs,
      ...(googleChatOrcaWebhookUrl ? { orcaWebhookUrl: googleChatOrcaWebhookUrl } : {}),
      ...(googleChatOrcaWebhookSecret ? { orcaWebhookSecret: googleChatOrcaWebhookSecret } : {}),
      precheckEnabled: googleChatPrecheckEnabled,
      oauthTokenFile: googleChatOAuthTokenFile,
      ...(googleChatOAuthClientFile ? { oauthClientFile: googleChatOAuthClientFile } : {}),
      ...(googleChatOwnerUserId ? { ownerUserId: googleChatOwnerUserId } : {}),
      ...(googleChatOwnerEmail ? { ownerEmail: googleChatOwnerEmail } : {}),
      pingLookbackMs: googleChatPingLookbackMs,
      pingMaxSpaces: googleChatPingMaxSpaces,
      includeMentionAll: googleChatIncludeMentionAll,
    },
    googleChatPoller: {
      enabled: googleChatPollEnabled,
      intervalMs: googleChatPollIntervalMs,
      windowMs: googleChatPollWindowMs,
      maxSpaces: googleChatPollMaxSpaces,
      stateFile: googleChatPollerStateFile,
      debounceMs: googleChatDebounceMs,
      maxWaitMs: googleChatMaxWaitMs,
      deliverHandled: googleChatPollerDeliverHandled,
      includeMentionAll: googleChatIncludeMentionAll,
      oauthTokenFile: googleChatOAuthTokenFile,
      ...(googleChatOwnerUserId ? { ownerUserId: googleChatOwnerUserId } : {}),
      ...(googleChatOwnerEmail ? { ownerEmail: googleChatOwnerEmail } : {}),
      ...(googleChatOrcaWebhookUrl ? { orcaWebhookUrl: googleChatOrcaWebhookUrl } : {}),
      ...(googleChatOrcaWebhookSecret ? { orcaWebhookSecret: googleChatOrcaWebhookSecret } : {}),
    },
    gmailPoller: {
      enabled: gmailPollEnabled,
      intervalMs: gmailPollIntervalMs,
      delayMinutes: gmailDelayMinutes,
      maxWaitMs: gmailMaxWaitMs,
      deliverHandled: gmailDeliverHandled,
      bodyMaxChars: gmailBodyMaxChars,
      oauthTokenFile: gmailOAuthTokenFile,
      ...(gmailOAuthClientFile ? { oauthClientFile: gmailOAuthClientFile } : {}),
      stateFile: gmailPollerStateFile,
      filterConfigFile: gmailFilterConfigFile,
      ...(gmailOwnerEmail ? { ownerEmail: gmailOwnerEmail } : {}),
      ...(gmailOrcaWebhookUrl ? { orcaWebhookUrl: gmailOrcaWebhookUrl } : {}),
      ...(gmailOrcaWebhookSecret ? { orcaWebhookSecret: gmailOrcaWebhookSecret } : {}),
    },
    cle: {
      enabled: cleEnabled,
      profileDir: cleProfileDir,
      credentialsFile: cleCredentialsFile,
      configFile: cleConfigFile,
      pollerStateFile: clePollerStateFile,
      dailySyncTimeJst: cleDailySyncTimeJst,
      ...(cleOrcaWebhookUrl ? { orcaWebhookUrl: cleOrcaWebhookUrl } : {}),
      ...(cleOrcaWebhookSecret ? { orcaWebhookSecret: cleOrcaWebhookSecret } : {}),
      debounceMs: cleDebounceMs,
      maxWaitMs: cleMaxWaitMs,
      globalCooldownMs: cleGlobalCooldownMs,
      courseCooldownMs: cleCourseCooldownMs,
      attachmentRetentionDays: cleAttachmentRetentionDays,
      requestIntervalMs: cleRequestIntervalMs,
      ...(cleBrowserPath ? { browserPath: cleBrowserPath } : {}),
      baseUrl: cleBaseUrl,
    },
    secretsFile,
    authStateFile,
    envFilePath: resolvedEnvFilePath,
    allowedExtensionIds,
    allowedHosts,
    allowedOrigins,
    extensionHeartbeatStalenessMs,
    remoteMcp: {
      enabled: remoteMcpEnabled,
      host: remoteMcpHost,
      port: remoteMcpPort,
      authMode: remoteMcpAuthMode,
      ...(remoteMcpCfAccessTeamDomain ? { cfAccessTeamDomain: remoteMcpCfAccessTeamDomain } : {}),
      ...(remoteMcpCfAccessAud ? { cfAccessAud: remoteMcpCfAccessAud } : {}),
      allowedEmails: remoteMcpAllowedEmails,
      ...(remoteMcpGatewayToken ? { gatewayToken: remoteMcpGatewayToken } : {}),
      allowedHosts: remoteMcpAllowedHosts,
      maxResponseBytes: remoteMcpMaxResponseBytes,
      rateLimitPerMin: remoteMcpRateLimitPerMin,
      jwksCacheTtlMs: remoteMcpJwksCacheTtlMs,
    },
  };
}
