import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { PollerRuntimeState, SecretMetadata } from '@orca-social-bridge/application';
import {
  collectVaultWebhookBots,
  extractDeliverTargetsFromRoutingTable,
  isUuidString,
  mergeBotDirectoryEntries,
  resolveBotDisplayName,
  resolveCanonicalBotId,
  resolveEffectiveWebhookBotOptIn,
  type BotDirectoryConfig,
  type BotDirectoryEntry,
  type RoutingTable,
  type WebhookBotOptInConfig,
  type WebhookTargetsConfig,
} from '@orca-social-bridge/domain';
import type { DiscoveredOrcaBot, DiscoveredOrcaWebhookHook } from '@orca-social-bridge/infra-sqlite';
import type { ExtensionLiveStatus } from '../adapters/extension-heartbeat.js';
import type { McpClientTelemetryRecord } from './mcp-registry.js';

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: { timeoutMs: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { timeout: options.timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code)
            : 1;
          resolve({
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : err.message,
            exitCode: code,
          });
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          exitCode: 0,
        });
      },
    );
  });
}

export interface OrcaBotInfo {
  id?: string;
  name: string;
  status?: string;
}

export interface OrcaAutomationInfo {
  id: string;
  name?: string;
  botId?: string;
  bot?: string;
  enabled: boolean;
  triggerType?: string;
}

export interface OrcaWebhookInfo {
  id?: string;
  botId?: string;
  bot: string;
  automationId?: string;
  name?: string;
  enabled?: boolean;
  target?: string;
}

export interface OrcaBotToolsInfo {
  botId?: string;
  bot: string;
  own: string[];
  inherited: string[];
  problems: string[];
}

export interface LocalBotHomeInfo {
  id: string;
  name: string;
  folderSlug: string;
}

export interface AgentMcpServerSummary {
  name: string;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  urlDisplay: string | null;
  command: string | null;
  disabledTools: string[];
  disabled: boolean;
}

export interface AgentSkillSummary {
  plugin: string;
  name: string;
  description: string;
}

export interface TopologyWarning {
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  entityId?: string;
}

export interface TopologyNode {
  id: string;
  kind: 'source' | 'router' | 'bot' | 'mcp_server' | 'skill' | 'daemon';
  label: string;
  status: string;
  meta: Record<string, unknown>;
}

export interface TopologyEdge {
  from: string;
  to: string;
  kind: 'ingests' | 'routes_to' | 'delivers_webhook' | 'queries_mcp' | 'uses_skill';
  label?: string;
}

export interface TopologyWebhookOptInSummary {
  explicit: boolean;
  optInBotIds: string[];
}

export interface OrcaTopologySnapshot {
  inspectedAt: string;
  cached: boolean;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  warnings: TopologyWarning[];
  webhookOptIn: TopologyWebhookOptInSummary;
  botDirectory: Record<string, BotDirectoryEntry>;
  extension: ExtensionLiveStatus | null;
  pollers: PollerRuntimeState[];
  mcpClients: McpClientTelemetryRecord[];
  orca: {
    available: boolean;
    bots: OrcaBotInfo[];
    automations: OrcaAutomationInfo[];
    webhooksByBot: Record<string, OrcaWebhookInfo[]>;
    toolsByBot: Record<string, OrcaBotToolsInfo>;
  };
  agent: {
    mcpServers: AgentMcpServerSummary[];
    skills: AgentSkillSummary[];
  };
}

export interface OrcaTopologyInspectorOptions {
  execRunner?: ExecFileRunner;
  orcaBinary?: string;
  orcaBotsDir?: string;
  cliTimeoutMs?: number;
  cacheTtlMs?: number;
  agentMcpConfigPath?: string;
  agentPluginsDir?: string;
  nowMs?: () => number;
  getExtensionStatus?: () => ExtensionLiveStatus;
  getPollersStatus?: () => Promise<PollerRuntimeState[]> | PollerRuntimeState[];
  getRoutingTable?: () => Promise<RoutingTable> | RoutingTable;
  getWebhookBotOptIn?: () => Promise<WebhookBotOptInConfig | null> | WebhookBotOptInConfig | null;
  getBotDirectory?: () => Promise<BotDirectoryConfig | null> | BotDirectoryConfig | null;
  getWebhookTargets?: () => Promise<WebhookTargetsConfig | null> | WebhookTargetsConfig | null;
  onBotDirectorySync?: (bots: Record<string, BotDirectoryEntry>) => Promise<void> | void;
  getVaultSecretsMetadata?: () => Promise<SecretMetadata[]> | SecretMetadata[];
  getMcpClients?: () => McpClientTelemetryRecord[];
}

function tryParseJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function sanitizeServerUrlDisplay(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return null;
  try {
    const u = new URL(rawUrl.trim());
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

function parseSkillFrontmatter(content: string, fallbackName: string): { name: string; description: string } {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { name: fallbackName, description: '' };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { name: fallbackName, description: '' };
  }
  const block = normalized.slice(4, endIdx);
  let name = fallbackName;
  let description = '';

  for (const line of block.split('\n')) {
    const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    let val = match[2]!.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === 'name' && val) name = val;
    if (key === 'description' && val) description = val;
  }

  return { name, description };
}

function unwrapOrcaResult(parsed: unknown): unknown {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'result' in parsed) {
    const inner = (parsed as { result?: unknown }).result;
    if (inner !== undefined) return inner;
  }
  return parsed;
}

function parseOrcaBots(stdout: string): OrcaBotInfo[] {
  const parsed = unwrapOrcaResult(tryParseJson(stdout));
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { bots?: unknown }).bots)
      ? (parsed as { bots: unknown[] }).bots
      : null;

  if (rawList) {
    const out: OrcaBotInfo[] = [];
    for (const item of rawList) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ name: item.trim() });
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const name = typeof obj.name === 'string' ? obj.name : typeof obj.id === 'string' ? obj.id : '';
        if (name.trim()) {
          const status =
            typeof obj.status === 'string'
              ? obj.status
              : typeof obj.paused === 'boolean'
                ? (obj.paused ? 'paused' : 'active')
                : undefined;
          out.push({
            ...(typeof obj.id === 'string' && obj.id.trim() ? { id: obj.id.trim() } : {}),
            name: name.trim(),
            ...(status ? { status } : {}),
          });
        }
      }
    }
    return out;
  }

  // Fallback plain-text table / line list parsing
  const out: OrcaBotInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('NAME') || line.startsWith('---')) continue;
    const token = line.split(/\s+/)[0];
    if (token && /^[a-zA-Z0-9._-]+$/.test(token)) {
      out.push({ name: token });
    }
  }
  return out;
}

