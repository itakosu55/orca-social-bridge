import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { PollerRuntimeState, SecretMetadata } from '@orca-social-bridge/application';
import {
  collectVaultWebhookBots,
  extractDeliverTargetsFromRoutingTable,
  resolveEffectiveWebhookBotOptIn,
  type RoutingTable,
  type WebhookBotOptInConfig,
} from '@orca-social-bridge/domain';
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
  bot?: string;
  enabled: boolean;
  triggerType?: string;
}

export interface OrcaWebhookInfo {
  id?: string;
  bot: string;
  name?: string;
  enabled?: boolean;
  target?: string;
}

export interface OrcaBotToolsInfo {
  bot: string;
  own: string[];
  inherited: string[];
  problems: string[];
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
  cliTimeoutMs?: number;
  cacheTtlMs?: number;
  agentMcpConfigPath?: string;
  agentPluginsDir?: string;
  nowMs?: () => number;
  getExtensionStatus?: () => ExtensionLiveStatus;
  getPollersStatus?: () => Promise<PollerRuntimeState[]> | PollerRuntimeState[];
  getRoutingTable?: () => Promise<RoutingTable> | RoutingTable;
  getWebhookBotOptIn?: () => Promise<WebhookBotOptInConfig | null> | WebhookBotOptInConfig | null;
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
    // Strip query string, fragment, and embedded credentials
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
    let botName: string | undefined;
    if (typeof obj.bot === 'string') {
      botName = botNameById.get(obj.bot) ?? obj.bot;
    } else if (obj.bot && typeof obj.bot === 'object' && !Array.isArray(obj.bot)) {
      const botId = (obj.bot as { botId?: unknown }).botId;
      if (typeof botId === 'string' && botId.trim()) {
        botName = botNameById.get(botId) ?? botId;
      }
    } else if (typeof obj.botId === 'string') {
      botName = botNameById.get(obj.botId) ?? obj.botId;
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
      ...(botName ? { bot: botName } : {}),
      enabled,
      ...(triggerType ? { triggerType } : {}),
    });
  }
  return out;
}

function parseOrcaWebhooks(bot: string, stdout: string): OrcaWebhookInfo[] {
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
      bot,
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(typeof obj.url === 'string' ? { target: sanitizeServerUrlDisplay(obj.url) ?? 'configured' } : {}),
    });
  }
  return out;
}

function parseOrcaBotTools(bot: string, stdout: string): OrcaBotToolsInfo {
  const parsed = unwrapOrcaResult(tryParseJson(stdout));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { bot, own: [], inherited: [], problems: [] };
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
    bot,
    own: normalizeList(obj.own),
    inherited: normalizeList(obj.inherited),
    problems: normalizeList(obj.problems),
  };
}

/**
 * Inspects Orca CLI (bots, automations, webhooks, tools), local AI agent MCP config & plugin skills
 * with strict secret redaction, and combines them with live daemon telemetry into a unified topology graph.
 */
