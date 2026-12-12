import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import {
  Activity,
  AlertTriangle,
  Bot,
  ChevronRight,
  Cpu,
  Database,
  LayoutGrid,
  Network,
  Play,
  PlusCircle,
  RefreshCw,
  Send,
  Server,
  Trash2,
  Wrench,
} from 'lucide-react';
import { api } from '@/api/client';
import type {
  ExtensionStage,
  McpClientTelemetryRecord,
  OutboxBatchRecord,
  PollerRuntimeState,
  TopologyResponse,
} from '@/api/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/ui/toast';
import { useIsMobile } from '@/lib/use-mobile';
import type { BotDirectoryEntry } from '@orca-social-bridge/domain';
import {
  cn,
  formatBotLabel,
  formatBytes,
  formatDateTimeLocal,
  formatDurationMs,
  formatRelativeAge,
  formatShortBotId,
  mergeBotDirectories,
} from '@/lib/utils';

export type ConsoleTabId = 'topology' | 'routing' | 'config' | 'metrics';

interface TopologyScreenProps {
  onNavigateTab: (tab: ConsoleTabId) => void;
}

type TopologyViewMode = 'cards' | 'graph';

type DetailSelection =
  | { kind: 'discord' }
  | { kind: 'poller'; source: string }
  | { kind: 'router' }
  | { kind: 'daemon_mcp' }
  | { kind: 'bot'; botId: string }
  | { kind: 'direct_mcp'; name: string }
  | { kind: 'skills' };

interface FlowCardNodeData extends Record<string, unknown> {
  title: string;
  subtitle?: string;
  badgeText: string;
  badgeVariant: 'ok' | 'warn' | 'err' | 'info' | 'default';
  metaLines: string[];
  driftCount?: number;
  muted?: boolean;
  iconKind: 'source' | 'router' | 'bot' | 'mcp' | 'skill' | 'db';
  selection: DetailSelection;
  onSelect: (sel: DetailSelection) => void;
}

interface TopologyCardSection {
  id: string;
  title: string;
  items: Array<{ id: string; data: FlowCardNodeData }>;
}

function NodeIcon({ kind, className }: { kind: FlowCardNodeData['iconKind']; className?: string }) {
  const Icon =
    kind === 'router'
      ? Cpu
      : kind === 'bot'
        ? Bot
        : kind === 'mcp'
          ? Server
          : kind === 'db'
            ? Database
            : kind === 'skill'
              ? Wrench
              : Activity;
  return <Icon className={cn('h-3.5 w-3.5 text-primary shrink-0', className)} />;
}

function FlowCardNode({ data }: NodeProps<Node<FlowCardNodeData>>) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => data.onSelect(data.selection)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          data.onSelect(data.selection);
        }
      }}
      className={cn(
        'w-[238px] rounded-lg border bg-card p-2.5 text-left shadow-xs transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer',
        data.muted
          ? 'border-border/80 bg-muted/30 opacity-85'
          : data.driftCount && data.driftCount > 0
            ? 'border-amber-500/60'
            : 'border-border',
      )}
    >
      <Handle type="target" position={Position.Left} className="!h-2 !w-2 !bg-border" />
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !bg-border" />
      <div className="flex items-start justify-between gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <NodeIcon kind={data.iconKind} />
          <span className="truncate text-xs font-semibold">{data.title}</span>
        </div>
        <Badge variant={data.badgeVariant} className="shrink-0">
          {data.badgeText}
        </Badge>
      </div>
      {data.subtitle && (
        <div className="mt-1 truncate text-[11px] text-muted-foreground font-mono">
          {data.subtitle}
        </div>
      )}
      <div className="mt-1.5 space-y-0.5 text-[11px] text-muted-foreground tabular-nums">
        {data.metaLines.map((line, i) => (
          <div key={i} className="truncate">
            {line}
          </div>
        ))}
      </div>
      {data.driftCount !== undefined && data.driftCount > 0 && (
        <div className="mt-1.5 flex items-center gap-1 text-[10px] font-medium text-amber-600 dark:text-amber-300">
          <AlertTriangle className="h-3 w-3" />
          <span>{data.driftCount} config drift warning(s)</span>
        </div>
      )}
    </div>
  );
}

const NODE_TYPES = {
  flowCard: FlowCardNode,
};

function extensionStageBadge(
  stage: ExtensionStage | undefined,
  degraded?: boolean,
): {
  label: string;
  variant: 'ok' | 'warn' | 'err' | 'default';
} {
  if (degraded && stage && stage !== 'disconnected') {
    return { label: `${stage} (delayed)`, variant: 'warn' };
  }
  switch (stage) {
    case 'gateway_ready':
      return { label: 'gateway_ready', variant: 'ok' };
    case 'cdp_detached':
      return { label: 'cdp_detached', variant: 'warn' };
    case 'no_target_tab':
      return { label: 'no_target_tab', variant: 'warn' };
    case 'disconnected':
    default:
      return { label: 'disconnected', variant: 'err' };
  }
}

function extensionConnectionHealthBadge(ext: TopologyResponse['extension'] | undefined): {
  label: 'connected' | 'degraded' | 'disconnected';
  variant: 'ok' | 'warn' | 'err';
} {
  if (!ext || ext.stale || ext.stage === 'disconnected' || ext.connectionStatus === 'disconnected') {
    return { label: 'disconnected', variant: 'err' };
  }
  if (ext.degraded || ext.connectionStatus === 'degraded') {
    return { label: 'degraded', variant: 'warn' };
  }
  return { label: 'connected', variant: 'ok' };
}

function cleMfaBadge(poller: PollerRuntimeState | undefined): {
  label: string;
  variant: 'ok' | 'warn' | 'err' | 'default';
  days: number | null;
} {
  const daysRaw = poller?.healthDetail?.mfaRemainingDaysEstimate;
  const days = typeof daysRaw === 'number' && Number.isFinite(daysRaw) ? daysRaw : null;
  if (!poller) return { label: 'unknown', variant: 'default', days: null };
  if (poller.authStatus === 'mfa_required' || poller.authStatus === 'auth_failed') {
    return { label: `${poller.authStatus} (0d)`, variant: 'err', days: 0 };
  }
  if (!poller.enabled) {
    return { label: 'disabled', variant: 'default', days };
  }
  if (days === null) {
    return { label: poller.authStatus, variant: 'ok', days: null };
  }
  if (days <= 0) {
    return { label: 'MFA expired (0d)', variant: 'err', days };
  }
  if (days <= 7) {
    return { label: `MFA 残 ${days} 日`, variant: 'warn', days };
  }
  return { label: `MFA 残 ${days} 日`, variant: 'ok', days };
}

function handlingBadgeVariant(status: string): 'ok' | 'warn' | 'info' | 'default' {
  if (status === 'unreplied') return 'warn';
  if (status === 'owner_replied' || status === 'owner_acknowledged') return 'ok';
  if (status === 'peer_handled') return 'info';
  return 'default';
}