function parseOrcaAutomations(
  stdout: string,
  botNameById: ReadonlyMap<string, string> = new Map(),
  botIdByName: ReadonlyMap<string, string> = new Map(),
): OrcaAutomationInfo[] {
  const parsed = unwrapOrcaResult(tryParseJson(stdout));
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { automations?: unknown }).automations)
      ? (parsed as { automations: unknown[] }).automations
      : [];

  const out: OrcaAutomationInfo[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id : typeof obj.name === 'string' ? obj.name : '';
    if (!id) continue;
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : obj.status !== 'disabled';

    let botId: string | undefined;
    let botName: string | undefined;
    if (typeof obj.bot === 'string' && obj.bot.trim()) {
      const rawBot = obj.bot.trim();
      if (botNameById.has(rawBot)) {
        botId = rawBot;
        botName = botNameById.get(rawBot);
      } else {
        botId = botIdByName.get(rawBot);
        botName = rawBot;
      }
    } else if (obj.bot && typeof obj.bot === 'object' && !Array.isArray(obj.bot)) {
      const rawBotId = (obj.bot as { botId?: unknown }).botId;
      if (typeof rawBotId === 'string' && rawBotId.trim()) {
        botId = rawBotId.trim();
        botName = botNameById.get(botId) ?? botId;
      }
    } else if (typeof obj.botId === 'string' && obj.botId.trim()) {
      botId = obj.botId.trim();
      botName = botNameById.get(botId) ?? botId;
    }

    let triggerType: string | undefined =
      typeof obj.trigger === 'string'
        ? obj.trigger
        : typeof obj.triggerType === 'string'
          ? obj.triggerType
          : undefined;
    if (!triggerType && Array.isArray(obj.on) && obj.on.length > 0) {
      const firstOn = obj.on[0];
      if (firstOn && typeof firstOn === 'object' && typeof (firstOn as { source?: unknown }).source === 'string') {
        triggerType = (firstOn as { source: string }).source;
      }
    }
    if (!triggerType && typeof obj.rrule === 'string' && obj.rrule.length > 0) {
      triggerType = 'cron';
    }

    out.push({
      id,
      ...(typeof obj.name === 'string' ? { name: obj.name } : {}),
      ...(botId ? { botId } : {}),
      ...(botName ? { bot: botName } : {}),
      enabled,
      ...(triggerType ? { triggerType } : {}),
    });
  }
  return out;
}

function parseOrcaWebhooks(
  botKey: string,
  botDisplayName: string,
  stdout: string,
): OrcaWebhookInfo[] {
  const parsed = unwrapOrcaResult(tryParseJson(stdout));
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? Array.isArray((parsed as { webhooks?: unknown }).webhooks)
        ? (parsed as { webhooks: unknown[] }).webhooks
        : Array.isArray((parsed as { hooks?: unknown }).hooks)
          ? (parsed as { hooks: unknown[] }).hooks
          : []
      : [];

  const out: OrcaWebhookInfo[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.hookId === 'string' ? obj.hookId : typeof obj.id === 'string' ? obj.id : undefined;
    const automationId =
      typeof obj.automationId === 'string' && obj.automationId.trim()
        ? obj.automationId.trim()
        : undefined;
    const name =
      typeof obj.automationName === 'string'
        ? obj.automationName
        : typeof obj.name === 'string'
          ? obj.name
          : undefined;
    const enabled =
      typeof obj.enabled === 'boolean'
        ? obj.enabled
        : typeof obj.state === 'string'
          ? obj.state === 'live'
          : undefined;
    out.push({
      botId: botKey,
      bot: botDisplayName,
      ...(id ? { id } : {}),
      ...(automationId ? { automationId } : {}),
      ...(name ? { name } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(typeof obj.url === 'string' ? { target: sanitizeServerUrlDisplay(obj.url) ?? 'configured' } : {}),
    });
  }
  return out;
}

function parseOrcaBotTools(
  botKey: string,
  botDisplayName: string,
  stdout: string,
): OrcaBotToolsInfo {
  const parsed = unwrapOrcaResult(tryParseJson(stdout));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { botId: botKey, bot: botDisplayName, own: [], inherited: [], problems: [] };
  }
  const obj = parsed as Record<string, unknown>;
  const normalizeList = (raw: unknown): string[] => {
    if (Array.isArray(raw)) {
      return raw
        .map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            return String(rec.name ?? rec.id ?? rec.message ?? '');
          }
          return '';
        })
        .filter((s) => s.length > 0);
    }
    if (raw && typeof raw === 'object') {
      return Object.entries(raw as Record<string, unknown>)
        .map(([k, v]) => (typeof v === 'string' ? `${k}: ${v}` : k))
        .filter((s) => s.length > 0);
    }
    return [];
  };

  return {
    botId: botKey,
    bot: botDisplayName,
    own: normalizeList(obj.own),
    inherited: normalizeList(obj.inherited),
    problems: normalizeList(obj.problems),
  };
}

/**
 * Inspects Orca CLI (bots, automations, webhooks, tools), local `~/.orca/bots/<slug>/bot.json`
 * metadata (read-only fallback), and local AI agent MCP config & plugin skills
 * with strict secret redaction, combining them with live daemon telemetry into a unified
 * Bot-UUID-keyed topology graph.
 */
