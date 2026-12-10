import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DEFAULT_MAX_DIGEST_CHARS,
  ORCA_WEBHOOK_PROMPT_HARD_LIMIT,
  parseCanonicalEnvelope,
  parseRoutingTable,
  type BotDirectoryEntry,
  type CanonicalEnvelope,
  type RoutingAction,
  type RoutingRule,
  type RoutingTable,
  type RuleNode,
  type RuleTraceNode,
} from '@orca-social-bridge/domain';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Code2,
  Play,
  Plus,
  Save,
  Send,
  Shield,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api } from '@/api/client';
import type { DryRunResponse, MaskedWebhookItem } from '@/api/types';
import { RuleNodeEditor } from '@/components/routing/RuleNodeEditor';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useToast } from '@/components/ui/toast';
import { useIsMobile } from '@/lib/use-mobile';
import {
  cn,
  formatBotLabel,
  formatDateTimeLocal,
  formatShortBotId,
  mergeBotDirectories,
} from '@/lib/utils';

const DEFAULT_SAMPLE_ENVELOPE: CanonicalEnvelope = {
  source: 'gmail',
  itemKey: 'sample-msg-001',
  conversationKey: 'gmail:thread:sample-thread-001',
  scope: 'direct',
  containers: [{ kind: 'mailbox', id: 'INBOX', name: 'Inbox' }],
  sender: {
    id: 'alice@example.org',
    displayName: 'Alice',
    address: 'alice@example.org',
    domain: 'example.org',
    kind: 'human',
  },
  tags: ['Orca/Urgent'],
  signals: ['urgent', 'direct_message'],
  content: {
    rawText: 'Could you review the draft schedule for next week?',
    normalizedText: 'Could you review the draft schedule for next week?',
    attachments: [],
  },
  traits: {
    category: 'primary',
    isArchived: false,
  },
  timestamps: {
    occurredAt: '2026-12-09T09:00:00.000Z',
    capturedAt: '2026-12-09T09:00:02.000Z',
  },
};

function hasCommaSeparatedStringLeaf(node: RuleNode): boolean {
  if (node.op === 'all' || node.op === 'any') {
    return node.rules.some(hasCommaSeparatedStringLeaf);
  }
  if (node.op === 'not') {
    return hasCommaSeparatedStringLeaf(node.rule);
  }
  if (
    (node.op === 'eq' || node.op === 'neq' || node.op === 'in' || node.op === 'not_in') &&
    typeof node.value === 'string' &&
    node.value.includes(',')
  ) {
    return true;
  }
  return false;
}

function normalizeCommaSeparatedLeaves(node: RuleNode): RuleNode {
  if (node.op === 'all' || node.op === 'any') {
    return { op: node.op, rules: node.rules.map(normalizeCommaSeparatedLeaves) };
  }
  if (node.op === 'not') {
    return { op: 'not', rule: normalizeCommaSeparatedLeaves(node.rule) };
  }
  if (
    (node.op === 'eq' || node.op === 'neq' || node.op === 'in' || node.op === 'not_in') &&
    typeof node.value === 'string' &&
    node.value.includes(',')
  ) {
    const items = node.value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (items.length > 1) {
      const nextOp = node.op === 'neq' || node.op === 'not_in' ? 'not_in' : 'in';
      return { ...node, op: nextOp, value: items };
    }
  }
  return node;
}

function extractRuleSourceFilter(node: RuleNode): string | null {
  if (node.op === 'all') {
    for (const child of node.rules) {
      if (child.op === 'eq' && child.field === 'source' && typeof child.value === 'string') {
        return child.value;
      }
    }
  } else if (node.op === 'eq' && node.field === 'source' && typeof node.value === 'string') {
    return node.value;
  }
  return null;
}

function hasNarrowingPredicate(node: RuleNode): boolean {
  if (node.op === 'all' || node.op === 'any') {
    return node.rules.some(hasNarrowingPredicate);
  }
  if (node.op === 'not') {
    return hasNarrowingPredicate(node.rule);
  }
  return (
    node.field.startsWith('containers.') ||
    node.field.startsWith('sender.') ||
    node.field.startsWith('traits.') ||
    node.field === 'tags' ||
    node.field === 'scope'
  );
}

function TraceTree({ node, depth = 0 }: { node: RuleTraceNode; depth?: number }) {
  return (
    <div className={cn('text-xs space-y-1', depth > 0 && 'pl-3 border-l border-border')}>
      <div className="flex flex-wrap items-center gap-1.5">
        {node.matched ? (
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
        ) : (
          <XCircle className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        )}
        <Badge variant={node.matched ? 'ok' : 'default'}>{node.op}</Badge>
        {node.field && <code className="font-mono text-[11px] bg-muted px-1 rounded">{node.field}</code>}
        <span className="text-muted-foreground">{node.reason}</span>
      </div>
      {node.extractedValues && node.extractedValues.length > 0 && (
        <div className="pl-5 text-[11px] font-mono text-muted-foreground">
          extracted: {JSON.stringify(node.extractedValues)}
        </div>
      )}
      {node.children?.map((child, idx) => (
        <TraceTree key={idx} node={child} depth={depth + 1} />
      ))}
    </div>
  );
}