export class OrcaTopologyInspector {
  private readonly execRunner: ExecFileRunner;
  private readonly orcaBinary: string;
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
    this.cliTimeoutMs = Math.max(500, options.cliTimeoutMs ?? 5_000);
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 60_000);
    const home = homedir();
    this.agentMcpConfigPath = options.agentMcpConfigPath ?? join(home, '.gemini', 'config', 'mcp_config.json');
    this.agentPluginsDir = options.agentPluginsDir ?? join(home, '.gemini', 'config', 'plugins');
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  invalidateCache(): void {
    this.cachedAtMs = null;
    this.cachedSnapshot = null;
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
      const liveMcpClients = this.options.getMcpClients?.() ?? snapshot.mcpClients;
      snapshot.extension = liveExtension;
      snapshot.pollers = livePollers;
      snapshot.mcpClients = liveMcpClients;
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
    const secretMeta = (await this.options.getVaultSecretsMetadata?.()) ?? [];
    const mcpClients = this.options.getMcpClients?.() ?? [];

    const orca = await this.inspectOrcaCli(warnings);
    const agent = this.inspectAgentLocalReadOnly();
    const extension = this.options.getExtensionStatus?.() ?? null;

    // Collect target bots and webhookRef -> targetBotId correlations from Smart Router rules
    const { ruleTargetBots, webhookRefToBot } = extractDeliverTargetsFromRoutingTable(routingTable);
    const requiredWebhookRefs = new Map<string, { targetBotId: string; ruleName: string }>();
    for (const rule of routingTable.rules) {
      if (rule.enabled && rule.action.type === 'deliver' && !requiredWebhookRefs.has(rule.action.webhookRef)) {
        requiredWebhookRefs.set(rule.action.webhookRef, {
          targetBotId: rule.action.targetBotId,
          ruleName: rule.name,
        });
      }
    }
    if (
      routingTable.defaultAction.type === 'deliver' &&
      !requiredWebhookRefs.has(routingTable.defaultAction.webhookRef)
    ) {
      requiredWebhookRefs.set(routingTable.defaultAction.webhookRef, {
        targetBotId: routingTable.defaultAction.targetBotId,
        ruleName: 'Default Fallback Action',
      });
    }

    // Collect configured Vault webhooks (`webhook.<ref>.url`), correlated to targetBotId
    const { vaultWebhookBots, vaultSecretBots } = collectVaultWebhookBots(secretMeta, webhookRefToBot);
    const vaultWebhookRefs = new Set<string>();
    for (const meta of secretMeta) {
      const m = /^webhook\.(.+)\.url$/.exec(meta.key);
      if (m && meta.configured) {
        vaultWebhookRefs.add(m[1]!);
      }
    }

    // Resolve explicit opt-in or legacy auto-inheritance from Vault + routing rules
    const optInState = resolveEffectiveWebhookBotOptIn({
      storedConfig: storedOptIn,
      vaultWebhookBots,
      ruleTargetBots,
    });

    // Build unified bot set before drift evaluation
    const allBots = new Set<string>([
      ...orca.bots.map((b) => b.name),
      ...optInState.optInBotIds,
      ...vaultWebhookBots,
      ...ruleTargetBots,
      ...orca.automations
        .filter((a) => Boolean(a.bot) && a.triggerType === 'webhook')
        .map((a) => a.bot!),
      ...mcpClients.map((c) => c.botId).filter((b) => b !== 'unknown'),
    ]);

    // Drift detection (opt-in aware)
    for (const botId of allBots) {
      const isOptedIn = optInState.optInSet.has(botId);
      const hasVaultUrl = vaultWebhookBots.has(botId);
      const isRuleTarget = ruleTargetBots.has(botId);
      const orcaHooks = Object.hasOwn(orca.webhooksByBot, botId) ? orca.webhooksByBot[botId]! : [];
      const botAutomations = orca.automations.filter((a) => a.bot === botId);
      const botWebhookAutomations = botAutomations.filter((a) => a.triggerType === 'webhook');
      const hasOrcaWebhook = orcaHooks.length > 0 || botWebhookAutomations.length > 0;
      const clientStats = mcpClients.find((c) => c.botId === botId);

      if (isOptedIn) {
        let emittedMissingRuleRef = false;
        for (const [webhookRef, info] of requiredWebhookRefs.entries()) {
          if (info.targetBotId === botId && !vaultWebhookRefs.has(webhookRef)) {
            emittedMissingRuleRef = true;
            warnings.push({
              code: 'rule_target_missing_vault_webhook',
              severity: 'warning',
              message: `Routing rule "${info.ruleName}" targets bot "${info.targetBotId}" via webhookRef "${webhookRef}", but no webhook URL is configured in Vault for "${webhookRef}".`,
              entityId: info.targetBotId,
            });
          }
        }
        if (!emittedMissingRuleRef && isRuleTarget && !hasVaultUrl) {
          warnings.push({
            code: 'rule_target_missing_vault_webhook',
            severity: 'warning',
            message: `Routing rule targets bot "${botId}", but no webhook URL is configured in Vault.`,
            entityId: botId,
          });
        } else if (!emittedMissingRuleRef && !hasVaultUrl) {
          warnings.push(
            hasOrcaWebhook
              ? {
                  code: 'opted_in_bot_missing_vault_webhook',
                  severity: 'warning',
                  message: `Opted-in bot "${botId}" has an Orca webhook, but no webhook URL is configured in Daemon Vault.`,
                  entityId: botId,
                }
              : {
                  code: 'opted_in_bot_missing_webhook',
                  severity: 'warning',
                  message: `Opted-in bot "${botId}" has no webhook configured in Daemon Vault or Orca.`,
                  entityId: botId,
                },
          );
        }

        if (orca.available && hasVaultUrl) {
          if (!hasOrcaWebhook) {
            warnings.push({
              code: 'vault_webhook_missing_orca_automation',
              severity: 'warning',
              message: `Daemon has a webhook configured for opted-in bot "${botId}", but no webhook automation was found in Orca.`,
              entityId: botId,
            });
          } else if (
            (botWebhookAutomations.length > 0 && botWebhookAutomations.every((a) => !a.enabled)) ||
            (botWebhookAutomations.length === 0 && orcaHooks.length > 0 && orcaHooks.every((h) => h.enabled === false))
          ) {
            warnings.push({
              code: 'webhook_target_automation_disabled',
              severity: 'warning',
              message: `Daemon has a webhook configured for bot "${botId}", but its Orca automation(s) are disabled.`,
              entityId: botId,
            });
          }
        }
      } else {
        if (isRuleTarget) {
          warnings.push({
            code: 'rule_target_not_opted_in',
            severity: 'error',
            message: `Routing rule targets bot "${botId}", which is not opted in for Webhook delivery.`,
            entityId: botId,
          });
          if (!hasVaultUrl) {
            warnings.push({
              code: 'rule_target_missing_vault_webhook',
              severity: 'warning',
              message: `Routing rule targets bot "${botId}", but no webhook URL is configured in Vault.`,
              entityId: botId,
            });
          }
        }

        if (hasOrcaWebhook) {
          warnings.push({
            code: 'orca_webhook_bot_not_opted_in',
            severity: 'warning',
            message: hasVaultUrl
              ? `Bot "${botId}" has a webhook in Orca and Daemon Vault, but Webhook opt-in is disabled.`
              : `Bot "${botId}" has an Orca webhook automation, but is not opted in on Daemon (opt-in candidate).`,
            entityId: botId,
          });
        } else if (hasVaultUrl) {
          warnings.push({
            code: 'vault_webhook_bot_opted_out',
            severity: 'info',
            message: `Bot "${botId}" has a webhook URL stored in Daemon Vault, but Webhook opt-in is OFF.`,
            entityId: botId,
          });
        }
      }

      const isRelevantToBridge = isOptedIn || hasOrcaWebhook || isRuleTarget || Boolean(clientStats);
      const toolsInfo = Object.hasOwn(orca.toolsByBot, botId) ? orca.toolsByBot[botId] : undefined;
      if (isRelevantToBridge && toolsInfo && toolsInfo.problems.length > 0) {
        warnings.push({
          code: 'bot_mcp_tool_problem',
          severity: 'warning',
          message: `Bot "${botId}" reported MCP tool problem(s): ${toolsInfo.problems.join('; ')}`,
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

    // Bots
    for (const botId of [...allBots].sort((a, b) => a.localeCompare(b))) {
      const orcaBot = orca.bots.find((b) => b.name === botId);
      const clientStats = mcpClients.find((c) => c.botId === botId);
      const isOptedIn = optInState.optInSet.has(botId);
      const hasVaultUrl = vaultWebhookBots.has(botId);
      const hasVaultSecret = vaultSecretBots.has(botId);
      const isRuleTarget = ruleTargetBots.has(botId);
      const orcaHooks = Object.hasOwn(orca.webhooksByBot, botId) ? orca.webhooksByBot[botId]! : [];
      const botWebhookAutomations = orca.automations.filter(
        (a) => a.bot === botId && a.triggerType === 'webhook',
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
        label: botId,
        status:
          orcaBot?.status ??
          (isOptedIn
            ? hasVaultUrl
              ? 'configured'
              : 'opted_in'
            : isRuleTarget
              ? 'misconfigured'
              : hasVaultUrl
                ? 'opted_out'
                : 'referenced'),
        meta: {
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
      extension,
      pollers,
      mcpClients,
      orca,
      agent,
    };

    this.cachedAtMs = finalNowMs;
    this.cachedSnapshot = structuredClone(snapshot);
    return snapshot;
  }

  private async inspectOrcaCli(warnings: TopologyWarning[]): Promise<OrcaTopologySnapshot['orca']> {
    const botsRes = await this.runOrca(['bot', 'list', '--json']);
    if (botsRes.exitCode !== 0 && botsRes.stdout.trim().length === 0) {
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
    for (const b of bots) {
      if (b.id) {
        botNameById.set(b.id, b.name);
      }
    }
    const autoRes = await this.runOrca(['automations', 'list', '--json']);
    const automations = autoRes.exitCode === 0 ? parseOrcaAutomations(autoRes.stdout, botNameById) : [];

    const webhooksByBot: Record<string, OrcaWebhookInfo[]> = {};
    const toolsByBot: Record<string, OrcaBotToolsInfo> = {};

    for (const bot of bots) {
      const whRes = await this.runOrca(['webhooks', 'list', '--bot', bot.name, '--json']);
      webhooksByBot[bot.name] = whRes.exitCode === 0 ? parseOrcaWebhooks(bot.name, whRes.stdout) : [];

      const toolsRes = await this.runOrca(['bot', 'tools', '--bot', bot.name, '--json']);
      toolsByBot[bot.name] = toolsRes.exitCode === 0
        ? parseOrcaBotTools(bot.name, toolsRes.stdout)
        : { bot: bot.name, own: [], inherited: [], problems: [] };
    }

    return {
      available: true,
      bots,
      automations,
      webhooksByBot,
      toolsByBot,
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
   * target Orca Bot names dynamically without hardcoding personal bot identifiers.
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
      const whRes = await this.runOrca(['webhooks', 'list', '--bot', bot.name, '--json']);
      if (whRes.exitCode !== 0) continue;
      const hooks = parseOrcaWebhooks(bot.name, whRes.stdout);
      for (const hook of hooks) {
        if (!hook.id) continue;
        const src = hookIdToSource.get(hook.id);
        if (src && !mapping[src]) {
          mapping[src] = bot.name;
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