function canonicalizeMcpClients(
  clients: ReadonlyArray<McpClientTelemetryRecord>,
  canonBot: (rawId: string) => string,
): { list: McpClientTelemetryRecord[]; byBot: Map<string, McpClientTelemetryRecord> } {
  const byBot = new Map<string, McpClientTelemetryRecord>();
  for (const client of clients) {
    if (client.botId === 'unknown') {
      byBot.set('unknown', structuredClone(client));
      continue;
    }
    const cid = canonBot(client.botId);
    const prev = byBot.get(cid);
    if (!prev) {
      byBot.set(cid, { ...structuredClone(client), botId: cid });
    } else {
      const totalCalls = prev.totalCalls + client.totalCalls;
      const totalErrors = prev.totalErrors + client.totalErrors;
      const totalLatencyMs = prev.totalLatencyMs + client.totalLatencyMs;
      const mergedTools = { ...structuredClone(prev.tools) };
      for (const [toolName, stats] of Object.entries(client.tools ?? {})) {
        const prevTool = Object.hasOwn(mergedTools, toolName) ? mergedTools[toolName] : undefined;
        if (!prevTool) {
          mergedTools[toolName] = { ...stats };
        } else {
          mergedTools[toolName] = {
            calls: prevTool.calls + stats.calls,
            errors: prevTool.errors + stats.errors,
            sumLatencyMs: prevTool.sumLatencyMs + stats.sumLatencyMs,
            lastCalledAt:
              stats.lastCalledAt > prevTool.lastCalledAt ? stats.lastCalledAt : prevTool.lastCalledAt,
          };
        }
      }
      byBot.set(cid, {
        ...prev,
        totalCalls,
        totalErrors,
        totalLatencyMs,
        avgLatencyMs: totalCalls > 0 ? Math.round(totalLatencyMs / totalCalls) : 0,
        lastCalledAt:
          client.lastCalledAt > prev.lastCalledAt ? client.lastCalledAt : prev.lastCalledAt,
        lastMethod:
          client.lastCalledAt > prev.lastCalledAt ? client.lastMethod : prev.lastMethod,
        tools: mergedTools,
      });
    }
  }
  const list = [...byBot.values()].sort((a, b) => b.lastCalledAt.localeCompare(a.lastCalledAt));
  return { list, byBot };
}

export class OrcaTopologyInspector {
  private readonly execRunner: ExecFileRunner;
  private readonly orcaBinary: string;
  private readonly orcaBotsDir: string;
  private readonly cliTimeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly agentMcpConfigPath: string;
  private readonly agentPluginsDir: string;
  private readonly nowMsFn: () => number;

  private cachedAtMs: number | null = null;
  private cachedSnapshot: OrcaTopologySnapshot | null = null;

  constructor(private readonly options: OrcaTopologyInspectorOptions = {}) {
    this.execRunner = options.execRunner ?? defaultExecFileRunner;
    this.orcaBinary = options.orcaBinary ?? 'orca';
    const home = homedir();
    this.orcaBotsDir =
      options.orcaBotsDir !== undefined
        ? options.orcaBotsDir
        : options.execRunner
          ? ''
          : join(home, '.orca', 'bots');
    this.cliTimeoutMs = Math.max(500, options.cliTimeoutMs ?? 5_000);
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 60_000);
    this.agentMcpConfigPath = options.agentMcpConfigPath ?? join(home, '.gemini', 'config', 'mcp_config.json');
    this.agentPluginsDir = options.agentPluginsDir ?? join(home, '.gemini', 'config', 'plugins');
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  invalidateCache(): void {
    this.cachedAtMs = null;
    this.cachedSnapshot = null;
  }

  /**
   * Read-only discovery of local `~/.orca/bots/<slug>/bot.json` (reading ONLY id, name, folderSlug).
   * Never reads secrets, tokens, or unrelated files.
   */
  discoverLocalBotHomes(): LocalBotHomeInfo[] {
    if (!this.orcaBotsDir || !existsSync(this.orcaBotsDir)) {
      return [];
    }
    const out: LocalBotHomeInfo[] = [];
    try {
      const entries = readdirSync(this.orcaBotsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const botJsonPath = join(this.orcaBotsDir, entry.name, 'bot.json');
        if (!existsSync(botJsonPath)) continue;
        try {
          const parsed = JSON.parse(readFileSync(botJsonPath, 'utf8')) as Record<string, unknown>;
          const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
          const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
          if (id && name) {
            out.push({ id, name, folderSlug: entry.name });
          }
        } catch {
          // Ignore malformed bot.json
        }
      }
    } catch {
      // Ignore unreadable bots directory
    }
    return out;
  }