export function RoutingScreen() {
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();

  const manifestsQuery = useQuery({
    queryKey: ['manifests'],
    queryFn: () => api.getManifests(),
  });
  const rulesQuery = useQuery({
    queryKey: ['routing-rules'],
    queryFn: () => api.getRoutingRules(),
  });
  const webhooksQuery = useQuery({
    queryKey: ['webhooks'],
    queryFn: () => api.getWebhooks(),
  });
  const topologyQuery = useQuery({
    queryKey: ['topology'],
    queryFn: () => api.getTopology(false),
  });
  const recentQuery = useQuery({
    queryKey: ['recent-messages'],
    queryFn: () => api.getRecentMessages(undefined, 25),
  });

  const [draftTable, setDraftTable] = React.useState<RoutingTable>({
    version: 1,
    defaultAction: { type: 'store_only', reason: 'default' },
    rules: [],
  });
  const [rawJsonText, setRawJsonText] = React.useState('');
  const [rawJsonError, setRawJsonError] = React.useState<string | null>(null);
  const [dirty, setDirty] = React.useState(false);
  const [draftBaseRevision, setDraftBaseRevision] = React.useState<number | undefined>(undefined);

  React.useEffect(() => {
    if (rulesQuery.data?.routingTable && !dirty) {
      setDraftTable(structuredClone(rulesQuery.data.routingTable));
      setRawJsonText(JSON.stringify(rulesQuery.data.routingTable, null, 2));
      setRawJsonError(null);
      setDraftBaseRevision(rulesQuery.data.revisionId);
    }
  }, [rulesQuery.data, dirty]);

  const updateDraft = (updater: (prev: RoutingTable) => RoutingTable) => {
    setDraftTable((prev) => {
      const next = updater(prev);
      setRawJsonText(JSON.stringify(next, null, 2));
      setRawJsonError(null);
      return next;
    });
    setDirty(true);
  };

  const saveRulesMutation = useMutation({
    mutationFn: (table: RoutingTable) =>
      api.saveRoutingRules({
        routingTable: table,
        expectedRevision: draftBaseRevision ?? rulesQuery.data?.revisionId,
        summary: `Updated routing table (${table.rules.length} rules)`,
      }),
    onSuccess: (res, submittedTable) => {
      setDirty(false);
      if (typeof res?.revisionId === 'number') {
        setDraftBaseRevision(res.revisionId);
      }
      if (res?.routingTable) {
        queryClient.setQueryData(['routing-rules'], res);
      } else {
        queryClient.setQueryData(['routing-rules'], {
          ok: true,
          revisionId: res?.revisionId ?? draftBaseRevision ?? 0,
          routingTable: submittedTable,
        });
        void queryClient.invalidateQueries({ queryKey: ['routing-rules'] });
      }
      void queryClient.invalidateQueries({ queryKey: ['topology'] });
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
      void queryClient.invalidateQueries({ queryKey: ['config-revisions'] });
      pushToast({ title: `ルーティングルールを保存しました (rev #${res.revisionId})`, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'ルール保存エラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  // Dry-run state
  const [sampleJson, setSampleJson] = React.useState(() =>
    JSON.stringify(DEFAULT_SAMPLE_ENVELOPE, null, 2),
  );
  const [useDraftRules, setUseDraftRules] = React.useState(true);
  const [dryRunResult, setDryRunResult] = React.useState<DryRunResponse | null>(null);
  const [dryRunError, setDryRunError] = React.useState<string | null>(null);

  const dryRunMutation = useMutation({
    mutationFn: async () => {
      const parsedEnvelope = parseCanonicalEnvelope(JSON.parse(sampleJson));
      return api.dryRunRouting({
        envelope: parsedEnvelope,
        routingTable: useDraftRules ? draftTable : undefined,
      });
    },
    onSuccess: (res) => {
      setDryRunResult(res);
      setDryRunError(null);
    },
    onError: (err) => {
      setDryRunError(err instanceof Error ? err.message : 'Dry-run failed');
    },
  });

  // Webhook edit dialog state (Write-Only)
  const [editingTarget, setEditingTarget] = React.useState<{
    webhookRef: string;
    botId: string;
  } | null>(null);
  const [webhookUrlInput, setWebhookUrlInput] = React.useState('');
  const [webhookSecretInput, setWebhookSecretInput] = React.useState('');

  const updateWebhookMutation = useMutation({
    mutationFn: (params: {
      webhookRef: string;
      botId?: string;
      url?: string;
      signingSecret?: string;
    }) =>
      api.updateWebhook(params.webhookRef, {
        ...(params.botId ? { botId: params.botId } : {}),
        ...(params.url !== undefined ? { url: params.url } : {}),
        ...(params.signingSecret !== undefined ? { signingSecret: params.signingSecret } : {}),
      }),
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
      void queryClient.invalidateQueries({ queryKey: ['topology'] });
      setEditingTarget(null);
      setWebhookUrlInput('');
      setWebhookSecretInput('');
      pushToast({
        title: `${vars.webhookRef} Webhook を Vault (0600) に保存しました`,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Webhook 保存エラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const testWebhookMutation = useMutation({
    mutationFn: (webhookRef: string) => api.testWebhook(webhookRef),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
      const label = res.botDisplayName ?? res.botId;
      pushToast({
        title: `${label} 疎通テスト: ${res.ok ? 'OK' : 'NG'}`,
        description: `HTTP ${res.statusCode ?? '—'} · ${res.latencyMs ?? 0}ms${res.error ? ` (${res.error})` : ''}`,
        tone: res.ok ? 'success' : 'error',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Webhook テストエラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const optInBotMutation = useMutation({
    mutationFn: (params: { botId: string; optedIn: boolean }) =>
      api.setWebhookBotOptIn(params.botId, params.optedIn),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
      void queryClient.invalidateQueries({ queryKey: ['topology'] });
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
        title: 'オプトイン設定エラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const manifests = manifestsQuery.data?.manifests ?? [];
  const observed = manifestsQuery.data?.observedEntities;
  const webhooks = webhooksQuery.data?.webhooks ?? [];

  const botDirectory = React.useMemo(() => {
    const base = mergeBotDirectories(
      rulesQuery.data?.botDirectory,
      webhooksQuery.data?.botDirectory,
      topologyQuery.data?.botDirectory,
    );
    const out: Record<string, BotDirectoryEntry> = { ...base };
    for (const b of topologyQuery.data?.orca.bots ?? []) {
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
    rulesQuery.data?.botDirectory,
    webhooksQuery.data?.botDirectory,
    topologyQuery.data?.botDirectory,
    topologyQuery.data?.orca.bots,
    webhooks,
  ]);

  const configuredWebhookRefs = React.useMemo(
    () => new Set(webhooks.filter((w) => w.urlConfigured).map((w) => w.webhookRef)),
    [webhooks],
  );
  const webhookRefDatalistId = React.useId();

  const optInBotSet = React.useMemo(() => {
    const topoIds = topologyQuery.data?.webhookOptIn?.optInBotIds;
    if (topoIds) return new Set(topoIds);
    const whIds = webhooksQuery.data?.optIn?.optInBotIds;
    if (whIds) return new Set(whIds);
    const explicitFlags = webhooks.filter((w) => typeof w.optedIn === 'boolean');
    if (explicitFlags.length > 0) {
      return new Set(explicitFlags.filter((w) => w.optedIn).map((w) => w.botId));
    }
    return new Set(webhooks.filter((w) => w.urlConfigured).map((w) => w.botId));
  }, [topologyQuery.data?.webhookOptIn, webhooksQuery.data?.optIn, webhooks]);

  const ruleTargetBotSet = React.useMemo(() => {
    const set = new Set<string>();
    for (const r of draftTable.rules) {
      if (r.enabled && r.action.type === 'deliver') set.add(r.action.targetBotId);
    }
    if (draftTable.defaultAction.type === 'deliver') {
      set.add(draftTable.defaultAction.targetBotId);
    }
    return set;
  }, [draftTable]);

  const optedInBotsList = React.useMemo(
    () =>
      [...optInBotSet].sort((a, b) =>
        formatBotLabel(a, botDirectory).localeCompare(formatBotLabel(b, botDirectory)),
      ),
    [optInBotSet, botDirectory],
  );

  const otherAvailableBots = React.useMemo(() => {
    const set = new Set<string>();
    for (const w of webhooks) set.add(w.botId);
    for (const b of topologyQuery.data?.orca.bots ?? []) set.add(b.id ?? b.name);
    for (const r of draftTable.rules) {
      if (r.action.type === 'deliver') set.add(r.action.targetBotId);
    }
    if (draftTable.defaultAction.type === 'deliver') {
      set.add(draftTable.defaultAction.targetBotId);
    }
    if (optedInBotsList.length === 0 && set.size === 0) {
      set.add('inbox-router');
    }
    return [...set]
      .filter((id) => !optInBotSet.has(id))
      .sort((a, b) =>
        formatBotLabel(a, botDirectory).localeCompare(formatBotLabel(b, botDirectory)),
      );
  }, [webhooks, topologyQuery.data, draftTable, optedInBotsList.length, optInBotSet, botDirectory]);

  const availableBots = React.useMemo(
    () => [...optedInBotsList, ...otherAvailableBots],
    [optedInBotsList, otherAvailableBots],
  );

  const resolveNextWebhookRefForBot = React.useCallback(
    (nextBotId: string, currentRef?: string): string => {
      const botWebhooks = webhooks.filter((w) => w.botId === nextBotId);
      const orcaHooks = topologyQuery.data?.orca.webhooksByBot[nextBotId] ?? [];
      if (
        currentRef &&
        (botWebhooks.some((w) => w.webhookRef === currentRef) ||
          orcaHooks.some((h) => h.id === currentRef))
      ) {
        return currentRef;
      }
      const preferredVault =
        botWebhooks.find((w) => w.urlConfigured && w.secretConfigured) ??
        botWebhooks.find((w) => w.urlConfigured) ??
        botWebhooks[0];
      if (preferredVault) return preferredVault.webhookRef;
      const firstOrcaHook = orcaHooks.find((h) => Boolean(h.id));
      if (firstOrcaHook?.id) return firstOrcaHook.id;
      return nextBotId;
    },
    [webhooks, topologyQuery.data?.orca.webhooksByBot],
  );

  // Merge bots discovered from Orca Inspector + Vault webhooks + opt-in + rules (keyed by webhookRef so multi-ref bots don't collide)
  const mergedWebhooks = React.useMemo(() => {
    const map = new Map<string, MaskedWebhookItem>();
    const existingBots = new Set<string>();
    for (const w of webhooks) {
      map.set(w.webhookRef, w);
      existingBots.add(w.botId);
    }
    const ensureRuleRef = (targetBotId: string, rawRef: string) => {
      const ref = rawRef.trim();
      const botId = targetBotId.trim();
      if (!ref || !botId) return;
      const existing = map.get(ref);
      if (existing) {
        const refs = new Set(existing.referencedByBots ?? []);
        refs.add(botId);
        map.set(ref, { ...existing, referencedByBots: [...refs].sort() });
        existingBots.add(existing.botId);
        return;
      }
      existingBots.add(botId);
      map.set(ref, {
        botId,
        botDisplayName: formatBotLabel(botId, botDirectory),
        webhookRef: ref,
        optedIn: optInBotSet.has(botId),
        urlConfigured: false,
        maskedUrl: null,
        secretConfigured: false,
        maskedSecret: null,
        updatedAt: null,
        lastTestResult: null,
        referencedByBots: [botId],
      });
    };
    for (const r of draftTable.rules) {
      if (r.enabled && r.action.type === 'deliver') {
        ensureRuleRef(r.action.targetBotId, r.action.webhookRef);
      }
    }
    if (draftTable.defaultAction.type === 'deliver') {
      ensureRuleRef(draftTable.defaultAction.targetBotId, draftTable.defaultAction.webhookRef);
    }
    for (const [botId, hooks] of Object.entries(topologyQuery.data?.orca.webhooksByBot ?? {})) {
      for (const h of hooks) {
        const ref = h.id?.trim();
        if (!ref) continue;
        existingBots.add(botId);
        if (!map.has(ref)) {
          map.set(ref, {
            botId,
            botDisplayName: formatBotLabel(botId, botDirectory),
            webhookRef: ref,
            hookId: ref,
            ...(h.automationId ? { automationId: h.automationId } : {}),
            ...(h.name ? { label: h.name } : {}),
            optedIn: optInBotSet.has(botId),
            urlConfigured: false,
            maskedUrl: null,
            secretConfigured: false,
            maskedSecret: null,
            updatedAt: null,
            lastTestResult: null,
          });
        }
      }
    }
    const ensureBot = (botId: string) => {
      if (!existingBots.has(botId) && !map.has(botId)) {
        existingBots.add(botId);
        map.set(botId, {
          botId,
          botDisplayName: formatBotLabel(botId, botDirectory),
          webhookRef: botId,
          optedIn: optInBotSet.has(botId),
          urlConfigured: false,
          maskedUrl: null,
          secretConfigured: false,
          maskedSecret: null,
          updatedAt: null,
          lastTestResult: null,
        });
      }
    };
    for (const b of topologyQuery.data?.orca.bots ?? []) ensureBot(b.id ?? b.name);
    for (const id of optInBotSet) ensureBot(id);
    for (const id of ruleTargetBotSet) ensureBot(id);

    const sorted = [...map.values()].sort(
      (a, b) =>
        formatBotLabel(a.botId, botDirectory, a.botDisplayName).localeCompare(
          formatBotLabel(b.botId, botDirectory, b.botDisplayName),
        ) ||
        a.botId.localeCompare(b.botId) ||
        a.webhookRef.localeCompare(b.webhookRef),
    );
    const primaryRefByBot = new Map<string, string>();
    for (const w of sorted) {
      if (!primaryRefByBot.has(w.botId) || w.webhookRef === w.botId) {
        primaryRefByBot.set(w.botId, w.webhookRef);
      }
    }

    return sorted.map((w) => {
      const optedIn = optInBotSet.has(w.botId);
      const displayName = formatBotLabel(w.botId, botDirectory, w.botDisplayName);
      const orcaBot = topologyQuery.data?.orca.bots.find(
        (b) => (b.id ?? b.name) === w.botId || b.name === w.botId,
      );
      const orcaHooks = topologyQuery.data?.orca.webhooksByBot[w.botId] ?? [];
      const matchedOrcaHook = orcaHooks.find((h) => h.id === w.webhookRef);
      const orcaWebhookDetected =
        orcaHooks.length > 0 ||
        (topologyQuery.data?.orca.automations ?? []).some(
          (a) => (a.botId ?? a.bot) === w.botId && a.triggerType === 'webhook',
        );
      const ruleReferenced = ruleTargetBotSet.has(w.botId);
      const vaultConfigured = w.urlConfigured || w.secretConfigured;
      const excluded = !optedIn && !orcaWebhookDetected && !vaultConfigured && !ruleReferenced;
      return {
        ...w,
        botDisplayName: displayName,
        label: w.label ?? matchedOrcaHook?.name,
        orcaBot,
        optedIn,
        orcaWebhookDetected,
        ruleReferenced,
        vaultConfigured,
        excluded,
        isPrimaryForBot: primaryRefByBot.get(w.botId) === w.webhookRef,
      };
    });
  }, [webhooks, topologyQuery.data, optInBotSet, ruleTargetBotSet, draftTable, botDirectory]);

  const primaryBotWebhooks = React.useMemo(
    () => mergedWebhooks.filter((w) => !w.excluded),
    [mergedWebhooks],
  );
  const excludedBotWebhooks = React.useMemo(
    () => mergedWebhooks.filter((w) => w.excluded),
    [mergedWebhooks],
  );

  const addRule = () => {
    const firstSource = manifests[0]?.source ?? 'discord';
    const nextPriority =
      draftTable.rules.length > 0
        ? Math.max(...draftTable.rules.map((r) => r.priority)) + 10
        : 100;
    const newRule: RoutingRule = {
      id: `rule-${Date.now().toString(36)}`,
      name: `Route ${firstSource} rule`,
      priority: nextPriority,
      enabled: true,
      when: {
        op: 'all',
        rules: [{ op: 'eq', field: 'source', value: firstSource }],
      },
      action: {
        type: 'deliver',
        targetBotId: availableBots[0] ?? 'inbox-router',
        webhookRef: availableBots[0] ?? 'inbox-router',
        debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
        deliverHandled: true,
      },
    };
    updateDraft((prev) => ({ ...prev, rules: [newRule, ...prev.rules] }));
  };

  const moveRule = (index: number, delta: -1 | 1) => {
    updateDraft((prev) => {
      const targetIdx = index + delta;
      if (targetIdx < 0 || targetIdx >= prev.rules.length) return prev;
      const nextRules = [...prev.rules];
      const [moved] = nextRules.splice(index, 1);
      nextRules.splice(targetIdx, 0, moved!);
      // Re-assign descending priorities cleanly while preserving order
      const basePriority = nextRules.length * 10;
      const normalized = nextRules.map((r, i) => ({ ...r, priority: basePriority - i * 10 }));
      return { ...prev, rules: normalized };
    });
  };

  const digestChars = dryRunResult?.previewPayload?.digest.length ?? 0;
  const budgetPct = Math.min(100, Math.round((digestChars / ORCA_WEBHOOK_PROMPT_HARD_LIMIT) * 100));
  const safeTargetPct = Math.round((DEFAULT_MAX_DIGEST_CHARS / ORCA_WEBHOOK_PROMPT_HARD_LIMIT) * 100);

  return (
    <div className="space-y-4">
      {/* Smart Routing Rules */}
      <Card>
        <CardHeader className="flex flex-wrap flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>Smart Routing Rules (SourceManifest 動的 AST ビルダー)</CardTitle>
            <CardDescription className="mt-1">
              各ソースの <code className="font-mono">SourceManifest</code>（fields / traits / observedEntities）から条件を動的に構築します。
              {rulesQuery.data && (
                <span className="ml-2 font-mono">Revision #{rulesQuery.data.revisionId}</span>
              )}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={addRule}>
              <Plus className="h-3.5 w-3.5" />
              ルール追加
            </Button>
            <Button
              size="sm"
              onClick={() => saveRulesMutation.mutate(draftTable)}
              disabled={saveRulesMutation.isPending || Boolean(rawJsonError)}
            >
              <Save className="h-3.5 w-3.5" />
              {dirty ? '変更を保存 *' : '保存済み'}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="visual">
            <TabsList>
              <TabsTrigger value="visual">Visual Rule Builder</TabsTrigger>
              <TabsTrigger value="json">
                <Code2 className="h-3.5 w-3.5" />
                Raw AST JSON
              </TabsTrigger>
            </TabsList>

            <TabsContent value="visual" className="space-y-3">
              {draftTable.rules.length === 0 ? (
                <div className="rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                  ルールがまだありません。「ルール追加」からスマートルーティング規則を作成してください。
                </div>
              ) : (
                (() => {
                  const orderedEnabledRules = [...draftTable.rules]
                    .filter((r) => r.enabled)
                    .sort((a, b) => b.priority - a.priority);
                  return draftTable.rules.map((rule, idx) => {
                    const ruleSource = extractRuleSourceFilter(rule.when);
                    const ruleHasNarrowing = hasNarrowingPredicate(rule.when);
                    const shadowedBy =
                      rule.enabled && ruleSource && ruleHasNarrowing
                        ? orderedEnabledRules.find(
                            (other) =>
                              other.id !== rule.id &&
                              other.priority >= rule.priority &&
                              extractRuleSourceFilter(other.when) === ruleSource &&
                              !hasNarrowingPredicate(other.when),
                          )
                        : undefined;
                    const hasCommaBug = hasCommaSeparatedStringLeaf(rule.when);
                    const missingWebhookRef =
                      rule.enabled &&
                      rule.action.type === 'deliver' &&
                      !configuredWebhookRefs.has(rule.action.webhookRef);

                    return (
                  <div key={rule.id} className="rounded-lg border border-border bg-background/60 p-3 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
                        <Badge variant="info" className="font-mono shrink-0">
                          P{rule.priority}
                        </Badge>
                        <Input
                          aria-label={`Rule name ${rule.id}`}
                          className="w-full sm:max-w-xs h-10 md:h-7 text-base md:text-xs font-semibold"
                          value={rule.name}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateDraft((prev) => ({
                              ...prev,
                              rules: prev.rules.map((r, i) => (i === idx ? { ...r, name: val } : r)),
                            }));
                          }}
                        />
                        <span className="font-mono text-[11px] text-muted-foreground break-all">{rule.id}</span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <div className="flex items-center gap-1.5 mr-2">
                          <span className="text-[11px] text-muted-foreground">Enabled</span>
                          <Switch
                            aria-label={`Toggle rule ${rule.name}`}
                            checked={rule.enabled}
                            onCheckedChange={(checked) => {
                              updateDraft((prev) => ({
                                ...prev,
                                rules: prev.rules.map((r, i) =>
                                  i === idx ? { ...r, enabled: checked } : r,
                                ),
                              }));
                            }}
                          />
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={idx === 0}
                          onClick={() => moveRule(idx, -1)}
                          aria-label="Move rule up"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={idx === draftTable.rules.length - 1}
                          onClick={() => moveRule(idx, 1)}
                          aria-label="Move rule down"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            updateDraft((prev) => ({
                              ...prev,
                              rules: prev.rules.filter((_, i) => i !== idx),
                            }))
                          }
                          aria-label="Delete rule"
                        >
                          <Trash2 className="h-3.5 w-3.5 text-destructive" />
                        </Button>
                      </div>
                    </div>

                    {/* AST Conditions */}
                    <RuleNodeEditor
                      node={rule.when}
                      manifests={manifests}
                      observed={observed}
                      onChange={(nextWhen) => {
                        updateDraft((prev) => ({
                          ...prev,
                          rules: prev.rules.map((r, i) => (i === idx ? { ...r, when: nextWhen } : r)),
                        }));
                      }}
                    />

                    {/* Action configuration */}
                    <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-stretch sm:items-center gap-2 pt-1 text-xs">
                      <span className="font-semibold text-muted-foreground">Action:</span>
                      <NativeSelect
                        aria-label="Rule action type"
                        className="w-full sm:w-36 h-10 md:h-7 text-base md:text-[11px]"
                        value={rule.action.type}
                        onChange={(e) => {
                          const t = e.target.value as RoutingAction['type'];
                          let nextAction: RoutingAction;
                          if (t === 'deliver') {
                            const bot = availableBots[0] ?? 'inbox-router';
                            nextAction = {
                              type: 'deliver',
                              targetBotId: bot,
                              webhookRef: resolveNextWebhookRefForBot(bot),
                              debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
                              deliverHandled: true,
                            };
                          } else if (t === 'drop') {
                            nextAction = { type: 'drop', reason: 'filtered' };
                          } else {
                            nextAction = { type: 'store_only', reason: 'archive_only' };
                          }
                          updateDraft((prev) => ({
                            ...prev,
                            rules: prev.rules.map((r, i) =>
                              i === idx ? { ...r, action: nextAction } : r,
                            ),
                          }));
                        }}
                      >
                        <option value="deliver">deliver (Webhook)</option>
                        <option value="store_only">store_only (SQLite)</option>
                        <option value="drop">drop (廃棄)</option>
                      </NativeSelect>

                      {rule.action.type === 'deliver' && (
                        <>
                          <NativeSelect
                            aria-label="Target Bot"
                            className="w-full sm:w-48 h-10 md:h-7 text-base md:text-[11px]"
                            value={rule.action.targetBotId}
                            onChange={(e) => {
                              const botId = e.target.value;
                              updateDraft((prev) => ({
                                ...prev,
                                rules: prev.rules.map((r, i) =>
                                  i === idx && r.action.type === 'deliver'
                                    ? {
                                        ...r,
                                        action: {
                                          ...r.action,
                                          targetBotId: botId,
                                          webhookRef: resolveNextWebhookRefForBot(
                                            botId,
                                            r.action.webhookRef,
                                          ),
                                        },
                                      }
                                    : r,
                                ),
                              }));
                            }}
                          >
                            {!availableBots.includes(rule.action.targetBotId) && (
                              <option value={rule.action.targetBotId}>
                                {formatBotLabel(rule.action.targetBotId, botDirectory)} (未オプトイン)
                              </option>
                            )}
                            {optedInBotsList.length > 0 && (
                              <optgroup label="オプトイン済み Bot">
                                {optedInBotsList.map((b) => (
                                  <option key={b} value={b}>
                                    {formatBotLabel(b, botDirectory)}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {otherAvailableBots.length > 0 && (
                              <optgroup label="未オプトイン (対象外) Bot">
                                {otherAvailableBots.map((b) => (
                                  <option key={b} value={b}>
                                    {formatBotLabel(b, botDirectory)} (未オプトイン)
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </NativeSelect>

                          <label className="inline-flex items-center gap-1.5 text-xs sm:text-[11px] text-muted-foreground">
                            <span>Webhook Ref:</span>
                            <Input
                              aria-label="Webhook Ref"
                              list={webhookRefDatalistId}
                              className="w-full sm:w-36 h-10 md:h-7 text-base md:text-[11px] font-mono"
                              value={rule.action.webhookRef}
                              onChange={(e) => {
                                const ref = e.target.value;
                                updateDraft((prev) => ({
                                  ...prev,
                                  rules: prev.rules.map((r, i) =>
                                    i === idx && r.action.type === 'deliver'
                                      ? {
                                          ...r,
                                          action: {
                                            ...r.action,
                                            webhookRef: ref,
                                          },
                                        }
                                      : r,
                                  ),
                                }));
                              }}
                            />
                          </label>

                          {rule.action.webhookRef !== rule.action.targetBotId &&
                            configuredWebhookRefs.has(rule.action.targetBotId) && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  const botId =
                                    rule.action.type === 'deliver' ? rule.action.targetBotId : '';
                                  if (!botId) return;
                                  updateDraft((prev) => ({
                                    ...prev,
                                    rules: prev.rules.map((r, i) =>
                                      i === idx && r.action.type === 'deliver'
                                        ? {
                                            ...r,
                                            action: { ...r.action, webhookRef: botId },
                                          }
                                        : r,
                                    ),
                                  }));
                                }}
                              >
                                Target Bot に合わせる
                              </Button>
                            )}

                          <label className="inline-flex items-center gap-1.5 text-xs sm:text-[11px] text-muted-foreground">
                            <span>Debounce(m):</span>
                            <Input
                              type="number"
                              min={0}
                              className="w-20 sm:w-16 h-10 md:h-7 text-base md:text-[11px] font-mono tabular-nums"
                              value={Math.round(
                                (rule.action.debouncePolicy?.slidingWindowMs ?? 1_800_000) / 60_000,
                              )}
                              onChange={(e) => {
                                const mins = Math.max(0, Number(e.target.value) || 0);
                                updateDraft((prev) => ({
                                  ...prev,
                                  rules: prev.rules.map((r, i) =>
                                    i === idx && r.action.type === 'deliver'
                                      ? {
                                          ...r,
                                          action: {
                                            ...r.action,
                                            debouncePolicy: {
                                              slidingWindowMs: mins * 60_000,
                                              maxWaitMs:
                                                r.action.debouncePolicy?.maxWaitMs ?? 5_400_000,
                                              immediate: mins === 0,
                                            },
                                          },
                                        }
                                      : r,
                                  ),
                                }));
                              }}
                            />
                          </label>

                          <label className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                            <input
                              type="checkbox"
                              checked={rule.action.deliverHandled !== false}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                updateDraft((prev) => ({
                                  ...prev,
                                  rules: prev.rules.map((r, i) =>
                                    i === idx && r.action.type === 'deliver'
                                      ? {
                                          ...r,
                                          action: { ...r.action, deliverHandled: checked },
                                        }
                                      : r,
                                  ),
                                }));
                              }}
                            />
                            <span>2-Mode (deliverHandled)</span>
                          </label>
                        </>
                      )}
                    </div>
                    {((rule.enabled && rule.action.type === 'deliver' && !optInBotSet.has(rule.action.targetBotId)) ||
                      missingWebhookRef ||
                      hasCommaBug ||
                      shadowedBy) && (
                      <div className="space-y-1.5 text-[11px]">
                        {rule.enabled && rule.action.type === 'deliver' && !optInBotSet.has(rule.action.targetBotId) && (
                          <div
                            data-testid={`rule-unopted-warning-${rule.id}`}
                            className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2"
                          >
                              <span className="flex items-center gap-1.5">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                              宛先 Bot「{formatBotLabel(rule.action.targetBotId, botDirectory)}」は Webhook 未オプトイン（対象外）のため、このままでは配送されません。
                            </span>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                optInBotMutation.mutate({
                                  botId: rule.action.type === 'deliver' ? rule.action.targetBotId : '',
                                  optedIn: true,
                                })
                              }
                              disabled={optInBotMutation.isPending}
                            >
                              オプトイン ON にする
                            </Button>
                          </div>
                        )}
                        {missingWebhookRef && rule.action.type === 'deliver' && (
                          <div className="rounded border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-red-700 dark:text-red-300 flex flex-wrap items-center justify-between gap-2">
                            <span>
                              Webhook Ref <code className="font-mono">{rule.action.webhookRef}</code> が Vault に未設定のため配信に失敗します。下の Webhook Manager で設定するか Webhook Ref を変更してください。
                            </span>
                          </div>
                        )}
                        {hasCommaBug && (
                          <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-800 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2">
                            <span>
                              条件値にカンマ区切り文字列が含まれています（単一文字列扱いとなり一致しない可能性があります）。
                            </span>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                updateDraft((prev) => ({
                                  ...prev,
                                  rules: prev.rules.map((r, i) =>
                                    i === idx ? { ...r, when: normalizeCommaSeparatedLeaves(r.when) } : r,
                                  ),
                                }));
                              }}
                            >
                              配列 (in) に変換
                            </Button>
                          </div>
                        )}
                        {shadowedBy && (
                          <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-800 dark:text-amber-300">
                            優先度の高いルール「{shadowedBy.name} (P{shadowedBy.priority})」が先に一致するため、このルールに到達しない可能性があります。上へ移動してください。
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                    );
                  });
                })()
              )}

              <datalist id={webhookRefDatalistId}>
                {mergedWebhooks.map((w) => (
                  <option
                    key={w.webhookRef}
                    value={w.webhookRef}
                    label={`${w.botDisplayName ?? w.botId}${w.label ? ` · ${w.label}` : ''}`}
                  />
                ))}
                {Object.entries(topologyQuery.data?.orca.webhooksByBot ?? {}).flatMap(([bId, hooks]) =>
                  hooks
                    .filter((h) => Boolean(h.id) && !mergedWebhooks.some((w) => w.webhookRef === h.id))
                    .map((h) => (
                      <option
                        key={`${bId}:${h.id}`}
                        value={h.id!}
                        label={`${formatBotLabel(bId, botDirectory)}${h.name ? ` · ${h.name}` : ''}`}
                      />
                    )),
                )}
              </datalist>

              {/* Default Fallback Action */}
              <div className="rounded-md border border-border bg-muted/30 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <span className="font-semibold">Default Fallback Action:</span>
                  <NativeSelect
                    aria-label="Default fallback action"
                    className="w-full sm:w-40 h-10 md:h-7 text-base md:text-[11px]"
                    value={draftTable.defaultAction.type}
                    onChange={(e) => {
                      const t = e.target.value as RoutingAction['type'];
                      if (t === 'deliver') {
                        const bot = availableBots[0] ?? 'inbox-router';
                        updateDraft((prev) => ({
                          ...prev,
                          defaultAction: {
                            type: 'deliver',
                            targetBotId: bot,
                            webhookRef: resolveNextWebhookRefForBot(bot),
                            deliverHandled: true,
                          },
                        }));
                      } else if (t === 'drop') {
                        updateDraft((prev) => ({
                          ...prev,
                          defaultAction: { type: 'drop', reason: 'default_drop' },
                        }));
                      } else {
                        updateDraft((prev) => ({
                          ...prev,
                          defaultAction: { type: 'store_only', reason: 'default' },
                        }));
                      }
                    }}
                  >
                    <option value="store_only">store_only</option>
                    <option value="deliver">deliver</option>
                    <option value="drop">drop</option>
                  </NativeSelect>
                  {draftTable.defaultAction.type === 'deliver' && (
                    <NativeSelect
                      aria-label="Default fallback target bot"
                      className="w-full sm:w-48 h-10 md:h-7 text-base md:text-[11px]"
                      value={draftTable.defaultAction.targetBotId}
                      onChange={(e) => {
                        const bot = e.target.value;
                        updateDraft((prev) => ({
                          ...prev,
                          defaultAction:
                            prev.defaultAction.type === 'deliver'
                              ? {
                                  ...prev.defaultAction,
                                  targetBotId: bot,
                                  webhookRef: resolveNextWebhookRefForBot(
                                    bot,
                                    prev.defaultAction.webhookRef,
                                  ),
                                }
                              : prev.defaultAction,
                        }));
                      }}
                    >
                      {!availableBots.includes(draftTable.defaultAction.targetBotId) && (
                        <option value={draftTable.defaultAction.targetBotId}>
                          {formatBotLabel(draftTable.defaultAction.targetBotId, botDirectory)} (未オプトイン)
                        </option>
                      )}
                      {optedInBotsList.length > 0 && (
                        <optgroup label="オプトイン済み Bot">
                          {optedInBotsList.map((b) => (
                            <option key={b} value={b}>
                              {formatBotLabel(b, botDirectory)}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {otherAvailableBots.length > 0 && (
                        <optgroup label="未オプトイン (対象外) Bot">
                          {otherAvailableBots.map((b) => (
                            <option key={b} value={b}>
                              {formatBotLabel(b, botDirectory)} (未オプトイン)
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </NativeSelect>
                  )}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  一致するルールがない場合に適用されます
                </span>
              </div>
              {draftTable.defaultAction.type === 'deliver' &&
                !optInBotSet.has(draftTable.defaultAction.targetBotId) && (
                  <div
                    data-testid="default-action-unopted-warning"
                    className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      デフォルト宛先 Bot「{formatBotLabel(draftTable.defaultAction.targetBotId, botDirectory)}」は Webhook 未オプトイン（対象外）です。
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        optInBotMutation.mutate({
                          botId:
                            draftTable.defaultAction.type === 'deliver'
                              ? draftTable.defaultAction.targetBotId
                              : '',
                          optedIn: true,
                        })
                      }
                      disabled={optInBotMutation.isPending}
                    >
                      オプトイン ON にする
                    </Button>
                  </div>
                )}
            </TabsContent>

            <TabsContent value="json" className="space-y-2">
              <Textarea
                aria-label="Routing table AST JSON"
                className="min-h-[260px] font-mono text-base md:text-[11px]"
                value={rawJsonText}
                onChange={(e) => {
                  const text = e.target.value;
                  setRawJsonText(text);
                  try {
                    const parsed = parseRoutingTable(JSON.parse(text));
                    setDraftTable(parsed);
                    setRawJsonError(null);
                    setDirty(true);
                  } catch (err) {
                    setRawJsonError(err instanceof Error ? err.message : 'Invalid routing table JSON');
                  }
                }}
              />
              {rawJsonError && (
                <div className="text-xs text-red-600 dark:text-red-300">{rawJsonError}</div>
              )}
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {/* Dry-Run Routing Simulator */}
      <Card>
        <CardHeader>
          <CardTitle>Dry-Run Routing Simulator & Thin Trigger Payload Preview</CardTitle>
          <CardDescription>
            直近の保存済みメッセージまたは任意の CanonicalEnvelope JSON を用いて、ルール評価トレースと 4,096 文字予算内の Thin Trigger YAML ダイジェストを事前確認します。
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
          <div className="space-y-2.5 min-w-0">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <NativeSelect
                aria-label="Sample message picker"
                className="w-full sm:flex-1 sm:min-w-[200px]"
                defaultValue=""
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  const env = recentQuery.data?.envelopes[idx];
                  if (env) {
                    setSampleJson(JSON.stringify(env, null, 2));
                  }
                }}
              >
                <option value="">サンプル選択 (直近 {recentQuery.data?.envelopes.length ?? 0} 件)</option>
                {(recentQuery.data?.envelopes ?? []).map((env, i) => (
                  <option key={`${env.source}:${env.itemKey}`} value={i}>
                    [{env.source}] {env.sender.displayName}: {env.content.normalizedText.slice(0, 40)}
                  </option>
                ))}
              </NativeSelect>

              <label className="inline-flex items-center gap-1.5 text-xs">
                <input
                  type="checkbox"
                  checked={useDraftRules}
                  onChange={(e) => setUseDraftRules(e.target.checked)}
                />
                <span>編集中ドラフトルールで評価</span>
              </label>
            </div>

            <Textarea
              aria-label="Dry-run envelope JSON"
              className="min-h-[220px] font-mono text-base md:text-[11px]"
              value={sampleJson}
              onChange={(e) => setSampleJson(e.target.value)}
            />

            {dryRunError && (
              <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-600 dark:text-red-300 break-words">
                {dryRunError}
              </div>
            )}

            <Button className="w-full sm:w-auto" onClick={() => dryRunMutation.mutate()} disabled={dryRunMutation.isPending}>
              <Play className="h-3.5 w-3.5" />
              Dry-Run を実行
            </Button>
          </div>

          <div className="space-y-3 min-w-0">
            {!dryRunResult ? (
              <div className="rounded-md border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
                「Dry-Run を実行」を押すと、マッチ結果・Predicate AST トレース・Thin Trigger ペイロードプレビューが表示されます。
              </div>
            ) : (
              <>
                <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">Decision Result</span>
                    <Badge
                      variant={
                        dryRunResult.decision.action.type === 'deliver'
                          ? 'ok'
                          : dryRunResult.decision.action.type === 'drop'
                            ? 'err'
                            : 'default'
                      }
                    >
                      {dryRunResult.decision.action.type}
                      {dryRunResult.targetBotId
                        ? ` → ${formatBotLabel(dryRunResult.targetBotId, botDirectory)}`
                        : ''}
                    </Badge>
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    Matched Rule:{' '}
                    {dryRunResult.matchedRule
                      ? `${dryRunResult.matchedRule.name} (${dryRunResult.matchedRule.id})`
                      : 'Default Fallback Action'}
                  </div>
                </div>

                {/* Step-by-step Predicate AST trace */}
                <div className="rounded-md border border-border p-3 space-y-2 max-h-48 overflow-y-auto">
                  <div className="text-xs font-semibold">Predicate AST Evaluation Trace</div>
                  {dryRunResult.evaluationTrace.length === 0 ? (
                    <div className="text-[11px] text-muted-foreground">評価対象ルールがありません。</div>
                  ) : (
                    dryRunResult.evaluationTrace.map((ev) => (
                      <div key={ev.ruleId} className="space-y-1 border-b border-border/60 pb-2 last:border-b-0">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium">
                            {ev.ruleName} <span className="font-mono text-[11px] text-muted-foreground">({ev.ruleId})</span>
                          </span>
                          <Badge variant={ev.matched ? 'ok' : 'default'}>
                            {ev.enabled ? (ev.matched ? 'MATCH' : 'MISS') : 'DISABLED'}
                          </Badge>
                        </div>
                        {ev.trace && <TraceTree node={ev.trace} />}
                      </div>
                    ))
                  )}
                </div>

                {/* Thin Trigger Preview + Character Budget Meter */}
                {dryRunResult.previewPayload && (
                  <div className="rounded-md border border-border p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold">Thin Trigger Payload & Budget Meter</span>
                      <span
                        data-testid="digest-char-meter"
                        className={cn(
                          'font-mono text-[11px] tabular-nums font-semibold',
                          digestChars > ORCA_WEBHOOK_PROMPT_HARD_LIMIT
                            ? 'text-red-500'
                            : digestChars > DEFAULT_MAX_DIGEST_CHARS
                              ? 'text-amber-500'
                              : 'text-emerald-600 dark:text-emerald-400',
                        )}
                      >
                        {digestChars.toLocaleString()} / {DEFAULT_MAX_DIGEST_CHARS.toLocaleString()} target (hard{' '}
                        {ORCA_WEBHOOK_PROMPT_HARD_LIMIT.toLocaleString()})
                      </span>
                    </div>
                    <div className="relative h-2 w-full rounded-full bg-muted overflow-hidden">
                      <div
                        className={cn(
                          'h-full transition-all',
                          digestChars > ORCA_WEBHOOK_PROMPT_HARD_LIMIT
                            ? 'bg-red-500'
                            : digestChars > DEFAULT_MAX_DIGEST_CHARS
                              ? 'bg-amber-500'
                              : 'bg-emerald-500',
                        )}
                        style={{ width: `${budgetPct}%` }}
                      />
                      <div
                        className="absolute top-0 bottom-0 w-0.5 bg-foreground/40"
                        style={{ left: `${safeTargetPct}%` }}
                        title={`Safe target: ${DEFAULT_MAX_DIGEST_CHARS} chars`}
                      />
                    </div>
                    <pre className="max-h-56 max-w-full overflow-auto rounded bg-muted/60 p-2 text-[11px] font-mono whitespace-pre-wrap break-words">
                      {JSON.stringify(
                        {
                          schemaVersion: dryRunResult.previewPayload.schemaVersion,
                          source: dryRunResult.previewPayload.source,
                          conversationKey: dryRunResult.previewPayload.conversationKey,
                          targetBotId: dryRunResult.previewPayload.targetBotId,
                          handlingStatus: dryRunResult.previewPayload.handlingStatus,
                          requiresReplyDraft: dryRunResult.previewPayload.requiresReplyDraft,
                          triggerCount: dryRunResult.previewPayload.triggerCount,
                        },
                        null,
                        2,
                      )}
                      {'\n\n--- body.digest (YAML) ---\n'}
                      {dryRunResult.previewPayload.digest}
                    </pre>
                  </div>
                )}
              </>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Per-Bot Webhook Manager & Opt-In */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-primary" />
            Per-Bot Webhook Manager & Standard Webhooks (Write-Only Vault)
          </CardTitle>
          <CardDescription>
            Webhook 連携対象にする Orca Bot をオプトインで選択します。オプトイン済み Bot の Webhook URL と <code className="font-mono">whsec_...</code> 署名シークレットは <code className="font-mono">0600</code> Vault に保存され、サーバからはマスク値のみ返却されます。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {primaryBotWebhooks.length === 0 ? (
            <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              オプトイン済みの Bot がありません。下の「Webhook 対象外の Orca Bot」から対象にする Bot を ON にしてください。
            </div>
          ) : isMobile ? (
            <div className="space-y-2.5">
              {primaryBotWebhooks.map((w) => {
                const driftWarnings = (topologyQuery.data?.warnings ?? []).filter(
                  (warn) => warn.entityId === w.botId,
                );
                return (
                  <div
                    key={`${w.botId}:${w.webhookRef}`}
                    data-testid={
                      w.isPrimaryForBot
                        ? `webhook-bot-card-${w.botId}`
                        : `webhook-bot-card-${w.botId}-${w.webhookRef}`
                    }
                    className="rounded-lg border border-border bg-background/60 p-3 space-y-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold truncate" title={w.botId}>
                          {w.botDisplayName ?? formatBotLabel(w.botId, botDirectory)}
                        </span>
                        {w.label && (
                          <Badge variant="default" className="font-normal">
                            {w.label}
                          </Badge>
                        )}
                        {w.webhookRef !== w.botId && (
                          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                            ref: {w.webhookRef}
                          </span>
                        )}
                        {w.referencedByBots && w.referencedByBots.some((b) => b !== w.botId) && (
                          <span className="text-[10px] text-muted-foreground">
                            参照元: {w.referencedByBots.map((b) => formatBotLabel(b, botDirectory)).join(', ')}
                          </span>
                        )}
                        {!w.optedIn && w.orcaWebhookDetected && (
                          <Badge variant="info">Orca で Webhook 検出（オプトイン候補）</Badge>
                        )}
                        {!w.optedIn && w.urlConfigured && (
                          <Badge variant="warn">Vault 残存（オプトイン OFF）</Badge>
                        )}
                        {!w.optedIn && w.ruleReferenced && (
                          <Badge variant="err">ルール参照中（未オプトイン）</Badge>
                        )}
                      </div>
                      <label className="inline-flex items-center gap-1.5 shrink-0 cursor-pointer">
                        <span className="text-[11px] text-muted-foreground">対象</span>
                        <Switch
                          data-testid={
                            w.isPrimaryForBot
                              ? `webhook-optin-switch-${w.botId}`
                              : `webhook-optin-switch-${w.botId}-${w.webhookRef}`
                          }
                          aria-label={`Webhook 対象オプトイン: ${w.botId}`}
                          checked={w.optedIn}
                          disabled={optInBotMutation.isPending}
                          onCheckedChange={(checked) =>
                            optInBotMutation.mutate({ botId: w.botId, optedIn: checked })
                          }
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {!w.optedIn ? (
                        <Badge variant="default">オプトイン OFF</Badge>
                      ) : driftWarnings.length > 0 ? (
                        <Badge variant="warn">
                          <AlertTriangle className="h-3 w-3" />
                          {driftWarnings.length} drift
                        </Badge>
                      ) : w.urlConfigured && w.secretConfigured ? (
                        <Badge variant="ok">Synced</Badge>
                      ) : (
                        <Badge variant="default">Incomplete</Badge>
                      )}
                    </div>
                    {(w.optedIn || w.vaultConfigured) && (
                      <div className="space-y-1 text-[11px] font-mono">
                        <div className="break-all">
                          <span className="text-muted-foreground font-sans">URL: </span>
                          {w.urlConfigured ? (w.maskedUrl ?? 'Configured') : 'Not set'}
                        </div>
                        <div className="break-all">
                          <span className="text-muted-foreground font-sans">Secret: </span>
                          {w.secretConfigured ? (w.maskedSecret ?? 'whsec_****') : 'Not set'}
                        </div>
                      </div>
                    )}
                    {w.optedIn && w.lastTestResult && (
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <Badge variant={w.lastTestResult.ok ? 'ok' : 'err'}>
                          {w.lastTestResult.ok ? 'OK' : 'FAIL'} · HTTP {w.lastTestResult.statusCode ?? '—'} (
                          {w.lastTestResult.latencyMs ?? 0}ms)
                        </Badge>
                        <span className="text-muted-foreground tabular-nums">
                          {formatDateTimeLocal(w.lastTestResult.testedAt)}
                        </span>
                      </div>
                    )}
                    {w.optedIn ? (
                      <div className="flex flex-col sm:flex-row gap-2 pt-1">
                        <Button
                          size="default"
                          variant="outline"
                          className="flex-1"
                          onClick={() => {
                            setEditingTarget({ webhookRef: w.webhookRef, botId: w.botId });
                            setWebhookUrlInput('');
                            setWebhookSecretInput('');
                          }}
                        >
                          URL / Secret 設定
                        </Button>
                        <Button
                          size="default"
                          className="flex-1"
                          disabled={!w.urlConfigured || testWebhookMutation.isPending}
                          onClick={() => testWebhookMutation.mutate(w.webhookRef)}
                        >
                          <Send className="h-3.5 w-3.5" />
                          署名付き疎通テスト
                        </Button>
                      </div>
                    ) : (
                      <div className="pt-1">
                        <Button
                          size="default"
                          variant="outline"
                          className="w-full"
                          disabled={optInBotMutation.isPending}
                          onClick={() => optInBotMutation.mutate({ botId: w.botId, optedIn: true })}
                        >
                          1クリックでオプトイン ON にする
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] text-muted-foreground bg-muted/40">
                    <th className="px-3 py-2 font-semibold">Webhook 対象</th>
                    <th className="px-3 py-2 font-semibold">Bot ID / Ref</th>
                    <th className="px-3 py-2 font-semibold">状態 / Orca Drift</th>
                    <th className="px-3 py-2 font-semibold">Webhook URL (Masked)</th>
                    <th className="px-3 py-2 font-semibold">Signing Secret</th>
                    <th className="px-3 py-2 font-semibold">Last Test</th>
                    <th className="px-3 py-2 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {primaryBotWebhooks.map((w) => {
                    const driftWarnings = (topologyQuery.data?.warnings ?? []).filter(
                      (warn) => warn.entityId === w.botId,
                    );
                    return (
                      <tr
                        key={`${w.botId}:${w.webhookRef}`}
                        data-testid={
                          w.isPrimaryForBot
                            ? `webhook-bot-row-${w.botId}`
                            : `webhook-bot-row-${w.botId}-${w.webhookRef}`
                        }
                        className="border-b border-border/70 hover:bg-muted/30"
                      >
                        <td className="px-3 py-2">
                          <Switch
                            data-testid={
                              w.isPrimaryForBot
                                ? `webhook-optin-switch-${w.botId}`
                                : `webhook-optin-switch-${w.botId}-${w.webhookRef}`
                            }
                            aria-label={`Webhook 対象オプトイン: ${w.botId}`}
                            checked={w.optedIn}
                            disabled={optInBotMutation.isPending}
                            onCheckedChange={(checked) =>
                              optInBotMutation.mutate({ botId: w.botId, optedIn: checked })
                            }
                          />
                        </td>
                        <td className="px-3 py-2 font-semibold">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span title={w.botId}>
                              {w.botDisplayName ?? formatBotLabel(w.botId, botDirectory)}
                            </span>
                            {w.botId !== (w.botDisplayName ?? formatBotLabel(w.botId, botDirectory)) && (
                              <span className="rounded bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] font-normal text-muted-foreground">
                                {formatShortBotId(w.botId)}
                              </span>
                            )}
                            {w.label && (
                              <Badge variant="default" className="font-normal">
                                {w.label}
                              </Badge>
                            )}
                            {w.webhookRef !== w.botId && (
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-normal">
                                ref: {w.webhookRef}
                              </span>
                            )}
                            {!w.optedIn && w.orcaWebhookDetected && (
                              <Badge variant="info">Orca で Webhook 検出（オプトイン候補）</Badge>
                            )}
                            {!w.optedIn && w.urlConfigured && (
                              <Badge variant="warn">Vault 残存 (OFF)</Badge>
                            )}
                            {!w.optedIn && w.ruleReferenced && (
                              <Badge variant="err">ルール参照中 (未オプトイン)</Badge>
                            )}
                          </div>
                          {w.referencedByBots && w.referencedByBots.some((b) => b !== w.botId) && (
                            <div className="text-[10px] font-normal text-muted-foreground mt-0.5">
                              参照元 Bot:{' '}
                              {w.referencedByBots.map((b) => formatBotLabel(b, botDirectory)).join(', ')}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          {!w.optedIn ? (
                            <Badge variant="default">オプトイン OFF</Badge>
                          ) : driftWarnings.length > 0 ? (
                            <Badge variant="warn" title={driftWarnings.map((d) => d.message).join('\n')}>
                              <AlertTriangle className="h-3 w-3" />
                              {driftWarnings.length} drift
                            </Badge>
                          ) : w.urlConfigured && w.secretConfigured ? (
                            <Badge variant="ok">Synced</Badge>
                          ) : (
                            <Badge variant="default">Incomplete</Badge>
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px]">
                          {w.urlConfigured ? (
                            <span className="rounded bg-muted px-1.5 py-0.5">{w.maskedUrl ?? 'Configured'}</span>
                          ) : (
                            <span className="text-muted-foreground">Not set</span>
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px]">
                          {w.secretConfigured ? (
                            <span className="rounded bg-muted px-1.5 py-0.5">
                              {w.maskedSecret ?? 'whsec_****'}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">Not set</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-[11px] tabular-nums">
                          {w.optedIn && w.lastTestResult ? (
                            <div className="space-y-0.5">
                              <Badge variant={w.lastTestResult.ok ? 'ok' : 'err'}>
                                {w.lastTestResult.ok ? 'OK' : 'FAIL'} · HTTP {w.lastTestResult.statusCode ?? '—'} (
                                {w.lastTestResult.latencyMs ?? 0}ms)
                              </Badge>
                              <div className="text-[10px] text-muted-foreground">
                                {formatDateTimeLocal(w.lastTestResult.testedAt)}
                              </div>
                            </div>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {w.optedIn ? (
                            <div className="inline-flex items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setEditingTarget({ webhookRef: w.webhookRef, botId: w.botId });
                                  setWebhookUrlInput('');
                                  setWebhookSecretInput('');
                                }}
                              >
                                URL / Secret 設定
                              </Button>
                              <Button
                                size="sm"
                                disabled={!w.urlConfigured || testWebhookMutation.isPending}
                                onClick={() => testWebhookMutation.mutate(w.webhookRef)}
                              >
                                <Send className="h-3 w-3" />
                                署名付き疎通テスト
                              </Button>
                            </div>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              data-testid={`webhook-optin-btn-${w.botId}`}
                              disabled={optInBotMutation.isPending}
                              onClick={() => optInBotMutation.mutate({ botId: w.botId, optedIn: true })}
                            >
                              オプトイン ON にする
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {excludedBotWebhooks.length > 0 && (
            <div
              data-testid="excluded-bots-compact-section"
              className="rounded-lg border border-border/80 bg-muted/25 p-3 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-muted-foreground">
                  Webhook 対象外の Orca Bot ({excludedBotWebhooks.length}件)
                </span>
                <span className="text-[11px] text-muted-foreground">
                  必要な Bot のみ ON に切り替えると Webhook 設定とトポロジ表示が有効になります
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {excludedBotWebhooks.map((w) => (
                  <div
                    key={w.botId}
                    data-testid={`excluded-bot-item-${w.botId}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background/70 px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium truncate" title={w.botId}>
                        {w.botDisplayName ?? formatBotLabel(w.botId, botDirectory)}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {w.orcaBot?.status ? `Orca: ${w.orcaBot.status}` : '対象外'}
                      </div>
                    </div>
                    <Switch
                      data-testid={`webhook-optin-switch-${w.botId}`}
                      aria-label={`Webhook 対象オプトイン: ${w.botId}`}
                      checked={false}
                      disabled={optInBotMutation.isPending}
                      onCheckedChange={(checked) =>
                        optInBotMutation.mutate({ botId: w.botId, optedIn: checked })
                      }
                    />
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Write-Only Webhook Secret Dialog */}
      <Dialog open={editingTarget !== null} onOpenChange={(open) => !open && setEditingTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Webhook 設定更新 (Write-Only):{' '}
              {editingTarget
                ? `${formatBotLabel(editingTarget.botId, botDirectory)} (${editingTarget.webhookRef})`
                : ''}
            </DialogTitle>
            <DialogDescription>
              入力した値のみ上書きされます（空欄のまま送信した項目は変更されません）。平文シークレットは保存後に再表示されません。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!editingTarget) return;
              updateWebhookMutation.mutate({
                webhookRef: editingTarget.webhookRef,
                botId: editingTarget.botId,
                ...(webhookUrlInput.trim() ? { url: webhookUrlInput.trim() } : {}),
                ...(webhookSecretInput.trim() ? { signingSecret: webhookSecretInput.trim() } : {}),
              });
            }}
          >
            <div className="space-y-1">
              <label htmlFor="webhook-url-input" className="text-xs font-medium">
                Webhook URL
              </label>
              <Input
                id="webhook-url-input"
                type="url"
                placeholder="https://127.0.0.1:.../hooks/..."
                value={webhookUrlInput}
                onChange={(e) => setWebhookUrlInput(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="webhook-secret-input" className="text-xs font-medium">
                Signing Secret (<code className="font-mono">whsec_...</code>)
              </label>
              <Input
                id="webhook-secret-input"
                type="password"
                placeholder="whsec_..."
                value={webhookSecretInput}
                onChange={(e) => setWebhookSecretInput(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setEditingTarget(null)}>
                キャンセル
              </Button>
              <Button type="submit" disabled={updateWebhookMutation.isPending}>
                Vault に保存
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