export function TopologyScreen({ onNavigateTab }: TopologyScreenProps) {
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const [selected, setSelected] = React.useState<DetailSelection | null>(null);
  const [showExcludedBots, setShowExcludedBots] = React.useState(false);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  const [viewMode, setViewMode] = React.useState<TopologyViewMode>(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 767px)').matches ? 'cards' : 'graph';
    }
    return 'graph';
  });

  React.useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);

  const topologyQuery = useQuery({
    queryKey: ['topology'],
    queryFn: () => api.getTopology(false),
    refetchInterval: 30_000,
  });

  const outboxQuery = useQuery({
    queryKey: ['outbox'],
    queryFn: () => api.getOutbox(undefined, 100),
    refetchInterval: 10_000,
  });

  const metricsQuery = useQuery({
    queryKey: ['metrics', 24],
    queryFn: () => api.getMetrics(24),
    refetchInterval: 30_000,
  });

  const webhooksQuery = useQuery({
    queryKey: ['webhooks'],
    queryFn: () => api.getWebhooks(),
  });

  const storageQuery = useQuery({
    queryKey: ['storage-policies'],
    queryFn: () => api.getStoragePolicies(),
  });

  const reviewStatusQuery = useQuery({
    queryKey: ['review-status'],
    queryFn: () => api.getReviewStatus(),
    refetchInterval: 30_000,
  });

  const refreshMutation = useMutation({
    mutationFn: () => api.getTopology(true),
    onSuccess: (data) => {
      queryClient.setQueryData(['topology'], data);
      pushToast({ title: 'トポロジを更新しました', tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'トポロジ更新に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const triggerPollerMutation = useMutation({
    mutationFn: (source: string) => api.triggerPoller(source, true),
    onSuccess: (_data, source) => {
      void queryClient.invalidateQueries({ queryKey: ['topology'] });
      void queryClient.invalidateQueries({ queryKey: ['pollers'] });
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      pushToast({ title: `${source} の即時同期を実行しました`, tone: 'success' });
    },
    onError: (err, source) => {
      pushToast({
        title: `${source} 同期エラー`,
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const flushMutation = useMutation({
    mutationFn: (batchId: string) => api.flushOutbox(batchId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['audit-events'] });
      void queryClient.invalidateQueries({ queryKey: ['metrics'] });
      pushToast({ title: 'Outbox バッチを即時配送しました', tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'Flush に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (batchId: string) => api.cancelOutbox(batchId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['audit-events'] });
      pushToast({ title: '待機バッチを破棄しました', tone: 'info' });
    },
    onError: (err) => {
      pushToast({
        title: '破棄に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const testWebhookMutation = useMutation({
    mutationFn: (botId: string) => api.testWebhook(botId),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
      const label = res.botDisplayName ?? formatBotLabel(res.botId, botDirectory);
      pushToast({
        title: `${label} 疎通テスト: ${res.ok ? '成功' : '失敗'}`,
        description: `HTTP ${res.statusCode ?? '—'} · ${res.latencyMs ?? 0}ms`,
        tone: res.ok ? 'success' : 'error',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Webhook テスト失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const optInBotMutation = useMutation({
    mutationFn: (params: { botId: string; optedIn: boolean }) =>
      api.setWebhookBotOptIn(params.botId, params.optedIn),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['topology'] });
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
      void queryClient.invalidateQueries({ queryKey: ['config'] });
      void queryClient.invalidateQueries({ queryKey: ['config-revisions'] });
      const label =
        (res as { botDisplayName?: string }).botDisplayName ??
        formatBotLabel(res.botId, botDirectory);
      pushToast({
        title: `${label} を Webhook ${res.optedIn ? '対象 (ON)' : '対象外 (OFF)'} に設定しました`,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'オプトイン設定の更新に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const topology = topologyQuery.data;
  const pollers = topology?.pollers ?? [];
  const pollerMap = React.useMemo(() => new Map(pollers.map((p) => [p.source, p])), [pollers]);
  const webhooks = webhooksQuery.data?.webhooks ?? [];

  const botDirectory = React.useMemo(() => {
    const base = mergeBotDirectories(
      topology?.botDirectory,
      webhooksQuery.data?.botDirectory,
      outboxQuery.data?.botDirectory,
    );
    const out: Record<string, BotDirectoryEntry> = { ...base };
    for (const b of topology?.orca.bots ?? []) {
      const id = b.id ?? b.name;
      if (!out[id]) {
        out[id] = {
          botId: id,
          currentName: b.name,
          lastKnownName: b.name,
          aliases: [],
          status: b.status === 'paused' ? 'paused' : 'active',
          updatedAt: '',
        };
      }
    }
    for (const w of webhooks) {
      if (w.botDisplayName && !out[w.botId]) {
        out[w.botId] = {
          botId: w.botId,
          currentName: w.botDisplayName,
          lastKnownName: w.botDisplayName,
          aliases: [],
          status: 'active',
          updatedAt: '',
        };
      }
    }
    return out;
  }, [
    topology?.botDirectory,
    topology?.orca.bots,
    webhooksQuery.data?.botDirectory,
    outboxQuery.data?.botDirectory,
    webhooks,
  ]);
  const webhooksByBot = React.useMemo(() => {
    const map = new Map<string, typeof webhooks>();
    for (const w of webhooks) {
      const list = map.get(w.botId) ?? [];
      list.push(w);
      map.set(w.botId, list);
    }
    return map;
  }, [webhooks]);
  const webhookByBot = React.useMemo(() => {
    const map = new Map<string, (typeof webhooks)[number]>();
    for (const [botId, list] of webhooksByBot.entries()) {
      const preferred =
        list.find((w) => w.urlConfigured && w.secretConfigured) ??
        list.find((w) => w.urlConfigured) ??
        list[0];
      if (preferred) map.set(botId, preferred);
    }
    return map;
  }, [webhooksByBot]);
  const mcpByBot = React.useMemo(
    () => new Map<string, McpClientTelemetryRecord>((topology?.mcpClients ?? []).map((c) => [c.botId, c])),
    [topology?.mcpClients],
  );

  const batches = outboxQuery.data?.batches ?? [];
  const pendingBatches = batches.filter((b) => b.status === 'pending' || b.status === 'delivering');
  const outboxCounts = outboxQuery.data?.counts ?? {
    pending: 0,
    delivering: 0,
    delivered: 0,
    dead_letter: 0,
    canceled: 0,
  };

  // Compute 24h KPI summaries from metrics
  const metrics = metricsQuery.data?.metrics ?? [];
  let ingestedTotal = 0;
  const ingestedBySource: Record<string, number> = {};
  let deliveredTotal = 0;
  let deliveredLatencySum = 0;
  let failedTotal = 0;
  let mcpCallsTotal = 0;
  let mcpLatencySum = 0;

  for (const m of metrics) {
    if (m.pipeline !== 'mcp') {
      if (m.metric === 'ingested') {
        ingestedTotal += m.count;
        ingestedBySource[m.pipeline] = (ingestedBySource[m.pipeline] ?? 0) + m.count;
      } else if (m.metric === 'delivered') {
        deliveredTotal += m.count;
        deliveredLatencySum += m.sumLatencyMs;
      } else if (m.metric === 'dead_lettered' || m.metric === 'delivery_failed') {
        failedTotal += m.count;
      }
    } else if (m.metric === 'tool_calls') {
      mcpCallsTotal += m.count;
      mcpLatencySum += m.sumLatencyMs;
    }
  }

  const avgDeliveryMs = deliveredTotal > 0 ? Math.round(deliveredLatencySum / deliveredTotal) : null;
  const avgMcpMs = mcpCallsTotal > 0 ? Math.round(mcpLatencySum / mcpCallsTotal) : null;

  const shortestDueMs = React.useMemo(() => {
    if (pendingBatches.length === 0) return null;
    let min = Infinity;
    for (const b of pendingBatches) {
      const due = Date.parse(b.dueAt);
      if (Number.isFinite(due)) {
        min = Math.min(min, Math.max(0, due - nowMs));
      }
    }
    return Number.isFinite(min) ? min : null;
  }, [pendingBatches, nowMs]);

  const clePoller = pollerMap.get('cle');
  const gmailCleTriggerCount =
    typeof clePoller?.healthDetail?.syncRequestedCount === 'number'
      ? clePoller.healthDetail.syncRequestedCount
      : 0;

  // Collect and classify all bots keyed by canonical botId (UUID when available)
  const botInfos = React.useMemo(() => {
    const set = new Set<string>();
    const nodeByBot = new Map<string, NonNullable<typeof topology>['nodes'][number]>();
    for (const n of topology?.nodes ?? []) {
      if (n.kind === 'bot') {
        const metaBotId = typeof n.meta?.botId === 'string' ? n.meta.botId : null;
        const id = metaBotId ?? (n.id.startsWith('bot:') ? n.id.slice('bot:'.length) : n.label);
        set.add(id);
        nodeByBot.set(id, n);
      }
    }
    for (const b of topology?.orca.bots ?? []) {
      set.add(b.id ?? b.name);
    }
    for (const w of webhooks) {
      set.add(w.botId);
    }
    for (const id of topology?.webhookOptIn?.optInBotIds ?? []) {
      set.add(id);
    }
    for (const c of topology?.mcpClients ?? []) {
      if (c.botId !== 'unknown') set.add(c.botId);
    }

    const edgeRuleBots = new Set(
      (topology?.edges ?? [])
        .filter((e) => e.kind === 'routes_to' && e.to.startsWith('bot:'))
        .map((e) => e.to.slice('bot:'.length)),
    );

    return [...set]
      .sort((a, b) =>
        formatBotLabel(a, botDirectory).localeCompare(formatBotLabel(b, botDirectory)) ||
        a.localeCompare(b),
      )
      .map((botId) => {
        const node = nodeByBot.get(botId);
        const meta = node?.meta ?? {};
        const wh = webhookByBot.get(botId);
        const orcaBot = topology?.orca.bots.find(
          (b) => (b.id ?? b.name) === botId || b.name === botId,
        );
        const client = mcpByBot.get(botId);
        const displayName = formatBotLabel(
          botId,
          botDirectory,
          (typeof meta.displayName === 'string' ? meta.displayName : undefined) ??
            node?.label ??
            orcaBot?.name ??
            wh?.botDisplayName,
        );

        const orcaWebhookDetected =
          typeof meta.orcaWebhookDetected === 'boolean'
            ? meta.orcaWebhookDetected
            : (topology?.orca.webhooksByBot[botId]?.length ?? 0) > 0 ||
              (topology?.orca.automations ?? []).some(
                (a) => (a.botId ?? a.bot) === botId && a.triggerType === 'webhook',
              );

        const ruleReferenced =
          typeof meta.ruleReferenced === 'boolean' ? meta.ruleReferenced : edgeRuleBots.has(botId);

        const optedIn =
          typeof meta.optedIn === 'boolean'
            ? meta.optedIn
            : topology?.webhookOptIn
              ? topology.webhookOptIn.optInBotIds.includes(botId)
              : typeof wh?.optedIn === 'boolean'
                ? wh.optedIn
                : Boolean(wh?.urlConfigured || ruleReferenced);

        const visibleByDefault =
          typeof meta.visibleByDefault === 'boolean'
            ? meta.visibleByDefault
            : optedIn || orcaWebhookDetected || ruleReferenced;

        return {
          botId,
          displayName,
          wh,
          orcaBot,
          client,
          optedIn,
          orcaWebhookDetected,
          ruleReferenced,
          visibleByDefault,
          excluded: !visibleByDefault,
        };
      });
  }, [topology, webhooks, webhookByBot, mcpByBot, botDirectory]);

  const botInfoById = React.useMemo(
    () => new Map(botInfos.map((b) => [b.botId, b])),
    [botInfos],
  );
  const excludedBotCount = React.useMemo(
    () => botInfos.filter((b) => b.excluded).length,
    [botInfos],
  );
  const visibleBotInfos = React.useMemo(
    () => botInfos.filter((b) => !b.excluded || showExcludedBots),
    [botInfos, showExcludedBots],
  );

  const { flowNodes, flowEdges, cardSections } = React.useMemo(() => {
    const nodes: Node<FlowCardNodeData>[] = [];
    const edges: Edge[] = [];
    const sourceItems: Array<{ id: string; data: FlowCardNodeData }> = [];
    const daemonItems: Array<{ id: string; data: FlowCardNodeData }> = [];
    const botItems: Array<{ id: string; data: FlowCardNodeData }> = [];
    const mcpSkillItems: Array<{ id: string; data: FlowCardNodeData }> = [];

    const addNode = (
      id: string,
      position: { x: number; y: number },
      data: FlowCardNodeData,
      bucket: Array<{ id: string; data: FlowCardNodeData }>,
    ) => {
      nodes.push({ id, type: 'flowCard', position, data });
      bucket.push({ id, data });
    };

    const ext = topology?.extension;
    const extBadge = extensionStageBadge(ext?.stage, ext?.degraded);
    addNode(
      'source:discord',
      { x: 20, y: 20 },
      {
        title: 'Discord → Chrome Extension',
        subtitle: ext?.extensionVersion ? `v${ext.extensionVersion}` : 'CDP Push',
        badgeText: extBadge.label,
        badgeVariant: extBadge.variant,
        metaLines: [
          `HB: ${formatRelativeAge(ext?.lastHeartbeatAt, nowMs)}${ext?.degraded ? ' (delayed)' : ''}`,
          `Tabs: ${ext?.tabsCount ?? 0} · CDP: ${ext?.cdpAttachedCount ?? 0} · GW: ${ext?.gatewayReadyCount ?? 0}`,
        ],
        iconKind: 'source',
        selection: { kind: 'discord' },
        onSelect: setSelected,
      },
      sourceItems,
    );
    edges.push({
      id: 'e-discord-router',
      source: 'source:discord',
      target: 'router:smart',
      label: 'push',
      markerEnd: { type: MarkerType.ArrowClosed },
      animated: ext?.stage === 'gateway_ready',
    });

    const gchat = pollerMap.get('google_chat');
    addNode(
      'source:google_chat',
      { x: 20, y: 150 },
      {
        title: 'Google Chat Poller',
        subtitle: gchat ? `${Math.round(gchat.intervalMs / 1000)}s interval` : 'poll',
        badgeText: gchat?.running ? 'polling' : gchat?.enabled ? gchat.authStatus : 'disabled',
        badgeVariant:
          gchat?.authStatus === 'auth_required' || gchat?.authStatus === 'auth_failed'
            ? 'err'
            : gchat?.enabled
              ? 'ok'
              : 'default',
        metaLines: [
          `Last: ${formatRelativeAge(gchat?.lastPolledAt, nowMs)} (${formatDurationMs(gchat?.lastLatencyMs)})`,
          `Errors: ${gchat?.consecutiveFailures ?? 0}`,
        ],
        iconKind: 'source',
        selection: { kind: 'poller', source: 'google_chat' },
        onSelect: setSelected,
      },
      sourceItems,
    );
    edges.push({
      id: 'e-gchat-router',
      source: 'source:google_chat',
      target: 'router:smart',
      label: 'poll',
      markerEnd: { type: MarkerType.ArrowClosed },
    });

    const gmail = pollerMap.get('gmail');
    addNode(
      'source:gmail',
      { x: 20, y: 280 },
      {
        title: 'Gmail Poller',
        subtitle: gmail ? `${Math.round(gmail.intervalMs / 1000)}s interval` : 'poll',
        badgeText: gmail?.running ? 'polling' : gmail?.enabled ? gmail.authStatus : 'disabled',
        badgeVariant:
          gmail?.authStatus === 'auth_required' || gmail?.authStatus === 'auth_failed'
            ? 'err'
            : gmail?.enabled
              ? 'ok'
              : 'default',
        metaLines: [
          `Last: ${formatRelativeAge(gmail?.lastPolledAt, nowMs)} (${formatDurationMs(gmail?.lastLatencyMs)})`,
          `CLE triggers: ${gmailCleTriggerCount}`,
        ],
        iconKind: 'source',
        selection: { kind: 'poller', source: 'gmail' },
        onSelect: setSelected,
      },
      sourceItems,
    );
    edges.push({
      id: 'e-gmail-router',
      source: 'source:gmail',
      target: 'router:smart',
      label: 'poll',
      markerEnd: { type: MarkerType.ArrowClosed },
    });
    edges.push({
      id: 'e-gmail-cle',
      source: 'source:gmail',
      target: 'source:cle',
      label: `source.sync_requested (${gmailCleTriggerCount})`,
      style: { strokeDasharray: '4 3' },
      markerEnd: { type: MarkerType.ArrowClosed },
    });

    const mfaBadge = cleMfaBadge(clePoller);
    addNode(
      'source:cle',
      { x: 20, y: 420 },
      {
        title: 'CLE (LMS)',
        subtitle: `Daily ${String(clePoller?.healthDetail?.dailySyncTimeJst ?? '03:45')} JST`,
        badgeText: mfaBadge.label,
        badgeVariant: mfaBadge.variant,
        metaLines: [
          `Last sync: ${formatRelativeAge(clePoller?.lastPolledAt, nowMs)}`,
          `Courses: ${String(clePoller?.healthDetail?.coursesCount ?? 0)}`,
        ],
        iconKind: 'source',
        selection: { kind: 'poller', source: 'cle' },
        onSelect: setSelected,
      },
      sourceItems,
    );
    edges.push({
      id: 'e-cle-router',
      source: 'source:cle',
      target: 'router:smart',
      label: 'hybrid',
      markerEnd: { type: MarkerType.ArrowClosed },
    });

    // Column 2: Daemon Core & Smart Router + Daemon /mcp
    const routerNode = topology?.nodes.find((n) => n.id === 'router:smart');
    const rulesCount = typeof routerNode?.meta?.rulesCount === 'number' ? routerNode.meta.rulesCount : 0;
    addNode(
      'router:smart',
      { x: 330, y: 130 },
      {
        title: 'Smart Router & Outbox',
        subtitle: `bridge-daemon · ${rulesCount} rules`,
        badgeText: storageQuery.data?.stats.ftsEnabled ? 'FTS5 Active' : 'Active',
        badgeVariant: 'ok',
        metaLines: [
          `Pending windows: ${outboxCounts.pending} · DLQ: ${outboxCounts.dead_letter}`,
          `24h: ${ingestedTotal} in / ${deliveredTotal} sent`,
        ],
        iconKind: 'router',
        selection: { kind: 'router' },
        onSelect: setSelected,
      },
      daemonItems,
    );

    addNode(
      'daemon:mcp',
      { x: 330, y: 310 },
      {
        title: 'Daemon /mcp & SQLite',
        subtitle: 'Orca-managed MCP Host',
        badgeText: `${topology?.mcpClients.length ?? 0} clients`,
        badgeVariant: 'info',
        metaLines: [
          `24h calls: ${mcpCallsTotal} (avg ${avgMcpMs ?? '—'}ms)`,
          `DB: ${formatBytes(storageQuery.data?.stats.dbSizeBytes ?? 0)}`,
        ],
        iconKind: 'db',
        selection: { kind: 'daemon_mcp' },
        onSelect: setSelected,
      },
      daemonItems,
    );

    // Column 3: Webhooks & Orca Bots (filtered by opt-in visibility unless toggled)
    visibleBotInfos.forEach((info, idx) => {
      const {
        botId,
        displayName,
        wh,
        client,
        orcaBot,
        optedIn,
        orcaWebhookDetected,
        ruleReferenced,
        excluded,
      } = info;
      const dirEntry = botDirectory[botId];
      const botWarnings = excluded
        ? []
        : (topology?.warnings ?? []).filter((w) => w.entityId === botId);
      const configured = Boolean(wh?.urlConfigured && wh?.secretConfigured);
      const y = 30 + idx * 140;
      const shortIdSuffix = botId !== displayName ? ` · ${formatShortBotId(botId)}` : '';

      let badgeText = 'Webhook 対象外';
      let badgeVariant: FlowCardNodeData['badgeVariant'] = 'default';
      let subtitle = orcaBot
        ? `Orca Bot (${orcaBot.status ?? 'active'})${shortIdSuffix}`
        : dirEntry?.status === 'missing_in_orca'
          ? `Orca 未検出 (${formatShortBotId(botId)})`
          : `Webhook Target${shortIdSuffix}`;
      let metaLines = [
        wh?.lastTestResult
          ? `Test: ${wh.lastTestResult.ok ? 'OK' : 'ERR'} (${wh.lastTestResult.latencyMs ?? 0}ms)`
          : 'Test: not run',
        client ? `MCP: ${client.totalCalls} calls (${client.avgLatencyMs}ms)` : 'MCP: 0 calls',
      ];

      if (excluded) {
        badgeText = 'Webhook 対象外';
        badgeVariant = 'default';
        subtitle = orcaBot
          ? `Orca Bot (対象外)${shortIdSuffix}`
          : wh?.urlConfigured
            ? `Vault 残存 (対象外)${shortIdSuffix}`
            : `Webhook 対象外${shortIdSuffix}`;
        metaLines = [
          'Social Bridge 連携対象外',
          client ? `MCP: ${client.totalCalls} calls` : 'Webhook 配信なし',
        ];
      } else if (!optedIn && orcaWebhookDetected) {
        badgeText = 'オプトイン候補';
        badgeVariant = 'info';
        subtitle = `Orca Webhook 検出済 · 未オプトイン${shortIdSuffix}`;
      } else if (!optedIn && ruleReferenced) {
        badgeText = '未オプトイン (参照中)';
        badgeVariant = 'err';
        subtitle = orcaBot
          ? `Orca Bot (未オプトイン)${shortIdSuffix}`
          : `ルーティング宛先 (対象外)${shortIdSuffix}`;
      } else if (optedIn) {
        badgeText = configured ? 'Signed WH' : wh?.urlConfigured ? 'No whsec_' : 'Opted-in · 未設定';
        badgeVariant = configured ? 'ok' : 'warn';
      }

      addNode(
        `bot:${botId}`,
        { x: 640, y },
        {
          title: displayName,
          subtitle,
          badgeText,
          badgeVariant,
          metaLines,
          driftCount: botWarnings.length,
          muted: excluded,
          iconKind: 'bot',
          selection: { kind: 'bot', botId },
          onSelect: setSelected,
        },
        botItems,
      );

      if (!excluded) {
        edges.push({
          id: `e-router-bot-${botId}`,
          source: 'router:smart',
          target: `bot:${botId}`,
          label: optedIn ? (configured ? 'webhook' : 'opted-in') : orcaWebhookDetected ? 'candidate' : 'blocked',
          ...(!optedIn
            ? {
                style: ruleReferenced
                  ? { stroke: '#dc2626', strokeDasharray: '4 3' }
                  : { strokeDasharray: '4 3' },
              }
            : {}),
          markerEnd: { type: MarkerType.ArrowClosed },
        });
      }

      if (client || (!excluded && orcaBot)) {
        edges.push({
          id: `e-bot-mcp-${botId}`,
          source: `bot:${botId}`,
          target: 'daemon:mcp',
          label: client ? `Orca MCP (${client.totalCalls})` : 'Orca MCP',
          style: { stroke: '#2563eb' },
          markerEnd: { type: MarkerType.ArrowClosed },
        });
      }
    });

    // Column 4: Direct MCP servers & Built-in CLI/Skills
    const directServers = topology?.agent.mcpServers ?? [];
    directServers.forEach((srv, idx) => {
      const y = 30 + idx * 120;
      addNode(
        `direct-mcp:${srv.name}`,
        { x: 940, y },
        {
          title: `Direct MCP: ${srv.name}`,
          subtitle: srv.urlDisplay ?? srv.command ?? srv.transport,
          badgeText: srv.disabled ? 'disabled' : srv.transport,
          badgeVariant: srv.disabled ? 'default' : 'warn',
          metaLines: [
            'Agent direct (bypass Daemon /mcp)',
            `Disabled tools: ${srv.disabledTools.length}`,
          ],
          iconKind: 'mcp',
          selection: { kind: 'direct_mcp', name: srv.name },
          onSelect: setSelected,
        },
        mcpSkillItems,
      );
    });

    const skillsCount = topology?.agent.skills.length ?? 0;
    addNode(
      'agent:skills',
      { x: 940, y: 30 + directServers.length * 120 + 20 },
      {
        title: 'Built-in CLI & Skills',
        subtitle: 'AI Agent Plugins',
        badgeText: `${skillsCount} skills`,
        badgeVariant: 'info',
        metaLines: [
          skillsCount > 0
            ? topology!.agent.skills
                .slice(0, 2)
                .map((s) => s.name)
                .join(', ')
            : 'No plugin skills detected',
        ],
        iconKind: 'skill',
        selection: { kind: 'skills' },
        onSelect: setSelected,
      },
      mcpSkillItems,
    );

    const sections: TopologyCardSection[] = [
      { id: 'sources', title: '入力ソース (Sources)', items: sourceItems },
      { id: 'daemon', title: 'Bridge Daemon', items: daemonItems },
      { id: 'bots', title: 'Orca Bots & Webhooks', items: botItems },
      { id: 'mcp', title: 'MCP クライアント & スキル', items: mcpSkillItems },
    ];

    return { flowNodes: nodes, flowEdges: edges, cardSections: sections };
  }, [
    topology,
    pollerMap,
    nowMs,
    gmailCleTriggerCount,
    clePoller,
    storageQuery.data,
    outboxCounts.pending,
    outboxCounts.dead_letter,
    ingestedTotal,
    deliveredTotal,
    mcpCallsTotal,
    avgMcpMs,
    visibleBotInfos,
    showExcludedBots,
  ]);

  const renderDetailSheetContent = (sel: DetailSelection, topo: TopologyResponse | undefined) => {
    if (sel.kind === 'discord') {
      const ext = topo?.extension;
      const healthBadge = extensionConnectionHealthBadge(ext);
      return (
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Connection Status</span>
            <Badge variant={healthBadge.variant}>{healthBadge.label}</Badge>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Heartbeat Stage</span>
            <Badge variant={extensionStageBadge(ext?.stage, ext?.degraded).variant}>{ext?.stage ?? 'disconnected'}</Badge>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Last Heartbeat</span>
            <span className="font-mono tabular-nums">{formatRelativeAge(ext?.lastHeartbeatAt, nowMs)}</span>
          </div>
          {ext?.stalenessThresholdMs !== undefined && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Heartbeat TTL (Warn / Timeout)</span>
              <span className="font-mono tabular-nums">
                {formatDurationMs(ext.degradedThresholdMs)} / {formatDurationMs(ext.stalenessThresholdMs)}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Auto-Attach / Decode Errors / Queue</span>
            <span className="font-mono tabular-nums">
              {String(ext?.autoAttachEnabled ?? false)} / {ext?.decodeErrors ?? 0} / {ext?.queueDepth ?? 0}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Attached Tab / Sent Events</span>
            <span className="font-mono tabular-nums">
              {ext?.attachedTabId != null ? `#${ext.attachedTabId}` : 'none'} / {ext?.sentEventsCount ?? 0}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Last CDP Frame</span>
            <span className="font-mono tabular-nums">{formatRelativeAge(ext?.lastCdpFrameAt, nowMs)}</span>
          </div>
          {ext?.detachReason && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Detach Reason</span>
              <span className="font-mono break-all">{ext.detachReason}</span>
            </div>
          )}
          {ext?.lastError && (
            <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-red-600 dark:text-red-300 break-words">
              {ext.lastError}
            </div>
          )}
          <div className="space-y-1.5 pt-2 border-t border-border">
            <div className="font-semibold">Attached Tabs ({ext?.tabs.length ?? 0})</div>
            {(ext?.tabs.length ?? 0) === 0 ? (
              <p className="text-muted-foreground">Discord タブは検出されていません。</p>
            ) : (
              ext?.tabs.map((tab) => (
                <div key={tab.tabId} className="rounded border border-border p-2 space-y-1">
                  <div className="flex justify-between font-mono">
                    <span>Tab #{tab.tabId}</span>
                    <span>{tab.gatewayReady ? 'Gateway READY' : tab.cdpAttached ? 'CDP Attached' : 'Idle'}</span>
                  </div>
                  {tab.url && <div className="truncate text-[11px] text-muted-foreground">{tab.url}</div>}
                </div>
              ))
            )}
          </div>
          <div className="pt-2 flex gap-2">
            <Button size="sm" variant="outline" onClick={() => onNavigateTab('config')}>
              設定・保持ポリシーへ
            </Button>
          </div>
        </div>
      );
    }

    if (sel.kind === 'poller') {
      const poller = pollerMap.get(sel.source);
      const isCle = sel.source === 'cle';
      const mfa = isCle ? cleMfaBadge(poller) : null;
      return (
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Auth / Health</span>
            <Badge variant={isCle && mfa ? mfa.variant : poller?.enabled ? 'ok' : 'default'}>
              {isCle && mfa ? mfa.label : poller?.authStatus ?? 'unknown'}
            </Badge>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Polling Interval</span>
            <span className="font-mono tabular-nums">{formatDurationMs(poller?.intervalMs)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Last Poll / Latency</span>
            <span className="font-mono tabular-nums">
              {formatRelativeAge(poller?.lastPolledAt, nowMs)} ({formatDurationMs(poller?.lastLatencyMs)})
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Consecutive Failures</span>
            <span className="font-mono tabular-nums">{poller?.consecutiveFailures ?? 0}</span>
          </div>
          {poller?.lastError && (
            <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-red-600 dark:text-red-300 break-words">
              {poller.lastError}
            </div>
          )}
          <div className="flex flex-wrap gap-2 pt-2 border-t border-border">
            <Button
              size="sm"
              onClick={() => triggerPollerMutation.mutate(sel.source)}
              disabled={triggerPollerMutation.isPending}
            >
              <Play className="h-3 w-3" />
              {isCle ? 'Sync Now' : 'Poll Now'}
            </Button>
            <Button size="sm" variant="outline" onClick={() => onNavigateTab('config')}>
              認証・ポーリング設定へ
            </Button>
          </div>
        </div>
      );
    }

    if (sel.kind === 'bot') {
      const info = botInfoById.get(sel.botId);
      const botWebhooks = webhooksByBot.get(sel.botId) ?? [];
      const wh = info?.wh ?? webhookByBot.get(sel.botId);
      const testableWebhooks = botWebhooks.filter((item) => item.urlConfigured);
      const client = info?.client ?? mcpByBot.get(sel.botId);
      const optedIn = info?.optedIn ?? false;
      const orcaWebhookDetected = info?.orcaWebhookDetected ?? false;
      const ruleReferenced = info?.ruleReferenced ?? false;
      const excluded = info?.excluded ?? !optedIn;
      const botWarnings = (topo?.warnings ?? []).filter((w) => w.entityId === sel.botId);
      const toolsInfo = topo?.orca.toolsByBot[sel.botId];
      const reviewBots = Array.isArray(reviewStatusQuery.data?.bots) ? reviewStatusQuery.data.bots : [];
      const reviewBot = reviewBots.find((b) => b.botId === sel.botId);
      return (
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Webhook 連携状態</span>
            <Badge
              variant={
                optedIn
                  ? 'ok'
                  : orcaWebhookDetected
                    ? 'info'
                    : ruleReferenced
                      ? 'err'
                      : 'default'
              }
            >
              {optedIn
                ? 'オプトイン済み'
                : orcaWebhookDetected
                  ? 'オプトイン候補 (Orca Webhook 検出)'
                  : ruleReferenced
                    ? '未オプトイン (ルール参照あり)'
                    : wh?.urlConfigured
                      ? 'Vault 残存 (対象外)'
                      : 'Webhook 対象外'}
            </Badge>
          </div>
          {!optedIn && (
            <div className="rounded-md border border-border bg-muted/40 p-2.5 space-y-1.5 text-[11px] text-muted-foreground">
              <p>
                {orcaWebhookDetected
                  ? 'Orca 側に Webhook Automation が検出されていますが、Daemon 側で未オプトインのため連携は無効です。'
                  : ruleReferenced
                    ? 'ルーティングルールで宛先に指定されていますが、現在未オプトインのため配信がブロックされています。オプトインを ON にしてください。'
                    : wh?.urlConfigured
                      ? 'Daemon Vault に Webhook URL が保存されていますが、現在オプトイン OFF のため配信は停止しています。'
                      : 'この Bot は Social Bridge の Webhook 連携対象外（未オプトイン）です。既定トポロジやドリフト警告の対象から除外されています。'}
              </p>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Webhook Vault</span>
            <Badge variant={wh?.urlConfigured && wh?.secretConfigured ? 'ok' : optedIn ? 'warn' : 'default'}>
              {wh?.urlConfigured ? (wh.secretConfigured ? 'Configured + Signed' : 'Missing whsec_') : 'Not Configured'}
            </Badge>
          </div>
          {botWebhooks
            .filter((item) => Boolean(item.maskedUrl))
            .map((item) => (
              <div key={item.webhookRef} className="font-mono text-[11px] bg-muted rounded px-2 py-1 break-all">
                {botWebhooks.length > 1 && (
                  <span className="text-muted-foreground mr-1.5">[{item.webhookRef}]</span>
                )}
                {item.maskedUrl}
              </div>
            ))}
          {!excluded && botWarnings.length > 0 && (
            <div className="space-y-1">
              <div className="font-semibold text-amber-600 dark:text-amber-300">Drift Warnings</div>
              {botWarnings.map((w, i) => (
                <div key={i} className="rounded border border-amber-500/40 bg-amber-500/10 p-2 break-words">
                  {w.message}
                </div>
              ))}
            </div>
          )}
          {client && (
            <div className="space-y-1.5 pt-2 border-t border-border">
              <div className="font-semibold">
                Daemon /mcp Telemetry ({client.totalCalls} calls · avg {client.avgLatencyMs}ms)
              </div>
              {Object.entries(client.tools).map(([toolName, stat]) => (
                <div key={toolName} className="flex justify-between gap-2 font-mono text-[11px] bg-muted/60 rounded px-2 py-1">
                  <span className="truncate">{toolName}</span>
                  <span className="tabular-nums shrink-0">
                    {stat.calls} calls / {stat.errors} err
                  </span>
                </div>
              ))}
            </div>
          )}
          {toolsInfo && (
            <div className="space-y-1 pt-2 border-t border-border">
              <div className="font-semibold">Orca Bot Tools</div>
              <div className="text-muted-foreground break-words">
                Own: {toolsInfo.own.join(', ') || '—'} · Inherited: {toolsInfo.inherited.join(', ') || '—'}
              </div>
            </div>
          )}
          {reviewBot && (
            <div className="space-y-1.5 pt-2 border-t border-border">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">日次振り返りカーソル ({reviewBot.role})</span>
                <Badge variant={reviewBot.isStale24h ? 'err' : 'ok'}>
                  {reviewBot.isStale24h ? '24h 超滞留' : '正常'}
                </Badge>
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                <div className="rounded bg-muted/50 px-2 py-1">
                  Tier 1/2/3 未処理:{' '}
                  <span className="font-mono font-semibold tabular-nums">
                    {reviewBot.pendingTier1Count} / {reviewBot.pendingTier2Count} / {reviewBot.pendingTier3Count}
                  </span>
                </div>
                <div className="rounded bg-muted/50 px-2 py-1">
                  未振り返り通数:{' '}
                  <span className="font-mono font-semibold tabular-nums">
                    {reviewBot.pendingMessagesCount}
                  </span>
                </div>
                <div className="rounded bg-muted/50 px-2 py-1 col-span-2">
                  最終成功:{' '}
                  <span className="font-mono tabular-nums">
                    {reviewBot.lastSuccessfulAt ? formatDateTimeLocal(reviewBot.lastSuccessfulAt) : '未実行'}
                  </span>
                </div>
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2 pt-2">
            {!optedIn && (
              <Button
                size="sm"
                data-testid="sheet-opt-in-bot-btn"
                onClick={() => optInBotMutation.mutate({ botId: sel.botId, optedIn: true })}
                disabled={optInBotMutation.isPending}
              >
                <PlusCircle className="h-3.5 w-3.5" />
                Webhook 対象にオプトイン (ON)
              </Button>
            )}
            {optedIn &&
              testableWebhooks.map((item) => (
                <Button
                  key={item.webhookRef}
                  size="sm"
                  onClick={() => testWebhookMutation.mutate(item.webhookRef)}
                  disabled={testWebhookMutation.isPending}
                >
                  <Send className="h-3 w-3" />
                  {testableWebhooks.length > 1 ? `Test (${item.webhookRef})` : 'Test Webhook'}
                </Button>
              ))}
            <Button size="sm" variant="outline" onClick={() => onNavigateTab('routing')}>
              ルーティング・Webhook設定へ
            </Button>
          </div>
        </div>
      );
    }

    if (sel.kind === 'daemon_mcp') {
      const clients = topo?.mcpClients ?? [];
      return (
        <div className="space-y-3 text-xs">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Active MCP Clients</span>
            <span className="font-mono tabular-nums">{clients.length}</span>
          </div>
          {clients.map((c) => (
            <div key={c.botId} className="rounded border border-border p-2 space-y-1">
              <div className="flex justify-between font-semibold">
                <span title={c.botId}>{formatBotLabel(c.botId, botDirectory)}</span>
                <span className="font-mono tabular-nums">
                  {c.totalCalls} calls · {c.avgLatencyMs}ms
                </span>
              </div>
              <div className="text-[11px] text-muted-foreground font-mono break-all">Last: {c.lastMethod}</div>
            </div>
          ))}
        </div>
      );
    }

    if (sel.kind === 'direct_mcp') {
      const srv = topo?.agent.mcpServers.find((s) => s.name === sel.name);
      return (
        <div className="space-y-2 text-xs">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Transport</span>
            <Badge>{srv?.transport ?? 'unknown'}</Badge>
          </div>
          <div className="font-mono text-[11px] bg-muted rounded px-2 py-1 break-all">
            {srv?.urlDisplay ?? srv?.command ?? '—'}
          </div>
          <p className="text-muted-foreground">
            Agent が Daemon /mcp を経由せず直接接続する MCP サーバー設定です（秘密情報はマスクされています）。
          </p>
        </div>
      );
    }

    if (sel.kind === 'skills') {
      const skills = topo?.agent.skills ?? [];
      return (
        <div className="space-y-2 text-xs">
          {skills.length === 0 ? (
            <p className="text-muted-foreground">検出されたプラグインスキルはありません。</p>
          ) : (
            skills.map((s) => (
              <div key={`${s.plugin}:${s.name}`} className="rounded border border-border p-2">
                <div className="font-semibold">
                  {s.name} <span className="font-mono text-[11px] text-muted-foreground">({s.plugin})</span>
                </div>
                {s.description && <div className="text-[11px] text-muted-foreground mt-0.5 break-words">{s.description}</div>}
              </div>
            ))
          )}
        </div>
      );
    }

    return (
      <div className="space-y-3 text-xs">
        <div className="flex justify-between">
          <span className="text-muted-foreground">Pending / Delivering</span>
          <span className="font-mono tabular-nums">
            {outboxCounts.pending} / {outboxCounts.delivering}
          </span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">Dead Letter (DLQ)</span>
          <span className="font-mono tabular-nums">{outboxCounts.dead_letter}</span>
        </div>
        <div className="flex flex-wrap gap-2 pt-2">
          <Button size="sm" onClick={() => onNavigateTab('routing')}>
            スマートルーティング編集へ
          </Button>
          <Button size="sm" variant="outline" onClick={() => onNavigateTab('metrics')}>
            監査ログ / DLQ へ
          </Button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3 sm:space-y-4 min-w-0">
      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">24h 受信イベント総数</CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold tabular-nums font-mono">{ingestedTotal.toLocaleString()}</div>
            <div className="mt-1 text-[11px] text-muted-foreground truncate tabular-nums">
              {Object.entries(ingestedBySource)
                .map(([k, v]) => `${k}: ${v}`)
                .join(' · ') || 'No ingested events yet'}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">24h Webhook 配送</CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold tabular-nums font-mono">
              {deliveredTotal}{' '}
              <span className="text-xs sm:text-sm font-normal text-muted-foreground">/ {deliveredTotal + failedTotal}</span>
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground truncate tabular-nums">
              平均: {avgDeliveryMs !== null ? `${avgDeliveryMs}ms` : '—'} · 失敗 {failedTotal}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">デバウンス待機 (Outbox)</CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold tabular-nums font-mono">{outboxCounts.pending} 件</div>
            <div className="mt-1 text-[11px] text-muted-foreground truncate tabular-nums">
              最短: {shortestDueMs !== null ? formatDurationMs(shortestDueMs) : '—'} · DLQ {outboxCounts.dead_letter}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">24h Daemon /mcp</CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold tabular-nums font-mono">{mcpCallsTotal} calls</div>
            <div className="mt-1 text-[11px] text-muted-foreground truncate tabular-nums">
              平均 {avgMcpMs !== null ? `${avgMcpMs}ms` : '—'} · DB {formatBytes(storageQuery.data?.stats.dbSizeBytes ?? 0)}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Daily Review Cursor Status Strip */}
      {Array.isArray(reviewStatusQuery.data?.bots) && reviewStatusQuery.data.bots.length > 0 && (
        <Card data-testid="review-status-summary">
          <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2">
            <div className="min-w-0">
              <CardTitle className="text-sm">日次振り返りカーソル状態 (深夜 /mcp/review)</CardTitle>
              <p className="text-xs text-muted-foreground mt-0.5">
                {reviewStatusQuery.data?.windowCheck?.windowLabel ?? '03:30-06:30 JST'} ·{' '}
                {reviewStatusQuery.data?.windowCheck?.allowed ? '実行ウィンドウ解放中' : '日中は自動ロック中'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={reviewStatusQuery.data?.windowCheck?.allowed ? 'ok' : 'default'}>
                {reviewStatusQuery.data?.windowCheck?.allowed
                  ? reviewStatusQuery.data?.windowCheck?.reason === 'temporary_unlock'
                    ? '一時ロック解除中'
                    : '実行可能ウィンドウ'
                  : `ロック (${reviewStatusQuery.data?.windowCheck?.currentJstHHMM ?? '--:--'} JST)`}
              </Badge>
              <Button size="sm" variant="outline" onClick={() => onNavigateTab('config')}>
                振り返り設定
              </Button>
              <Button size="sm" variant="outline" onClick={() => onNavigateTab('metrics')}>
                バッチ履歴
              </Button>
            </div>
          </CardHeader>
          <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            {reviewStatusQuery.data.bots.map((rb) => (
              <div
                key={rb.botId}
                className={cn(
                  'rounded-lg border p-2.5 text-xs space-y-1.5 min-w-0',
                  rb.isStale24h ? 'border-red-500/60 bg-red-500/5' : 'border-border bg-background/60',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold truncate">{rb.botDisplayName}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    {rb.isStale24h && <Badge variant="err">24h滞留</Badge>}
                    <Badge variant={rb.pendingTier1Count > 0 ? 'warn' : 'ok'}>
                      T1:{rb.pendingTier1Count} / T2:{rb.pendingTier2Count}
                    </Badge>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground tabular-nums">
                  <span>未処理: {rb.pendingMessagesCount}件 (T3:{rb.pendingTier3Count})</span>
                  <span>
                    最終成功: {rb.lastSuccessfulAt ? formatRelativeAge(rb.lastSuccessfulAt, nowMs) : '未実行'}
                  </span>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Drift Warnings Banner */}
      {(topology?.warnings.length ?? 0) > 0 && (
        <Card className="border-amber-500/40 bg-amber-500/5">
          <CardContent className="py-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
              <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
              <span className="font-semibold">Configuration / Drift Diagnostics:</span>
              {topology!.warnings.slice(0, 3).map((w, idx) => (
                <Badge
                  key={idx}
                  variant={w.severity === 'error' ? 'err' : w.severity === 'warning' ? 'warn' : 'info'}
                  className="max-w-full whitespace-normal text-left"
                >
                  {w.message}
                </Badge>
              ))}
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => refreshMutation.mutate()}
              disabled={refreshMutation.isPending}
            >
              <RefreshCw className={cn('h-3 w-3', refreshMutation.isPending && 'animate-spin')} />
              再診断
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Interactive End-to-End Topology (Card List / Graph Toggle) */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2">
          <div className="min-w-0">
            <CardTitle>End-to-End Topology (Sources → Smart Router → Orca Bots → MCP)</CardTitle>
            <p className="text-xs text-muted-foreground mt-1">
              {viewMode === 'cards'
                ? 'カードをタップすると下部ドロワーに診断・即時アクションを表示します。'
                : 'ノードをクリックすると詳細ドロワーに診断・即時アクションを表示します。'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor="toggle-excluded-bots"
              className="inline-flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 md:py-1 text-xs cursor-pointer select-none"
            >
              <Switch
                id="toggle-excluded-bots"
                data-testid="toggle-excluded-bots"
                aria-label="対象外 Bot も表示"
                checked={showExcludedBots}
                onCheckedChange={setShowExcludedBots}
              />
              <span className="whitespace-nowrap">
                対象外 Bot も表示
                <span className="ml-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                  ({excludedBotCount})
                </span>
              </span>
            </label>

            <div
              role="group"
              aria-label="トポロジ表示モード"
              className="inline-flex rounded-md border border-border bg-muted/50 p-0.5"
            >
              <button
                type="button"
                data-testid="topology-mode-cards"
                aria-pressed={viewMode === 'cards'}
                onClick={() => setViewMode('cards')}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 md:py-1 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap',
                  viewMode === 'cards'
                    ? 'bg-primary text-primary-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                カード一覧
              </button>
              <button
                type="button"
                data-testid="topology-mode-graph"
                aria-pressed={viewMode === 'graph'}
                onClick={() => setViewMode('graph')}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 md:py-1 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap',
                  viewMode === 'graph'
                    ? 'bg-primary text-primary-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Network className="h-3.5 w-3.5" />
                グラフ表示
              </button>
            </div>

            <Button
              size="sm"
              variant="outline"
              onClick={() => refreshMutation.mutate()}
              disabled={refreshMutation.isPending}
            >
              <RefreshCw className={cn('h-3 w-3', refreshMutation.isPending && 'animate-spin')} />
              <span className="hidden sm:inline">Inspector 更新</span>
              <span className="sm:hidden">更新</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {viewMode === 'cards' ? (
            <div data-testid="topology-card-list" className="space-y-4">
              {cardSections.map((section) => (
                <div key={section.id} className="space-y-2">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {section.title}
                  </div>
                  {section.items.length === 0 ? (
                    topologyQuery.isPending || webhooksQuery.isPending ? (
                      <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                        トポロジ情報を読み込み中...
                      </div>
                    ) : topologyQuery.isError || webhooksQuery.isError ? (
                      <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-300">
                        トポロジ情報の取得に失敗しました。再読み込みしてください。
                      </div>
                    ) : (
                      <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground flex flex-wrap items-center justify-between gap-2">
                        <span>
                          表示対象の Webhook Bot はありません
                          {excludedBotCount > 0 && `（対象外 Bot ${excludedBotCount} 件を非表示中）`}。
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {excludedBotCount > 0 && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setShowExcludedBots(true)}
                            >
                              対象外 Bot を表示
                            </Button>
                          )}
                          <Button size="sm" variant="outline" onClick={() => onNavigateTab('routing')}>
                            画面2でオプトイン設定
                          </Button>
                        </div>
                      </div>
                    )
                  ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {section.items.map(({ id, data }) => (
                      <button
                        key={id}
                        type="button"
                        data-testid={`topology-card-${id}`}
                        onClick={() => data.onSelect(data.selection)}
                        className={cn(
                          'w-full rounded-lg border bg-card p-3 text-left shadow-xs transition-colors hover:border-primary active:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer',
                          data.muted
                            ? 'border-border/80 bg-muted/30 opacity-85'
                            : data.driftCount && data.driftCount > 0
                              ? 'border-amber-500/60'
                              : 'border-border',
                        )}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <NodeIcon kind={data.iconKind} />
                            <span className="truncate text-xs font-semibold">{data.title}</span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <Badge variant={data.badgeVariant}>{data.badgeText}</Badge>
                            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                          </div>
                        </div>
                        {data.subtitle && (
                          <div className="mt-1 truncate text-[11px] text-muted-foreground font-mono">
                            {data.subtitle}
                          </div>
                        )}
                        <div className="mt-2 space-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                          {data.metaLines.map((line, i) => (
                            <div key={i} className="break-words">
                              {line}
                            </div>
                          ))}
                        </div>
                        {data.driftCount !== undefined && data.driftCount > 0 && (
                          <div className="mt-1.5 flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-300">
                            <AlertTriangle className="h-3 w-3 shrink-0" />
                            <span>{data.driftCount} config drift warning(s)</span>
                          </div>
                        )}
                      </button>
                    ))}
                  </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div
              data-testid="topology-graph-view"
              className="h-[58dvh] min-h-[360px] md:h-[540px] w-full rounded-md border border-border bg-muted/20 overflow-hidden"
            >
              <ReactFlow
                nodes={flowNodes}
                edges={flowEdges}
                nodeTypes={NODE_TYPES}
                fitView
                nodesDraggable={false}
                nodesConnectable={false}
                elementsSelectable={true}
              >
                <Background gap={18} size={1} />
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
          )}

          {/* Quick-access poller action strip */}
          <div className="pt-1 flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-semibold text-muted-foreground">Quick Pollers:</span>
            {pollers.map((p) => (
              <Button
                key={p.source}
                size="sm"
                variant="outline"
                onClick={() => triggerPollerMutation.mutate(p.source)}
                disabled={triggerPollerMutation.isPending}
              >
                <Play className="h-3 w-3" />
                {p.source === 'cle' ? 'Sync CLE Now' : `Poll ${p.displayName}`}
              </Button>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Pending Outbox / Debounce Queue */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Pending Outbox / Debounce Windows ({pendingBatches.length})</CardTitle>
            <p className="text-xs text-muted-foreground mt-1">
              デバウンス待機中の会話をリアルタイム表示します。1クリックで即時配送（Flush）または破棄（Cancel）できます。
            </p>
          </div>
        </CardHeader>
        <CardContent>
          {pendingBatches.length === 0 ? (
            <div className="rounded-md border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
              現在デバウンス待機中の Outbox バッチはありません。
            </div>
          ) : isMobile ? (
            <div className="space-y-2.5">
              {pendingBatches.map((batch: OutboxBatchRecord) => {
                const dueMs = Math.max(0, Date.parse(batch.dueAt) - nowMs);
                const maxMs = batch.maxWaitAt
                  ? Math.max(0, Date.parse(batch.maxWaitAt) - nowMs)
                  : null;
                return (
                  <div
                    key={batch.batchId}
                    className="rounded-lg border border-border bg-background/60 p-3 space-y-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-mono font-semibold text-primary shrink-0">
                          [{batch.source}]
                        </span>
                        <span className="font-semibold truncate" title={batch.targetBotId}>
                          {formatBotLabel(batch.targetBotId, botDirectory)}
                        </span>
                      </div>
                      <Badge variant={handlingBadgeVariant(batch.handlingStatus)} className="shrink-0">
                        {batch.handlingStatus}
                      </Badge>
                    </div>
                    <div className="font-mono text-xs break-all text-foreground">
                      {batch.conversationKey}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                      <span>Msgs: {batch.windowState.envelopes.length}</span>
                      <span className="font-mono">
                        Due: {formatDurationMs(dueMs)}
                        {maxMs !== null && ` / max ${formatDurationMs(maxMs)}`}
                      </span>
                    </div>
                    <div className="flex gap-2 pt-1">
                      <Button
                        size="default"
                        className="flex-1 min-h-11"
                        onClick={() => flushMutation.mutate(batch.batchId)}
                        disabled={flushMutation.isPending}
                      >
                        <Send className="h-3.5 w-3.5" />
                        即時配送
                      </Button>
                      <Button
                        size="default"
                        variant="outline"
                        className="flex-1 min-h-11"
                        onClick={() => cancelMutation.mutate(batch.batchId)}
                        disabled={cancelMutation.isPending}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        破棄
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] text-muted-foreground bg-muted/40">
                    <th className="px-3 py-2 font-semibold">Source</th>
                    <th className="px-3 py-2 font-semibold">Conversation Key</th>
                    <th className="px-3 py-2 font-semibold">Target Bot</th>
                    <th className="px-3 py-2 font-semibold">Handling</th>
                    <th className="px-3 py-2 font-semibold text-right">Msgs</th>
                    <th className="px-3 py-2 font-semibold">Due / Max Wait</th>
                    <th className="px-3 py-2 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pendingBatches.map((batch: OutboxBatchRecord) => {
                    const dueMs = Math.max(0, Date.parse(batch.dueAt) - nowMs);
                    const maxMs = batch.maxWaitAt
                      ? Math.max(0, Date.parse(batch.maxWaitAt) - nowMs)
                      : null;
                    return (
                      <tr key={batch.batchId} className="border-b border-border/70 hover:bg-muted/30">
                        <td className="px-3 py-2 font-mono">{batch.source}</td>
                        <td className="px-3 py-2 font-mono max-w-[260px] truncate" title={batch.conversationKey}>
                          {batch.conversationKey}
                        </td>
                        <td className="px-3 py-2 font-semibold" title={batch.targetBotId}>
                          {formatBotLabel(batch.targetBotId, botDirectory)}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant={handlingBadgeVariant(batch.handlingStatus)}>
                            {batch.handlingStatus}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {batch.windowState.envelopes.length}
                        </td>
                        <td className="px-3 py-2 font-mono tabular-nums text-[11px]">
                          {formatDurationMs(dueMs)}
                          {maxMs !== null && (
                            <span className="text-muted-foreground"> / max {formatDurationMs(maxMs)}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              size="sm"
                              onClick={() => flushMutation.mutate(batch.batchId)}
                              disabled={flushMutation.isPending}
                            >
                              <Send className="h-3 w-3" />
                              即時配送
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => cancelMutation.mutate(batch.batchId)}
                              disabled={cancelMutation.isPending}
                            >
                              <Trash2 className="h-3 w-3" />
                              破棄
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Interactive Node Detail Sheet (Bottom sheet on mobile, right drawer on desktop) */}
      <Sheet open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        <SheetContent side="responsive" data-testid="topology-detail-sheet">
          <SheetHeader>
            <SheetTitle>
              {selected?.kind === 'discord' && 'Discord → Chrome Extension (CDP)'}
              {selected?.kind === 'poller' && `Poller: ${selected.source}`}
              {selected?.kind === 'router' && 'Smart Router & Debounce Outbox'}
              {selected?.kind === 'daemon_mcp' && 'Daemon /mcp & SQLite Control Plane'}
              {selected?.kind === 'bot' &&
                `Orca Bot: ${formatBotLabel(selected.botId, botDirectory)}`}
              {selected?.kind === 'direct_mcp' && `Direct MCP: ${selected.name}`}
              {selected?.kind === 'skills' && 'AI Agent Built-in CLI / Skills'}
            </SheetTitle>
            <SheetDescription>
              {selected?.kind === 'bot' && selected.botId !== formatBotLabel(selected.botId, botDirectory) ? (
                <span className="font-mono text-[11px] mr-2">ID: {selected.botId} ·</span>
              ) : null}
              Inspected at {formatDateTimeLocal(topology?.inspectedAt)}
            </SheetDescription>
          </SheetHeader>
          {selected && renderDetailSheetContent(selected, topology)}
        </SheetContent>
      </Sheet>
    </div>
  );
}