  async inspect(options: { refresh?: boolean } = {}): Promise<OrcaTopologySnapshot> {
    const nowMs = this.nowMsFn();
    if (
      !options.refresh &&
      this.cachedSnapshot &&
      this.cachedAtMs !== null &&
      nowMs - this.cachedAtMs < this.cacheTtlMs
    ) {
      const snapshot = structuredClone(this.cachedSnapshot);
      const liveExtension = this.options.getExtensionStatus?.() ?? null;
      const livePollers = (await this.options.getPollersStatus?.()) ?? snapshot.pollers;
      const rawMcpClients = this.options.getMcpClients?.() ?? snapshot.mcpClients;
      const dirForCache = snapshot.botDirectory ?? {};
      const { list: canonCachedClients } = canonicalizeMcpClients(rawMcpClients, (rawId) =>
        resolveCanonicalBotId(rawId, dirForCache),
      );
      snapshot.extension = liveExtension;
      snapshot.pollers = livePollers;
      snapshot.mcpClients = canonCachedClients;
      if (liveExtension) {
        const discordNode = snapshot.nodes.find((n) => n.id === 'source:discord');
        if (discordNode) {
          discordNode.status = liveExtension.stage;
          discordNode.meta = {
            stage: liveExtension.stage,
            connectionStatus: liveExtension.connectionStatus,
            degraded: liveExtension.degraded,
            lastHeartbeatAgeMs: liveExtension.lastHeartbeatAgeMs,
            cdpAttachedCount: liveExtension.cdpAttachedCount,
            gatewayReadyCount: liveExtension.gatewayReadyCount,
            tabsCount: liveExtension.tabsCount,
            attachedTabId: liveExtension.attachedTabId,
          };
        }
      }
      return {
        ...snapshot,
        cached: true,
      };
    }

    const warnings: TopologyWarning[] = [];

    const pollers = (await this.options.getPollersStatus?.()) ?? [];
    const routingTable = (await this.options.getRoutingTable?.()) ?? {
      version: 1,
      defaultAction: { type: 'store_only' as const },
      rules: [],
    };
    const storedOptIn = (await this.options.getWebhookBotOptIn?.()) ?? null;
    const storedDir = (await this.options.getBotDirectory?.()) ?? null;
    const webhookTargets = (await this.options.getWebhookTargets?.()) ?? null;
    const secretMeta = (await this.options.getVaultSecretsMetadata?.()) ?? [];
    const mcpClients = this.options.getMcpClients?.() ?? [];

    const localHomes = this.discoverLocalBotHomes();
    const folderByBotId = new Map(localHomes.map((h) => [h.id, h.folderSlug]));
    const orca = await this.inspectOrcaCli(warnings);
    const agent = this.inspectAgentLocalReadOnly();
    const extension = this.options.getExtensionStatus?.() ?? null;

    const nowIso = new Date(nowMs).toISOString();
    const observedForDir = orca.available
      ? orca.bots.map((b) => ({
          id: b.id,
          name: b.name,
          status: b.status,
          ...(b.id && folderByBotId.has(b.id) ? { folderSlug: folderByBotId.get(b.id) } : {}),
        }))
      : localHomes.map((h) => ({
          id: h.id,
          name: h.name,
          folderSlug: h.folderSlug,
        }));

    const mergedDir = mergeBotDirectoryEntries(
      storedDir?.bots ?? {},
      observedForDir,
      nowIso,
      { markUnseenMissing: orca.available },
    );
    const botDirectory = mergedDir.bots;
    if (mergedDir.changed && this.options.onBotDirectorySync) {
      try {
        await this.options.onBotDirectorySync(botDirectory);
      } catch {
        warnings.push({
          code: 'bot_directory_sync_failed',
          severity: 'warning',
          message: 'Failed to persist synced Orca Bot directory; using in-memory topology snapshot.',
        });
      }
    }

    const canonBot = (rawId: string): string => resolveCanonicalBotId(rawId, botDirectory);

    // Collect target bots and webhookRef -> targetBotId correlations from Smart Router rules
    const { ruleTargetBots: rawRuleTargetBots, webhookRefToBot: rawWebhookRefToBot } =
      extractDeliverTargetsFromRoutingTable(routingTable);

    const ruleTargetBots = new Set<string>([...rawRuleTargetBots].map(canonBot));
    const webhookRefToBot = new Map<string, string>();
    for (const [ref, botId] of rawWebhookRefToBot.entries()) {
      webhookRefToBot.set(ref, canonBot(botId));
    }

    const requiredWebhookRefs = new Map<string, { targetBotId: string; ruleName: string }>();
    for (const rule of routingTable.rules) {
      if (rule.enabled && rule.action.type === 'deliver' && !requiredWebhookRefs.has(rule.action.webhookRef)) {
        requiredWebhookRefs.set(rule.action.webhookRef, {
          targetBotId: canonBot(rule.action.targetBotId),
          ruleName: rule.name,
        });
      }
    }
    if (
      routingTable.defaultAction.type === 'deliver' &&
      !requiredWebhookRefs.has(routingTable.defaultAction.webhookRef)
    ) {
      requiredWebhookRefs.set(routingTable.defaultAction.webhookRef, {
        targetBotId: canonBot(routingTable.defaultAction.targetBotId),
        ruleName: 'Default Fallback Action',
      });
    }

    // Collect configured Vault webhooks (`webhook.<ref>.url`), correlated to canonical targetBotId
    const { vaultWebhookBots: rawVaultBots, vaultSecretBots: rawVaultSecretBots } =
      collectVaultWebhookBots(secretMeta, webhookRefToBot, webhookTargets?.targets ?? {});
    const vaultWebhookBots = new Set<string>([...rawVaultBots].map(canonBot));
    const vaultSecretBots = new Set<string>([...rawVaultSecretBots].map(canonBot));

    const vaultWebhookRefs = new Set<string>();
    for (const meta of secretMeta) {
      const m = /^webhook\.(.+)\.url$/.exec(meta.key);
      if (m && meta.configured) {
        vaultWebhookRefs.add(m[1]!);
      }
    }

    // Resolve explicit opt-in or legacy auto-inheritance from Vault + routing rules
    const rawOptInState = resolveEffectiveWebhookBotOptIn({
      storedConfig: storedOptIn,
      vaultWebhookBots,
      ruleTargetBots,
    });
    const canonicalOptInIds: string[] = [];
    const seenOptIn = new Set<string>();
    for (const rawId of rawOptInState.optInBotIds) {
      const cid = canonBot(rawId);
      if (!seenOptIn.has(cid)) {
        seenOptIn.add(cid);
        canonicalOptInIds.push(cid);
      }
    }
    const optInState: TopologyWebhookOptInSummary & { optInSet: Set<string> } = {
      explicit: rawOptInState.explicit,
      optInBotIds: canonicalOptInIds,
      optInSet: seenOptIn,
    };

    const { list: normalizedMcpClients, byBot: mcpClientByBot } = canonicalizeMcpClients(
      mcpClients,
      canonBot,
    );

    const orcaBotByKey = new Map<string, OrcaBotInfo>();
    const orcaWebhooksByCanonId = new Map<string, OrcaWebhookInfo[]>();
    const orcaToolsByCanonId = new Map<string, OrcaBotToolsInfo>();
    for (const b of orca.bots) {
      const rawKey = b.id ?? b.name;
      const canonKey = canonBot(rawKey);
      orcaBotByKey.set(canonKey, b);
      if (Object.hasOwn(orca.webhooksByBot, rawKey)) {
        const prev = orcaWebhooksByCanonId.get(canonKey) ?? [];
        orcaWebhooksByCanonId.set(canonKey, [...prev, ...(orca.webhooksByBot[rawKey] ?? [])]);
      }
      if (Object.hasOwn(orca.toolsByBot, rawKey)) {
        orcaToolsByCanonId.set(canonKey, orca.toolsByBot[rawKey]!);
      }
    }

    // Build unified bot set keyed by canonical ID (`bot.id` UUID when available, else name)
    const allBots = new Set<string>([
      ...orca.bots.map((b) => canonBot(b.id ?? b.name)),
      ...optInState.optInBotIds,
      ...vaultWebhookBots,
      ...ruleTargetBots,
      ...orca.automations
        .filter((a) => Boolean(a.botId ?? a.bot) && a.triggerType === 'webhook')
        .map((a) => canonBot(a.botId ?? a.bot!)),
      ...mcpClientByBot.keys(),
    ]);

    // Drift detection (opt-in aware, keyed by canonical Bot ID, display-name resolved in messages)
    for (const botId of allBots) {
      const orcaBot = orcaBotByKey.get(botId);
      const displayName = resolveBotDisplayName(botId, botDirectory, orcaBot?.name);
      const isOptedIn = optInState.optInSet.has(botId);
      const hasVaultUrl = vaultWebhookBots.has(botId);
      const isRuleTarget = ruleTargetBots.has(botId);
      const orcaHooks = orcaWebhooksByCanonId.get(botId) ?? [];
      const botAutomations = orca.automations.filter(
        (a) => canonBot(a.botId ?? a.bot ?? '') === botId,
      );
      const botWebhookAutomations = botAutomations.filter((a) => a.triggerType === 'webhook');
      const hasOrcaWebhook = orcaHooks.length > 0 || botWebhookAutomations.length > 0;
      const clientStats = mcpClientByBot.get(botId);

      if (isOptedIn) {
        if (orca.available && !orcaBot && isUuidString(botId)) {
          warnings.push({
            code: 'opted_in_bot_missing_in_orca',
            severity: 'error',
            message: `Opted-in bot "${displayName}" (${botId}) was not found in Orca.`,
            entityId: botId,
          });
        }

        let emittedMissingRuleRef = false;
        for (const [webhookRef, info] of requiredWebhookRefs.entries()) {
          if (info.targetBotId === botId && !vaultWebhookRefs.has(webhookRef)) {
            emittedMissingRuleRef = true;
            warnings.push({
              code: 'rule_target_missing_vault_webhook',
              severity: 'warning',
              message: `Routing rule "${info.ruleName}" targets bot "${displayName}" via webhookRef "${webhookRef}", but no webhook URL is configured in Vault for "${webhookRef}".`,
              entityId: info.targetBotId,
            });
          }
        }
        if (!emittedMissingRuleRef && isRuleTarget && !hasVaultUrl) {
          warnings.push({
            code: 'rule_target_missing_vault_webhook',
            severity: 'warning',
            message: `Routing rule targets bot "${displayName}", but no webhook URL is configured in Vault.`,
            entityId: botId,
          });
        } else if (!emittedMissingRuleRef && !hasVaultUrl) {
          warnings.push(
            hasOrcaWebhook
              ? {
                  code: 'opted_in_bot_missing_vault_webhook',
                  severity: 'warning',
                  message: `Opted-in bot "${displayName}" has an Orca webhook, but no webhook URL is configured in Daemon Vault.`,
                  entityId: botId,
                }
              : {
                  code: 'opted_in_bot_missing_webhook',
                  severity: 'warning',
                  message: `Opted-in bot "${displayName}" has no webhook configured in Daemon Vault or Orca.`,
                  entityId: botId,
                },
          );
        }

        if (orca.available && hasVaultUrl) {
          if (!hasOrcaWebhook) {
            warnings.push({
              code: 'vault_webhook_missing_orca_automation',
              severity: 'warning',
              message: `Daemon has a webhook configured for opted-in bot "${displayName}", but no webhook automation was found in Orca.`,
              entityId: botId,
            });
          } else if (
            (botWebhookAutomations.length > 0 && botWebhookAutomations.every((a) => !a.enabled)) ||
            (botWebhookAutomations.length === 0 && orcaHooks.length > 0 && orcaHooks.every((h) => h.enabled === false))
          ) {
            warnings.push({
              code: 'webhook_target_automation_disabled',
              severity: 'warning',
              message: `Daemon has a webhook configured for bot "${displayName}", but its Orca automation(s) are disabled.`,
              entityId: botId,
            });
          }
        }
      } else {
        if (isRuleTarget) {
          warnings.push({
            code: 'rule_target_not_opted_in',
            severity: 'error',
            message: `Routing rule targets bot "${displayName}", which is not opted in for Webhook delivery.`,
            entityId: botId,
          });
          if (!hasVaultUrl) {
            warnings.push({
              code: 'rule_target_missing_vault_webhook',
              severity: 'warning',
              message: `Routing rule targets bot "${displayName}", but no webhook URL is configured in Vault.`,
              entityId: botId,
            });
          }
        }

        if (hasOrcaWebhook) {
          warnings.push({
            code: 'orca_webhook_bot_not_opted_in',
            severity: 'warning',
            message: hasVaultUrl
              ? `Bot "${displayName}" has a webhook in Orca and Daemon Vault, but Webhook opt-in is disabled.`
              : `Bot "${displayName}" has an Orca webhook automation, but is not opted in on Daemon (opt-in candidate).`,
            entityId: botId,
          });
        } else if (hasVaultUrl) {
          warnings.push({
            code: 'vault_webhook_bot_opted_out',
            severity: 'info',
            message: `Bot "${displayName}" has a webhook URL stored in Daemon Vault, but Webhook opt-in is OFF.`,
            entityId: botId,
          });
        }
      }

      const isRelevantToBridge = isOptedIn || hasOrcaWebhook || isRuleTarget || Boolean(clientStats);
      const toolsInfo = orcaToolsByCanonId.get(botId);
      if (isRelevantToBridge && toolsInfo && toolsInfo.problems.length > 0) {
        warnings.push({
          code: 'bot_mcp_tool_problem',
          severity: 'warning',
          message: `Bot "${displayName}" reported MCP tool problem(s): ${toolsInfo.problems.join('; ')}`,
          entityId: botId,
        });
      }
    }

    // Build unified graph nodes & edges
    const nodes: TopologyNode[] = [];
    const edges: TopologyEdge[] = [];
    const seenNodeIds = new Set<string>();
    const addNode = (node: TopologyNode) => {
      if (!seenNodeIds.has(node.id)) {
        seenNodeIds.add(node.id);
        nodes.push(node);
      }
    };

    addNode({
      id: 'router:smart',
      kind: 'router',
      label: 'Smart Router',
      status: 'active',
      meta: { rulesCount: routingTable.rules.length },
    });

    addNode({
      id: 'daemon:mcp',
      kind: 'daemon',
      label: 'Daemon /mcp',
      status: 'active',
      meta: { activeClients: mcpClients.length },
    });

    // Sources
    if (extension) {
      addNode({
        id: 'source:discord',
        kind: 'source',
        label: 'Discord (CDP)',
        status: extension.stage,
        meta: {
          stage: extension.stage,
          connectionStatus: extension.connectionStatus,
          degraded: extension.degraded,
          lastHeartbeatAgeMs: extension.lastHeartbeatAgeMs,
          cdpAttachedCount: extension.cdpAttachedCount,
          gatewayReadyCount: extension.gatewayReadyCount,
          tabsCount: extension.tabsCount,
          attachedTabId: extension.attachedTabId,
        },
      });
      edges.push({ from: 'source:discord', to: 'router:smart', kind: 'ingests', label: 'push' });
    }

    for (const poller of pollers) {
      const nodeId = `source:${poller.source}`;
      addNode({
        id: nodeId,
        kind: 'source',
        label: poller.displayName,
        status: poller.enabled ? poller.authStatus : 'disabled',
        meta: {
          enabled: poller.enabled,
          running: poller.running,
          lastPolledAt: poller.lastPolledAt,
          consecutiveFailures: poller.consecutiveFailures,
        },
      });
      edges.push({ from: nodeId, to: 'router:smart', kind: 'ingests', label: 'poll' });
    }

    // Bots (keyed by canonical botId, labeled by resolved display name)
    const sortedBots = [...allBots].sort((a, b) => {
      const nameA = resolveBotDisplayName(a, botDirectory, orcaBotByKey.get(a)?.name);
      const nameB = resolveBotDisplayName(b, botDirectory, orcaBotByKey.get(b)?.name);
      return nameA.localeCompare(nameB) || a.localeCompare(b);
    });

    for (const botId of sortedBots) {
      const orcaBot = orcaBotByKey.get(botId);
      const dirEntry = botDirectory[botId];
      const displayName = resolveBotDisplayName(botId, botDirectory, orcaBot?.name);
      const clientStats = mcpClientByBot.get(botId);
      const isOptedIn = optInState.optInSet.has(botId);
      const hasVaultUrl = vaultWebhookBots.has(botId);
      const hasVaultSecret = vaultSecretBots.has(botId);
      const isRuleTarget = ruleTargetBots.has(botId);
      const orcaHooks = orcaWebhooksByCanonId.get(botId) ?? [];
      const botWebhookAutomations = orca.automations.filter(
        (a) => canonBot(a.botId ?? a.bot ?? '') === botId && a.triggerType === 'webhook',
      );
      const hasOrcaWebhook = orcaHooks.length > 0 || botWebhookAutomations.length > 0;
      const hasEnabledOrcaWebhook =
        orcaHooks.some((h) => h.enabled !== false) || botWebhookAutomations.some((a) => a.enabled);
      const visibleByDefault = isOptedIn || hasOrcaWebhook || isRuleTarget;
      const category = isOptedIn
        ? 'opted_in'
        : hasOrcaWebhook
          ? 'orca_webhook_candidate'
          : isRuleTarget
            ? 'rule_referenced'
            : hasVaultUrl
              ? 'vault_remnant_off'
              : 'unrelated';

      addNode({
        id: `bot:${botId}`,
        kind: 'bot',
        label: displayName,
        status:
          orcaBot?.status ??
          (dirEntry?.status === 'missing_in_orca'
            ? 'missing_in_orca'
            : isOptedIn
              ? hasVaultUrl
                ? 'configured'
                : 'opted_in'
              : isRuleTarget
                ? 'misconfigured'
                : hasVaultUrl
                  ? 'opted_out'
                  : 'referenced'),
        meta: {
          botId,
          displayName,
          ...(dirEntry ? { aliases: dirEntry.aliases, folderSlug: dirEntry.folderSlug } : {}),
          optedIn: isOptedIn,
          optInExplicit: optInState.explicit,
          vaultWebhookConfigured: hasVaultUrl,
          vaultSecretConfigured: hasVaultSecret,
          orcaManaged: Boolean(orcaBot),
          orcaWebhookDetected: hasOrcaWebhook,
          orcaWebhookEnabled: hasEnabledOrcaWebhook,
          ruleReferenced: isRuleTarget,
          visibleByDefault,
          category,
          mcpTotalCalls: clientStats?.totalCalls ?? 0,
        },
      });

      if (isRuleTarget) {
        edges.push({ from: 'router:smart', to: `bot:${botId}`, kind: 'routes_to' });
      }
      if (isOptedIn && hasVaultUrl) {
        edges.push({ from: 'router:smart', to: `bot:${botId}`, kind: 'delivers_webhook' });
      }
      if (clientStats) {
        edges.push({ from: `bot:${botId}`, to: 'daemon:mcp', kind: 'queries_mcp' });
      }
    }

    // Agent MCP servers & skills
    for (const srv of agent.mcpServers) {
      addNode({
        id: `mcp:${srv.name}`,
        kind: 'mcp_server',
        label: srv.name,
        status: srv.disabled ? 'disabled' : 'configured',
        meta: { transport: srv.transport, urlDisplay: srv.urlDisplay },
      });
    }
    for (const skill of agent.skills) {
      addNode({
        id: `skill:${skill.plugin}:${skill.name}`,
        kind: 'skill',
        label: skill.name,
        status: 'installed',
        meta: { plugin: skill.plugin },
      });
    }

    const canonicalWebhooksByBot: Record<string, OrcaWebhookInfo[]> = {};
    for (const [k, hooks] of orcaWebhooksByCanonId.entries()) {
      canonicalWebhooksByBot[k] = hooks;
    }
    const canonicalToolsByBot: Record<string, OrcaBotToolsInfo> = {};
    for (const [k, tools] of orcaToolsByCanonId.entries()) {
      canonicalToolsByBot[k] = tools;
    }

    const finalNowMs = this.nowMsFn();
    const snapshot: OrcaTopologySnapshot = {
      inspectedAt: new Date(finalNowMs).toISOString(),
      cached: false,
      nodes,
      edges,
      warnings,
      webhookOptIn: {
        explicit: optInState.explicit,
        optInBotIds: optInState.optInBotIds,
      },
      botDirectory,
      extension,
      pollers,
      mcpClients: normalizedMcpClients,
      orca: {
        ...orca,
        webhooksByBot: canonicalWebhooksByBot,
        toolsByBot: canonicalToolsByBot,
      },
      agent,
    };

    this.cachedAtMs = finalNowMs;
    this.cachedSnapshot = structuredClone(snapshot);
    return snapshot;
  }

  private async inspectOrcaCli(warnings: TopologyWarning[]): Promise<OrcaTopologySnapshot['orca']> {
    const botsRes = await this.runOrca(['bot', 'list', '--json']);
    if (botsRes.exitCode !== 0 || botsRes.stdout.trim().length === 0) {
      warnings.push({
        code: 'orca_cli_unavailable',
        severity: 'info',
        message: 'Orca CLI is unavailable or returned no bot data; showing local daemon topology only.',
      });
      return {
        available: false,
        bots: [],
        automations: [],
        webhooksByBot: {},
        toolsByBot: {},
      };
    }

    const bots = parseOrcaBots(botsRes.stdout);
    const botNameById = new Map<string, string>();
    const botIdByName = new Map<string, string>();
    for (const b of bots) {
      if (b.id) {
        botNameById.set(b.id, b.name);
        botIdByName.set(b.name, b.id);
      }
    }
    const autoRes = await this.runOrca(['automations', 'list', '--json']);
    const automations =
      autoRes.exitCode === 0 ? parseOrcaAutomations(autoRes.stdout, botNameById, botIdByName) : [];

    const webhooksByBot: Record<string, OrcaWebhookInfo[]> = {};
    const toolsByBot: Record<string, OrcaBotToolsInfo> = {};

    const perBotResults = await Promise.all(
      bots.map(async (bot) => {
        const botKey = bot.id ?? bot.name;
        const [whRes, toolsRes] = await Promise.all([
          this.runOrca(['webhooks', 'list', '--bot', botKey, '--json']),
          this.runOrca(['bot', 'tools', '--bot', botKey, '--json']),
        ]);
        return {
          botKey,
          webhooks: whRes.exitCode === 0 ? parseOrcaWebhooks(botKey, bot.name, whRes.stdout) : [],
          tools:
            toolsRes.exitCode === 0
              ? parseOrcaBotTools(botKey, bot.name, toolsRes.stdout)
              : { botId: botKey, bot: bot.name, own: [], inherited: [], problems: [] },
        };
      }),
    );
    for (const entry of perBotResults) {
      webhooksByBot[entry.botKey] = entry.webhooks;
      toolsByBot[entry.botKey] = entry.tools;
    }

    return {
      available: true,
      bots,
      automations,
      webhooksByBot,
      toolsByBot,
    };
  }

  /**
   * Discovers Orca Bots (ID, name, folderSlug) and their registered webhook hooks (`wh_...`)
   * for startup canonicalization (`bot_id_canonical_v1`).
   */
  async discoverBotsWithWebhooks(): Promise<{
    orcaCliAvailable: boolean;
    partialDiscovery: boolean;
    bots: DiscoveredOrcaBot[];
  }> {
    const localHomes = this.discoverLocalBotHomes();
    const folderById = new Map(localHomes.map((h) => [h.id, h.folderSlug]));

    const botsRes = await this.runOrca(['bot', 'list', '--json']);
    if (botsRes.exitCode !== 0 || botsRes.stdout.trim().length === 0) {
      return {
        orcaCliAvailable: false,
        partialDiscovery: true,
        bots: localHomes.map((h) => ({
          id: h.id,
          name: h.name,
          folderSlug: h.folderSlug,
          hooks: [],
        })),
      };
    }

    const parsedBots = parseOrcaBots(botsRes.stdout);
    const localIdsByName = new Map<string, string[]>();
    for (const h of localHomes) {
      const list = localIdsByName.get(h.name) ?? [];
      list.push(h.id);
      localIdsByName.set(h.name, list);
    }

    let allWebhooksSucceeded = true;
    const out = (
      await Promise.all(
        parsedBots.map(async (bot): Promise<DiscoveredOrcaBot | null> => {
          let botId = bot.id?.trim();
          if (!botId) {
            const localMatches = localIdsByName.get(bot.name.trim()) ?? [];
            if (localMatches.length === 1) {
              botId = localMatches[0];
            }
          }
          if (!botId) {
            allWebhooksSucceeded = false;
            return null;
          }
          const whRes = await this.runOrca(['webhooks', 'list', '--bot', botId, '--json']);
          const parsedJson = whRes.exitCode === 0 ? tryParseJson(whRes.stdout) : null;
          if (whRes.exitCode !== 0 || parsedJson === null) {
            allWebhooksSucceeded = false;
          }
          const parsedHooks = parsedJson !== null ? parseOrcaWebhooks(botId, bot.name, whRes.stdout) : [];
          const hooks: DiscoveredOrcaWebhookHook[] = [];
          for (const h of parsedHooks) {
            if (!h.id) continue;
            hooks.push({
              hookId: h.id,
              ...(h.automationId ? { automationId: h.automationId } : {}),
              ...(h.name ? { automationName: h.name } : {}),
            });
          }
          return {
            id: botId,
            name: bot.name,
            ...(bot.status ? { status: bot.status } : {}),
            ...(folderById.has(botId) ? { folderSlug: folderById.get(botId) } : {}),
            hooks,
          };
        }),
      )
    ).filter((b): b is DiscoveredOrcaBot => b !== null);

    return {
      orcaCliAvailable: true,
      partialDiscovery: !allWebhooksSucceeded,
      bots: out,
    };
  }

  private async runOrca(args: readonly string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const candidates = [this.orcaBinary];
    if (!this.options.orcaBinary && !this.options.execRunner) {
      const envBin = process.env.ORCA_CLI_PATH?.trim();
      if (envBin) candidates.unshift(envBin);
      const shimPath = join(homedir(), '.config', 'orca', 'linux-orca-cli-shim', 'orca');
      if (existsSync(shimPath)) candidates.push(shimPath);
      const appBin = '/opt/Orca/resources/bin/orca-ide';
      if (existsSync(appBin)) candidates.push(appBin);
    }

    for (const bin of candidates) {
      try {
        const res = await this.execRunner(bin, args, { timeoutMs: this.cliTimeoutMs });
        if (res.exitCode === 0 || (res.stderr && !res.stderr.includes('ENOENT'))) {
          return res;
        }
      } catch {
        // try next candidate
      }
    }
    return { stdout: '', stderr: '', exitCode: 127 };
  }

  /**
   * Matches webhook URL hookIds (`wh_...`) against live `orca webhooks list` to resolve
   * immutable target Orca Bot IDs (`bot.id ?? bot.name`) dynamically without hardcoding bot names.
   */
  async resolveBotMappingForWebhookUrls(
    urlsBySource: Partial<Record<'discord' | 'google_chat' | 'gmail' | 'cle', string | undefined>>,
  ): Promise<Partial<Record<'discord' | 'google_chat' | 'gmail' | 'cle', string>>> {
    const mapping: Partial<Record<'discord' | 'google_chat' | 'gmail' | 'cle', string>> = {};
    const hookIdToSource = new Map<string, 'discord' | 'google_chat' | 'gmail' | 'cle'>();

    for (const [source, rawUrl] of Object.entries(urlsBySource)) {
      if (!rawUrl) continue;
      const m = /\b(wh_[a-zA-Z0-9_-]+)\b/.exec(rawUrl);
      if (m) {
        hookIdToSource.set(m[1]!, source as 'discord' | 'google_chat' | 'gmail' | 'cle');
      }
    }
    if (hookIdToSource.size === 0) {
      return mapping;
    }

    const botsRes = await this.runOrca(['bot', 'list', '--json']);
    if (botsRes.exitCode !== 0 && botsRes.stdout.trim().length === 0) {
      return mapping;
    }
    const bots = parseOrcaBots(botsRes.stdout);
    for (const bot of bots) {
      const botKey = bot.id ?? bot.name;
      const whRes = await this.runOrca(['webhooks', 'list', '--bot', botKey, '--json']);
      if (whRes.exitCode !== 0) continue;
      const hooks = parseOrcaWebhooks(botKey, bot.name, whRes.stdout);
      for (const hook of hooks) {
        if (!hook.id) continue;
        const src = hookIdToSource.get(hook.id);
        if (src && !mapping[src]) {
          mapping[src] = botKey;
        }
      }
    }
    return mapping;
  }

  private inspectAgentLocalReadOnly(): OrcaTopologySnapshot['agent'] {
    const mcpServers: AgentMcpServerSummary[] = [];
    if (existsSync(this.agentMcpConfigPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.agentMcpConfigPath, 'utf8')) as {
          mcpServers?: Record<string, unknown>;
        };
        const serversObj = raw?.mcpServers;
        if (serversObj && typeof serversObj === 'object' && !Array.isArray(serversObj)) {
          for (const [name, cfgRaw] of Object.entries(serversObj)) {
            if (!cfgRaw || typeof cfgRaw !== 'object' || Array.isArray(cfgRaw)) continue;
            const cfg = cfgRaw as Record<string, unknown>;
            const rawUrl = cfg.serverUrl ?? cfg.url;
            const urlDisplay = sanitizeServerUrlDisplay(rawUrl);
            const commandRaw = typeof cfg.command === 'string' && cfg.command.trim() ? basename(cfg.command.trim()) : null;
            const transport: AgentMcpServerSummary['transport'] =
              urlDisplay
                ? urlDisplay.includes('/sse')
                  ? 'sse'
                  : 'http'
                : commandRaw
                  ? 'stdio'
                  : 'unknown';
            const disabledTools = Array.isArray(cfg.disabledTools)
              ? cfg.disabledTools.filter((t): t is string => typeof t === 'string')
              : [];

            mcpServers.push({
              name,
              transport,
              urlDisplay,
              command: commandRaw,
              disabledTools,
              disabled: cfg.disabled === true,
            });
          }
        }
      } catch {
        // Ignore unreadable/malformed agent config
      }
    }

    const skills: AgentSkillSummary[] = [];
    if (existsSync(this.agentPluginsDir)) {
      try {
        const pluginDirs = readdirSync(this.agentPluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
        for (const pluginDir of pluginDirs) {
          const skillsRoot = join(this.agentPluginsDir, pluginDir.name, 'skills');
          if (!existsSync(skillsRoot)) continue;
          const skillEntries = readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
          for (const skillDir of skillEntries) {
            const skillMdPath = join(skillsRoot, skillDir.name, 'SKILL.md');
            if (!existsSync(skillMdPath)) continue;
            try {
              const md = readFileSync(skillMdPath, 'utf8');
              const parsed = parseSkillFrontmatter(md, skillDir.name);
              skills.push({
                plugin: pluginDir.name,
                name: parsed.name,
                description: parsed.description,
              });
            } catch {
              // Skip unreadable skill file
            }
          }
        }
      } catch {
        // Ignore unreadable plugins directory
      }
    }

    return { mcpServers, skills };
  }
}
