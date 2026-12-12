import * as React from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { StorageRetentionPolicySchema, type StorageRetentionPolicy } from '@orca-social-bridge/domain';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import {
  Database,
  Download,
  ExternalLink,
  Fingerprint,
  History,
  KeyRound,
  Lock,
  Play,
  Plus,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import { api } from '@/api/client';
import type { AuthStatusResponse, StoragePolicyItem } from '@/api/types';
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
import { useToast } from '@/components/ui/toast';
import { useIsMobile } from '@/lib/use-mobile';
import { formatBytes, formatDateTimeLocal } from '@/lib/utils';

const RuntimeConfigSchema = z.object({
  gchatEnabled: z.boolean(),
  gchatIntervalSec: z.coerce.number().int().min(10).max(86400),
  gmailEnabled: z.boolean(),
  gmailIntervalSec: z.coerce.number().int().min(10).max(86400),
  cleEnabled: z.boolean(),
  cleIntervalSec: z.coerce.number().int().min(60).max(604800),
  slidingWindowMin: z.coerce.number().int().min(0).max(1440),
  maxWaitMin: z.coerce.number().int().min(0).max(1440),
  startupGraceSec: z.coerce.number().int().min(0).max(3600),
  deliverHandled: z.boolean(),
  mentionGuildMode: z.enum(['allowlist', 'all']),
  includeRoleMentions: z.boolean(),
});

type RuntimeConfigFormValues = z.infer<typeof RuntimeConfigSchema>;

interface ConfigAuthScreenProps {
  authStatus?: AuthStatusResponse | null;
  onAuthStatusChange?: () => void;
}

export function ConfigAuthScreen({ authStatus, onAuthStatusChange }: ConfigAuthScreenProps = {}) {
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();

  const configQuery = useQuery({
    queryKey: ['config'],
    queryFn: () => api.getConfig(),
  });
  const revisionsQuery = useQuery({
    queryKey: ['config-revisions'],
    queryFn: () => api.getConfigRevisions(25),
  });
  const storageQuery = useQuery({
    queryKey: ['storage-policies'],
    queryFn: () => api.getStoragePolicies(),
  });
  const secretsQuery = useQuery({
    queryKey: ['secrets'],
    queryFn: () => api.getSecrets(),
  });
  const passkeysQuery = useQuery({
    queryKey: ['passkeys'],
    queryFn: () => api.listPasskeys(),
  });
  const authProvidersQuery = useQuery({
    queryKey: ['auth-providers'],
    queryFn: () => api.getAuthProviders(),
    refetchInterval: (q) => {
      const p = q.state.data?.providers;
      if (
        p?.cle.reauth.status === 'running' ||
        p?.google_chat.reauth.status === 'awaiting_callback' ||
        p?.gmail.reauth.status === 'awaiting_callback'
      ) {
        return 2_000;
      }
      return 15_000;
    },
  });

  const reviewConfigQuery = useQuery({
    queryKey: ['review-config'],
    queryFn: () => api.getReviewConfig(),
  });
  const reviewStatusQuery = useQuery({
    queryKey: ['review-status'],
    queryFn: () => api.getReviewStatus(),
  });
  const [crawlSearch, setCrawlSearch] = React.useState('');
  const [crawlPlatform, setCrawlPlatform] = React.useState('');
  const crawlPolicyQuery = useQuery({
    queryKey: ['review-crawl-policy', crawlPlatform, crawlSearch],
    queryFn: () =>
      api.getReviewCrawlPolicy({
        platform: crawlPlatform || undefined,
        query: crawlSearch.trim() || undefined,
        limit: 120,
      }),
  });

  const [reviewEnabled, setReviewEnabled] = React.useState(true);
  const [windowEnabled, setWindowEnabled] = React.useState(true);
  const [windowStartMin, setWindowStartMin] = React.useState(210);
  const [windowEndMin, setWindowEndMin] = React.useState(390);
  const [blockBulkSkip, setBlockBulkSkip] = React.useState(true);
  const [resetBotId, setResetBotId] = React.useState('');
  const [resetConvKey, setResetConvKey] = React.useState('');
  const [resetSinceIso, setResetSinceIso] = React.useState(() =>
    new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
  );

  React.useEffect(() => {
    const cfg = reviewConfigQuery.data?.config;
    if (!cfg) return;
    setReviewEnabled(Boolean(cfg.enabled));
    setWindowEnabled(Boolean(cfg.scheduleWindowJst?.enabled ?? true));
    setWindowStartMin(cfg.scheduleWindowJst?.startMinutesJst ?? 210);
    setWindowEndMin(cfg.scheduleWindowJst?.endMinutesJst ?? 390);
    setBlockBulkSkip(Boolean(cfg.blockSuspiciousBulkSkip ?? true));
    if (!resetBotId && Array.isArray(cfg.allowedBotIds) && cfg.allowedBotIds.length > 0) {
      setResetBotId(cfg.allowedBotIds[0]!);
    }
  }, [reviewConfigQuery.data, resetBotId]);

  const updateReviewConfigMutation = useMutation({
    mutationFn: (opts: { temporaryUnlockMinutes?: number; summary: string }) => {
      const base = reviewConfigQuery.data?.config;
      if (!base) throw new Error('review.config がまだ読み込まれていません');
      const temporaryUnlockUntil = opts.temporaryUnlockMinutes
        ? new Date(Date.now() + opts.temporaryUnlockMinutes * 60_000).toISOString()
        : base.scheduleWindowJst?.temporaryUnlockUntil ?? null;
      return api.updateReviewConfig({
        expectedRevision: reviewConfigQuery.data?.revisionId,
        summary: opts.summary,
        config: {
          ...base,
          enabled: reviewEnabled,
          blockSuspiciousBulkSkip: blockBulkSkip,
          scheduleWindowJst: {
            ...base.scheduleWindowJst,
            enabled: windowEnabled,
            startMinutesJst: Math.max(0, Math.min(1439, Number(windowStartMin) || 210)),
            endMinutesJst: Math.max(0, Math.min(1439, Number(windowEndMin) || 390)),
            temporaryUnlockUntil,
          },
        },
      });
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['review-config'] });
      void queryClient.invalidateQueries({ queryKey: ['review-status'] });
      void queryClient.invalidateQueries({ queryKey: ['config-revisions'] });
      pushToast({ title: `振り返り設定を保存しました (rev #${res.revisionId})`, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: '振り返り設定の保存に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const bootstrapReviewMutation = useMutation({
    mutationFn: () => api.bootstrapReview({ overwriteExisting: true }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['review-status'] });
      void queryClient.invalidateQueries({ queryKey: ['review-cursors'] });
      pushToast({
        title: `直近 04:00 JST で再ブートストラップしました (rowid=${res.result.bootstrapRowid})`,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'ブートストラップ失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const resetReviewMutation = useMutation({
    mutationFn: () =>
      api.resetReviewCursors({
        botId: resetBotId,
        conversationKey: resetConvKey.trim() || undefined,
        sinceIso: resetSinceIso.trim(),
      }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['review-status'] });
      void queryClient.invalidateQueries({ queryKey: ['review-cursors'] });
      pushToast({
        title: `カーソルを ${res.result.targetRowid} へリセットしました (${res.result.affectedCursors} 件)`,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'カーソルリセット失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const updateCrawlPolicyMutation = useMutation({
    mutationFn: api.updateReviewCrawlPolicy,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['review-crawl-policy'] });
      void queryClient.invalidateQueries({ queryKey: ['review-status'] });
      pushToast({ title: 'Crawl Policy (Tier 優先度) を更新しました', tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'Crawl Policy 更新失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const form = useForm<RuntimeConfigFormValues>({
    resolver: zodResolver(RuntimeConfigSchema),
    defaultValues: {
      gchatEnabled: true,
      gchatIntervalSec: 180,
      gmailEnabled: true,
      gmailIntervalSec: 180,
      cleEnabled: true,
      cleIntervalSec: 86400,
      slidingWindowMin: 30,
      maxWaitMin: 90,
      startupGraceSec: 60,
      deliverHandled: true,
      mentionGuildMode: 'allowlist',
      includeRoleMentions: true,
    },
  });

  React.useEffect(() => {
    const entries = configQuery.data?.entries;
    if (!entries) return;
    const pollers = (entries.pollers as Record<string, Record<string, unknown>> | undefined) ?? {};
    const gc = pollers.google_chat ?? (entries['pollers.google_chat'] as Record<string, unknown> | undefined) ?? {};
    const gm = pollers.gmail ?? (entries['pollers.gmail'] as Record<string, unknown> | undefined) ?? {};
    const cl = pollers.cle ?? (entries['pollers.cle'] as Record<string, unknown> | undefined) ?? {};
    const debounce = (entries.debounce as Record<string, unknown> | undefined) ?? {};
    const filters = (entries.filters as Record<string, unknown> | undefined) ?? {};

    form.reset({
      gchatEnabled: typeof gc.enabled === 'boolean' ? gc.enabled : true,
      gchatIntervalSec:
        typeof gc.intervalMs === 'number' ? Math.round(gc.intervalMs / 1000) : 180,
      gmailEnabled: typeof gm.enabled === 'boolean' ? gm.enabled : true,
      gmailIntervalSec:
        typeof gm.intervalMs === 'number' ? Math.round(gm.intervalMs / 1000) : 180,
      cleEnabled: typeof cl.enabled === 'boolean' ? cl.enabled : true,
      cleIntervalSec:
        typeof cl.intervalMs === 'number' ? Math.round(cl.intervalMs / 1000) : 86400,
      slidingWindowMin:
        typeof debounce.slidingWindowMs === 'number'
          ? Math.round(debounce.slidingWindowMs / 60_000)
          : 30,
      maxWaitMin:
        typeof debounce.maxWaitMs === 'number'
          ? Math.round(debounce.maxWaitMs / 60_000)
          : 90,
      startupGraceSec:
        typeof debounce.startupGraceMs === 'number'
          ? Math.round(debounce.startupGraceMs / 1000)
          : 60,
      deliverHandled:
        typeof debounce.deliverHandled === 'boolean' ? debounce.deliverHandled : true,
      mentionGuildMode: filters.mentionGuildMode === 'all' ? 'all' : 'allowlist',
      includeRoleMentions:
        typeof filters.includeRoleMentions === 'boolean' ? filters.includeRoleMentions : true,
    });
  }, [configQuery.data, form]);

  const saveConfigMutation = useMutation({
    mutationFn: (values: RuntimeConfigFormValues) =>
      api.updateConfig({
        expectedRevision: configQuery.data?.revisionId,
        patch: {
          pollers: {
            google_chat: { enabled: values.gchatEnabled, intervalMs: values.gchatIntervalSec * 1000 },
            gmail: { enabled: values.gmailEnabled, intervalMs: values.gmailIntervalSec * 1000 },
            cle: { enabled: values.cleEnabled, intervalMs: values.cleIntervalSec * 1000 },
          },
          debounce: {
            slidingWindowMs: values.slidingWindowMin * 60_000,
            maxWaitMs: values.maxWaitMin * 60_000,
            startupGraceMs: values.startupGraceSec * 1000,
            deliverHandled: values.deliverHandled,
          },
          filters: {
            mentionGuildMode: values.mentionGuildMode,
            includeRoleMentions: values.includeRoleMentions,
          },
        },
        summary: 'Updated polling, debounce & filter policy',
      }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['config'] });
      void queryClient.invalidateQueries({ queryKey: ['config-revisions'] });
      void queryClient.invalidateQueries({ queryKey: ['pollers'] });
      void queryClient.invalidateQueries({ queryKey: ['topology'] });
      pushToast({ title: `設定を保存しました (rev #${res.revision.revisionId})`, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: '設定の保存に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const updatePolicyMutation = useMutation({
    mutationFn: (params: { source: string; policy: StorageRetentionPolicy }) =>
      api.updateStoragePolicy(params.source, StorageRetentionPolicySchema.parse(params.policy)),
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['storage-policies'] });
      pushToast({ title: `${vars.source} の保持ポリシーを更新しました`, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: '保持ポリシー更新失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const maintenanceMutation = useMutation({
    mutationFn: () => api.runStorageMaintenance(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['storage-policies'] });
      pushToast({
        title: 'SQLite メンテナンス完了',
        description: `purged=${res.result.purgedEnvelopes}, FTS5=${res.result.ftsOptimized}, WAL=${res.result.walCheckpointed}`,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'メンテナンス失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  // Passkey management
  const [passkeyLabelInput, setPasskeyLabelInput] = React.useState('');

  const addPasskeyMutation = useMutation({
    mutationFn: async (label: string) => {
      const cleanLabel = label.trim() || undefined;
      const { challengeId, options } = await api.getPasskeyRegisterOptions(cleanLabel);
      const attestation = await startRegistration({ optionsJSON: options });
      return api.verifyPasskeyRegister(challengeId, attestation, cleanLabel);
    },
    onSuccess: (res) => {
      setPasskeyLabelInput('');
      void queryClient.invalidateQueries({ queryKey: ['passkeys'] });
      onAuthStatusChange?.();
      pushToast({
        title: `パスキー「${res.passkey.label}」を追加しました`,
        tone: 'success',
      });
    },
    onError: (err) => {
      if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
        pushToast({ title: 'パスキーの追加がキャンセルされました', tone: 'info' });
        return;
      }
      pushToast({
        title: 'パスキーの追加に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const deletePasskeyMutation = useMutation({
    mutationFn: (id: string) => api.deletePasskey(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['passkeys'] });
      onAuthStatusChange?.();
      pushToast({ title: 'パスキーを削除しました', tone: 'info' });
    },
    onError: (err) => {
      pushToast({
        title: 'パスキーの削除に失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const switchLocalhostMutation = useMutation({
    mutationFn: () => api.issueLocalhostTicket(),
    onSuccess: (res) => {
      window.location.href = res.url;
    },
    onError: (err) => {
      pushToast({
        title: 'localhost への切り替えに失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  // Secret rotation (Write-Only)
  const [secretKeyInput, setSecretKeyInput] = React.useState('bridge.token');
  const [secretValInput, setSecretValInput] = React.useState('');

  const updateSecretMutation = useMutation({
    mutationFn: (params: { key: string; value: string }) => api.setSecret(params.key, params.value),
    onSuccess: (_res, vars) => {
      setSecretValInput('');
      void queryClient.invalidateQueries({ queryKey: ['secrets'] });
      void queryClient.invalidateQueries({ queryKey: ['auth-providers'] });
      pushToast({ title: `シークレット "${vars.key}" を Vault (0600) に保存しました`, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'シークレット更新エラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  // CLE MFA & Google OAuth lifecycle
  const launchCleMfaMutation = useMutation({
    mutationFn: () => api.launchCleReauth(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['auth-providers'] });
      pushToast({ title: '有頭 CLE MFA ブラウザを起動しました', tone: 'info' });
    },
    onError: (err) => {
      pushToast({
        title: 'CLE MFA 起動エラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const googleReauthMutation = useMutation({
    mutationFn: (service: 'google_chat' | 'gmail') => api.startGoogleOAuthReauth(service),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['auth-providers'] });
      pushToast({
        title: `${res.service} OAuth 認可フローを開始しました`,
        description: '認可 URL を開いて Google アカウントで承認してください。',
        tone: 'info',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'OAuth 認可開始エラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const [oauthDialogService, setOauthDialogService] = React.useState<'google_chat' | 'gmail' | null>(null);
  const [oauthCredsJson, setOauthCredsJson] = React.useState('');

  const saveOauthCredsMutation = useMutation({
    mutationFn: (params: { service: 'google_chat' | 'gmail'; raw: unknown }) =>
      api.saveGoogleOAuthCredentials(params.service, params.raw),
    onSuccess: (res) => {
      setOauthDialogService(null);
      setOauthCredsJson('');
      void queryClient.invalidateQueries({ queryKey: ['auth-providers'] });
      void queryClient.invalidateQueries({ queryKey: ['secrets'] });
      pushToast({ title: `${res.service} OAuth クライアント情報を Vault に保存しました`, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'OAuth クライアント保存失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  // Safe JSON Export / Import / Rollback
  const [importDialogOpen, setImportDialogOpen] = React.useState(false);
  const [importJsonText, setImportJsonText] = React.useState('');
  const [importError, setImportError] = React.useState<string | null>(null);

  const handleExport = async () => {
    try {
      const payload = await api.exportConfig();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `orca-social-bridge-config-rev${configQuery.data?.revisionId ?? 0}.json`;
      a.click();
      URL.revokeObjectURL(url);
      pushToast({ title: 'Safe JSON をエクスポートしました（シークレット除外）', tone: 'success' });
    } catch (err) {
      pushToast({
        title: 'Export エラー',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    }
  };

  const importMutation = useMutation({
    mutationFn: async () => {
      const parsed = JSON.parse(importJsonText);
      return api.importConfig(parsed, configQuery.data?.revisionId);
    },
    onSuccess: (res) => {
      setImportDialogOpen(false);
      setImportJsonText('');
      setImportError(null);
      void queryClient.invalidateQueries({ queryKey: ['config'] });
      void queryClient.invalidateQueries({ queryKey: ['config-revisions'] });
      void queryClient.invalidateQueries({ queryKey: ['routing-rules'] });
      pushToast({ title: `Safe JSON をインポートしました (rev #${res.revision.revisionId})`, tone: 'success' });
    },
    onError: (err) => {
      setImportError(err instanceof Error ? err.message : 'Import failed');
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (targetRevisionId: number) =>
      api.rollbackConfig({
        targetRevisionId,
        expectedRevision: configQuery.data?.revisionId,
      }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['config'] });
      void queryClient.invalidateQueries({ queryKey: ['config-revisions'] });
      void queryClient.invalidateQueries({ queryKey: ['routing-rules'] });
      pushToast({ title: `リビジョン #${res.revision.revisionId} へロールバックしました`, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'ロールバック失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const providers = authProvidersQuery.data?.providers;
  const secrets = secretsQuery.data?.secrets ?? [];
  const passkeys = passkeysQuery.data?.passkeys ?? [];
  const policies = storageQuery.data?.policies ?? [];
  const stats = storageQuery.data?.stats;

  return (
    <div className="space-y-4">
      {/* Passkey & 7-Day Session Authentication */}
      <Card data-testid="passkey-settings-card">
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              <Fingerprint className="h-4 w-4 text-primary shrink-0" />
              パスキー & セッション認証 (<code className="font-mono">0600 auth-state.json</code>)
            </CardTitle>
            <CardDescription className="mt-1 break-words">
              7日間の永続セッションと WebAuthn パスキー（生体認証）による 1 タップ再認証を管理します。公開鍵とセッションハッシュは SQLite と物理分離されます。
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <Badge variant={authStatus?.passkeySupportedHost ? 'ok' : 'warn'}>
              {authStatus?.rpId ? `RP ID: ${authStatus.rpId}` : 'Passkey 非対応ホスト'}
            </Badge>
            {authStatus?.authMethod && (
              <Badge variant="default">認証方式: {authStatus.authMethod}</Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {authStatus?.expiresAt && (
            <div className="text-[11px] text-muted-foreground">
              現在のセッション有効期限:{' '}
              <span className="font-mono tabular-nums">
                {formatDateTimeLocal(authStatus.expiresAt)}
              </span>
            </div>
          )}

          {authStatus?.passkeySupportedHost ? (
            <form
              className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                addPasskeyMutation.mutate(passkeyLabelInput);
              }}
            >
              <Input
                aria-label="パスキーのデバイス名"
                className="w-full sm:max-w-xs"
                placeholder="デバイス名 (任意・例: ノートPC Touch ID)"
                value={passkeyLabelInput}
                onChange={(e) => setPasskeyLabelInput(e.target.value)}
                disabled={addPasskeyMutation.isPending}
              />
              <Button
                type="submit"
                size="sm"
                data-testid="add-passkey-btn"
                className="w-full sm:w-auto"
                disabled={addPasskeyMutation.isPending}
              >
                <Plus className="h-3.5 w-3.5" />
                {addPasskeyMutation.isPending ? '登録中...' : 'このドメインのパスキーを追加'}
              </Button>
            </form>
          ) : authStatus?.suggestedLocalUrl ? (
            <div className="rounded-md border border-border bg-muted/40 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="text-xs text-muted-foreground leading-relaxed">
                現在 <code className="font-mono">127.0.0.1</code> で開いているためパスキーを登録できません。
                <code className="font-mono mx-1">localhost</code> へ切り替えて登録してください。
              </div>
              <Button
                size="sm"
                data-testid="settings-switch-localhost-btn"
                className="w-full sm:w-auto shrink-0"
                disabled={switchLocalhostMutation.isPending}
                onClick={() => switchLocalhostMutation.mutate()}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                localhost で開いてパスキーを設定
              </Button>
            </div>
          ) : null}

          <div
            data-testid="passkey-list"
            className="rounded-md border border-border divide-y divide-border/70"
          >
            {passkeys.length === 0 ? (
              <div className="p-3 text-[11px] text-muted-foreground">
                登録済みのパスキーはまだありません。
              </div>
            ) : (
              passkeys.map((pk) => {
                const isSynced = pk.deviceType === 'multiDevice' || pk.backedUp;
                return (
                  <div
                    key={pk.id}
                    data-testid={`passkey-item-${pk.id}`}
                    className="p-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold break-words">{pk.label}</span>
                        <Badge variant={pk.isCurrentHost ? 'ok' : 'default'}>
                          {pk.rpId}
                          {pk.isCurrentHost ? ' · 現在のドメイン' : ''}
                        </Badge>
                        <Badge variant={isSynced ? 'info' : 'default'}>
                          {isSynced ? '同期パスキー' : '端末パスキー'}
                        </Badge>
                      </div>
                      <div className="text-[11px] text-muted-foreground font-mono tabular-nums break-words">
                        登録: {formatDateTimeLocal(pk.createdAt)} · 最終利用:{' '}
                        {pk.lastUsedAt ? formatDateTimeLocal(pk.lastUsedAt) : '未使用'}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid={`delete-passkey-${pk.id}`}
                      className="w-full sm:w-auto shrink-0 text-red-600 dark:text-red-300"
                      disabled={deletePasskeyMutation.isPending}
                      onClick={() => deletePasskeyMutation.mutate(pk.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      削除
                    </Button>
                  </div>
                );
              })
            )}
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* Polling, Debounce & Filter Configuration */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div>
              <CardTitle>ポーリング・デバウンス・フィルタ設定 (SQLite Revisioned)</CardTitle>
              <CardDescription className="mt-1">
                非機密設定をリビジョン管理します。現在のリビジョン: #
                <span className="font-mono">{configQuery.data?.revisionId ?? 0}</span>
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={form.handleSubmit((values) => saveConfigMutation.mutate(values))}
              className="space-y-3 text-xs"
            >
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="rounded border border-border p-2.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">Google Chat</span>
                    <Switch
                      checked={form.watch('gchatEnabled')}
                      onCheckedChange={(v) => form.setValue('gchatEnabled', v)}
                    />
                  </div>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-muted-foreground">Interval (sec)</span>
                    <Input type="number" {...form.register('gchatIntervalSec')} className="font-mono" />
                  </label>
                </div>

                <div className="rounded border border-border p-2.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">Gmail</span>
                    <Switch
                      checked={form.watch('gmailEnabled')}
                      onCheckedChange={(v) => form.setValue('gmailEnabled', v)}
                    />
                  </div>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-muted-foreground">Interval (sec)</span>
                    <Input type="number" {...form.register('gmailIntervalSec')} className="font-mono" />
                  </label>
                </div>

                <div className="rounded border border-border p-2.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">CLE (LMS)</span>
                    <Switch
                      checked={form.watch('cleEnabled')}
                      onCheckedChange={(v) => form.setValue('cleEnabled', v)}
                    />
                  </div>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-muted-foreground">Interval (sec)</span>
                    <Input type="number" {...form.register('cleIntervalSec')} className="font-mono" />
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">Sliding Window (min)</span>
                  <Input type="number" {...form.register('slidingWindowMin')} className="font-mono" />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">Max Wait Cap (min)</span>
                  <Input type="number" {...form.register('maxWaitMin')} className="font-mono" />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">Startup Grace (sec)</span>
                  <Input type="number" {...form.register('startupGraceSec')} className="font-mono" />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-center pt-1">
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">Mention Guild Mode</span>
                  <NativeSelect {...form.register('mentionGuildMode')}>
                    <option value="allowlist">allowlist</option>
                    <option value="all">all</option>
                  </NativeSelect>
                </label>

                <label className="inline-flex items-center gap-2 pt-2 sm:pt-4 min-h-9 sm:min-h-0">
                  <input type="checkbox" {...form.register('deliverHandled')} />
                  <span>2-Mode (deliverHandled)</span>
                </label>

                <label className="inline-flex items-center gap-2 pt-2 sm:pt-4 min-h-9 sm:min-h-0">
                  <input type="checkbox" {...form.register('includeRoleMentions')} />
                  <span>Include Role Mentions</span>
                </label>
              </div>

              <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2 pt-2 border-t border-border">
                <Button type="submit" size="sm" disabled={saveConfigMutation.isPending}>
                  <Save className="h-3.5 w-3.5" />
                  設定を保存
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={handleExport}>
                  <Download className="h-3.5 w-3.5" />
                  Safe JSON Export
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setImportError(null);
                    setImportDialogOpen(true);
                  }}
                >
                  <Upload className="h-3.5 w-3.5" />
                  Safe JSON Import
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>

        {/* Auth Lifecycle & Secret Vault */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-primary" />
              認証ライフサイクル & Secret Vault (<code className="font-mono">0600</code> 物理分離)
            </CardTitle>
            <CardDescription>
              Bot 向け MCP は SQLite のみ参照し、<code className="font-mono">secrets.json</code> へはアクセスできません。API は常にマスク値のみ返却します。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {/* OAuth Providers */}
            <div className="space-y-2">
              {(['google_chat', 'gmail'] as const).map((svc) => {
                const info = providers?.[svc];
                const reauth = info?.reauth;
                return (
                  <div key={svc} className="rounded-md border border-border p-2.5 space-y-1.5">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-semibold">
                          {svc === 'google_chat' ? 'Google Chat OAuth' : 'Gmail OAuth'}
                        </span>
                        {info?.ownerEmail && (
                          <span className="ml-2 font-mono text-[11px] text-muted-foreground break-all">
                            ({info.ownerEmail})
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={info?.tokenConfigured ? 'ok' : 'warn'}>
                          {info?.tokenConfigured ? 'Token Valid' : 'Token Missing'}
                        </Badge>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setOauthCredsJson('');
                            setOauthDialogService(svc);
                          }}
                        >
                          Client JSON 設定
                        </Button>
                        <Button
                          size="sm"
                          disabled={googleReauthMutation.isPending}
                          onClick={() => googleReauthMutation.mutate(svc)}
                        >
                          OAuth 再認可
                        </Button>
                      </div>
                    </div>
                    {reauth?.status === 'awaiting_callback' && reauth.authUrl && (
                      <div className="rounded bg-blue-500/10 border border-blue-500/30 p-2 flex items-center justify-between gap-2">
                        <span className="text-[11px] truncate">ローカルコールバック待機中: ブラウザで認可してください</span>
                        <a
                          href={reauth.authUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-primary font-semibold shrink-0 hover:underline"
                        >
                          認可ページを開く
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                    )}
                    {reauth?.error && (
                      <div className="text-[11px] text-red-600 dark:text-red-300">{reauth.error}</div>
                    )}
                  </div>
                );
              })}

              {/* CLE 30-Day MFA Re-auth */}
              <div className="rounded-md border border-border p-2.5 space-y-2">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-semibold">CLE (LMS) 30日 MFA セッション</span>
                    {providers?.cle.lastReauthAt && (
                      <span className="block sm:inline sm:ml-2 text-[11px] text-muted-foreground">
                        最終認証: {formatDateTimeLocal(providers.cle.lastReauthAt)}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={
                        providers?.cle.authState === 'ok'
                          ? (providers.cle.mfaRemainingDaysEstimate ?? 30) <= 7
                            ? 'warn'
                            : 'ok'
                          : 'err'
                      }
                    >
                      {providers?.cle.authState ?? 'ok'} ·{' '}
                      {providers?.cle.mfaRemainingDaysEstimate !== null &&
                      providers?.cle.mfaRemainingDaysEstimate !== undefined
                        ? `残 ${providers.cle.mfaRemainingDaysEstimate} 日`
                        : '残日数不明'}
                    </Badge>
                    <Button
                      size="sm"
                      disabled={
                        launchCleMfaMutation.isPending ||
                        providers?.cle.reauth.status === 'running'
                      }
                      onClick={() => launchCleMfaMutation.mutate()}
                    >
                      <Play className="h-3 w-3" />
                      有頭ブラウザで MFA 再認証を起動
                    </Button>
                  </div>
                </div>
                {providers?.cle.reauth.status && providers.cle.reauth.status !== 'idle' && (
                  <div className="text-[11px] text-muted-foreground">
                    Status: <code className="font-mono">{providers.cle.reauth.status}</code>
                    {providers.cle.reauth.error && (
                      <span className="ml-2 text-red-600 dark:text-red-300">
                        ({providers.cle.reauth.error})
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Write-Only Secret Rotation & Masked Inventory */}
            <div className="pt-2 border-t border-border space-y-2">
              <div className="font-semibold flex items-center gap-1.5">
                <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                シークレット登録 / ローテーション (Write-Only)
              </div>
              <form
                className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!secretKeyInput.trim() || !secretValInput) return;
                  updateSecretMutation.mutate({
                    key: secretKeyInput.trim(),
                    value: secretValInput,
                  });
                }}
              >
                <Input
                  aria-label="Secret key"
                  className="w-full sm:w-48 font-mono"
                  placeholder="bridge.token"
                  value={secretKeyInput}
                  onChange={(e) => setSecretKeyInput(e.target.value)}
                />
                <Input
                  aria-label="Secret value"
                  type="password"
                  className="w-full sm:flex-1 sm:min-w-[160px]"
                  placeholder="New secret value (write-only)"
                  value={secretValInput}
                  onChange={(e) => setSecretValInput(e.target.value)}
                />
                <Button type="submit" size="sm" className="w-full sm:w-auto" disabled={updateSecretMutation.isPending}>
                  Vault に保存
                </Button>
              </form>

              <div className="max-h-36 overflow-y-auto rounded border border-border divide-y divide-border/70">
                {secrets.length === 0 ? (
                  <div className="p-2.5 text-[11px] text-muted-foreground">
                    Vault に登録されているシークレットはありません。
                  </div>
                ) : (
                  secrets.map((s) => (
                    <div key={s.key} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] truncate">{s.key}</span>
                      <div className="flex items-center gap-2 shrink-0">
                        <code
                          data-testid={`secret-mask-${s.key}`}
                          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]"
                        >
                          {s.maskedValue ?? '****'}
                        </code>
                        <Badge variant={s.configured ? 'ok' : 'default'}>
                          {s.configured ? 'Configured' : 'Empty'}
                        </Badge>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Storage Retention Policies & Maintenance */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              <Database className="h-4 w-4 text-primary shrink-0" />
              SQLite FTS5 保持ポリシー & メンテナンス
            </CardTitle>
            <CardDescription className="mt-1 tabular-nums break-words">
              DB: {formatBytes(stats?.dbSizeBytes ?? 0)} · WAL: {formatBytes(stats?.walSizeBytes ?? 0)} ·
              Envelopes: {stats?.envelopeCount ?? 0} · Messages: {stats?.messageCount ?? 0} · FTS5:{' '}
              {stats?.ftsEnabled ? 'Enabled' : 'Disabled'}
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="w-full sm:w-auto shrink-0"
            onClick={() => maintenanceMutation.mutate()}
            disabled={maintenanceMutation.isPending}
          >
            <Wrench className="h-3.5 w-3.5" />
            FTS5 Optimize & WAL Checkpoint
          </Button>
        </CardHeader>
        <CardContent>
          {isMobile ? (
            <div className="space-y-2.5">
              {policies.map((item) => (
                <StoragePolicyCard
                  key={item.source}
                  item={item}
                  saving={updatePolicyMutation.isPending}
                  onSave={(policy) => updatePolicyMutation.mutate({ source: item.source, policy })}
                />
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] text-muted-foreground bg-muted/40">
                    <th className="px-3 py-2 font-semibold">Source</th>
                    <th className="px-3 py-2 font-semibold">Retention Mode</th>
                    <th className="px-3 py-2 font-semibold">Window Days</th>
                    <th className="px-3 py-2 font-semibold">Updated</th>
                    <th className="px-3 py-2 font-semibold text-right">Apply</th>
                  </tr>
                </thead>
                <tbody>
                  {policies.map((item) => (
                    <StoragePolicyRow
                      key={item.source}
                      item={item}
                      saving={updatePolicyMutation.isPending}
                      onSave={(policy) =>
                        updatePolicyMutation.mutate({ source: item.source, policy })
                      }
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Daily Review Cursor Configuration & Reset */}
      <Card data-testid="daily-review-config-card">
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              <Wrench className="h-4 w-4 text-primary shrink-0" />
              日次振り返りカーソル & JST ロック設定 (<code className="font-mono">review.config</code>)
            </CardTitle>
            <CardDescription className="mt-1 break-words">
              深夜 03:30〜06:30 JST 時間帯ロック、Gmail 自動配信スキップ、初回ブートストラップ、任意時刻へのカーソル巻き戻しを管理します。
            </CardDescription>
          </div>
          {reviewStatusQuery.data?.windowCheck && (
            <Badge variant={reviewStatusQuery.data.windowCheck.allowed ? 'ok' : 'default'}>
              {reviewStatusQuery.data.windowCheck.windowLabel} ·{' '}
              {reviewStatusQuery.data.windowCheck.allowed ? '実行許可' : '日中ロック中'}
            </Badge>
          )}
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label className="flex items-center justify-between rounded-md border border-border p-3 gap-2">
              <span>日次振り返りエンドポイント (/mcp/review) 有効化</span>
              <Switch checked={reviewEnabled} onCheckedChange={setReviewEnabled} />
            </label>
            <label className="flex items-center justify-between rounded-md border border-border p-3 gap-2">
              <span>JST 時間帯ロックを有効化 (日中 Webhook 隔離)</span>
              <Switch checked={windowEnabled} onCheckedChange={setWindowEnabled} />
            </label>
            <label className="flex items-center justify-between rounded-md border border-border p-3 gap-2">
              <span>Tier 1 全件一括スキップ検知時にコミットを遮断</span>
              <Switch checked={blockBulkSkip} onCheckedChange={setBlockBulkSkip} />
            </label>
            <div className="rounded-md border border-border p-3 flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground">JST 開始/終了(分):</span>
              <Input
                type="number"
                className="w-20"
                value={windowStartMin}
                onChange={(e) => setWindowStartMin(Number(e.target.value))}
                aria-label="JST start minutes"
              />
              <span>〜</span>
              <Input
                type="number"
                className="w-20"
                value={windowEndMin}
                onChange={(e) => setWindowEndMin(Number(e.target.value))}
                aria-label="JST end minutes"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={updateReviewConfigMutation.isPending || !reviewConfigQuery.data}
              onClick={() => updateReviewConfigMutation.mutate({ summary: 'Updated review.config' })}
            >
              <Save className="h-3.5 w-3.5" />
              振り返り設定を保存
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={updateReviewConfigMutation.isPending || !reviewConfigQuery.data}
              onClick={() =>
                updateReviewConfigMutation.mutate({
                  temporaryUnlockMinutes: 60,
                  summary: 'Temporary 60m JST window unlock',
                })
              }
            >
              <Lock className="h-3.5 w-3.5" />
              今だけ 60 分ロック解除
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={bootstrapReviewMutation.isPending}
              onClick={() => bootstrapReviewMutation.mutate()}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              直近 04:00 JST で再ブートストラップ
            </Button>
          </div>

          <div className="rounded-lg border border-border bg-muted/20 p-3 space-y-2">
            <div className="font-semibold">カーソル巻き戻し / 再振り返りリセット</div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <NativeSelect
                aria-label="Reset target bot"
                value={resetBotId}
                onChange={(e) => setResetBotId(e.target.value)}
              >
                {(reviewStatusQuery.data?.bots ?? []).map((b) => (
                  <option key={b.botId} value={b.botId}>
                    {b.botDisplayName}
                  </option>
                ))}
              </NativeSelect>
              <Input
                value={resetConvKey}
                onChange={(e) => setResetConvKey(e.target.value)}
                placeholder="会話キー (空欄=Bot全体)"
                aria-label="Reset conversation key"
              />
              <Input
                value={resetSinceIso}
                onChange={(e) => setResetSinceIso(e.target.value)}
                placeholder="ISO8601 (例: 2026-12-11T19:00:00Z)"
                aria-label="Reset since ISO"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={resetReviewMutation.isPending || !resetBotId}
                onClick={() => resetReviewMutation.mutate()}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                カーソルリセット実行
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Space / Conversation Crawl Policy (Tier 1 priority / default / excluded) */}
      <Card data-testid="review-crawl-policy-card">
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>スペース・会話別 Crawl Policy (Tier 分類制御)</CardTitle>
            <CardDescription className="mt-1 break-words">
              既存 DB の <code className="font-mono">crawl_policy</code> をそのままトリアージの SSOT として使用します（priority=Tier 1 必読 / excluded=Tier 3 除外）。
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <Input
              className="w-full sm:w-44"
              placeholder="サーバー / 会話検索..."
              value={crawlSearch}
              onChange={(e) => setCrawlSearch(e.target.value)}
              aria-label="Search crawl policy"
            />
            <NativeSelect
              className="w-full sm:w-36"
              value={crawlPlatform}
              onChange={(e) => setCrawlPlatform(e.target.value)}
              aria-label="Filter crawl policy platform"
            >
              <option value="">All Platforms</option>
              <option value="discord">discord</option>
              <option value="google_chat">google_chat</option>
              <option value="gmail">gmail</option>
              <option value="cle">cle</option>
            </NativeSelect>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <div className="font-semibold text-muted-foreground">
              Spaces ({crawlPolicyQuery.data?.spaces?.length ?? 0})
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-60 overflow-y-auto pr-1">
              {(Array.isArray(crawlPolicyQuery.data?.spaces) ? crawlPolicyQuery.data.spaces : []).map((sp) => (
                <div
                  key={`${sp.platform}:${sp.spaceId}`}
                  className="flex items-center justify-between gap-2 rounded border border-border p-2 min-w-0"
                >
                  <div className="min-w-0">
                    <div className="font-semibold truncate">{sp.name || sp.spaceId}</div>
                    <div className="font-mono text-[11px] text-muted-foreground truncate">
                      {sp.platform} · {sp.spaceId}
                    </div>
                  </div>
                  <NativeSelect
                    className="w-28 shrink-0"
                    value={sp.crawlPolicy}
                    disabled={updateCrawlPolicyMutation.isPending}
                    aria-label={`Policy for space ${sp.spaceId}`}
                    onChange={(e) =>
                      updateCrawlPolicyMutation.mutate({
                        targetType: 'space',
                        platform: sp.platform,
                        spaceId: sp.spaceId,
                        policy: e.target.value as 'default' | 'priority' | 'excluded',
                      })
                    }
                  >
                    <option value="default">default</option>
                    <option value="priority">priority (Tier 1)</option>
                    <option value="excluded">excluded (Tier 3)</option>
                  </NativeSelect>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-1.5 pt-2 border-t border-border">
            <div className="font-semibold text-muted-foreground">
              Recent Conversations ({crawlPolicyQuery.data?.conversations?.length ?? 0})
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-64 overflow-y-auto pr-1">
              {(Array.isArray(crawlPolicyQuery.data?.conversations) ? crawlPolicyQuery.data.conversations : []).slice(0, 40).map((conv) => (
                <div
                  key={conv.conversationKey}
                  className="flex items-center justify-between gap-2 rounded border border-border p-2 min-w-0"
                >
                  <div className="min-w-0">
                    <div className="font-semibold truncate">
                      {conv.spaceName ? `${conv.spaceName} / ` : ''}
                      {conv.channelName ?? conv.conversationKey}
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground truncate">
                      {conv.conversationKey}
                    </div>
                  </div>
                  <NativeSelect
                    className="w-28 shrink-0"
                    value={conv.crawlPolicy}
                    disabled={updateCrawlPolicyMutation.isPending}
                    aria-label={`Policy for conversation ${conv.conversationKey}`}
                    onChange={(e) =>
                      updateCrawlPolicyMutation.mutate({
                        targetType: 'conversation',
                        conversationKey: conv.conversationKey,
                        policy: e.target.value as 'default' | 'priority' | 'excluded',
                      })
                    }
                  >
                    <option value="default">default</option>
                    <option value="priority">priority (Tier 1)</option>
                    <option value="excluded">excluded (Tier 3)</option>
                  </NativeSelect>
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Config Revision History & Rollback */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <History className="h-4 w-4 text-primary shrink-0" />
            設定変更履歴 & 1クリック Rollback
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isMobile ? (
            <div className="space-y-2.5">
              {(revisionsQuery.data?.revisions ?? []).map((rev) => (
                <div
                  key={rev.revisionId}
                  className="rounded-lg border border-border bg-background/60 p-3 space-y-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold">#{rev.revisionId}</span>
                    <span className="font-mono tabular-nums text-[11px] text-muted-foreground">
                      {formatDateTimeLocal(rev.changedAt)}
                    </span>
                  </div>
                  <div className="break-words text-foreground">{rev.summary}</div>
                  <Button
                    size="default"
                    variant="outline"
                    className="w-full"
                    disabled={
                      rollbackMutation.isPending ||
                      rev.revisionId === configQuery.data?.revisionId
                    }
                    onClick={() => rollbackMutation.mutate(rev.revisionId)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    このリビジョンへ戻す
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] text-muted-foreground bg-muted/40">
                    <th className="px-3 py-2 font-semibold">Rev</th>
                    <th className="px-3 py-2 font-semibold">Changed At</th>
                    <th className="px-3 py-2 font-semibold">Summary</th>
                    <th className="px-3 py-2 font-semibold text-right">Rollback</th>
                  </tr>
                </thead>
                <tbody>
                  {(revisionsQuery.data?.revisions ?? []).map((rev) => (
                    <tr key={rev.revisionId} className="border-b border-border/70 hover:bg-muted/30">
                      <td className="px-3 py-2 font-mono font-semibold">#{rev.revisionId}</td>
                      <td className="px-3 py-2 font-mono tabular-nums text-[11px]">
                        {formatDateTimeLocal(rev.changedAt)}
                      </td>
                      <td className="px-3 py-2">{rev.summary}</td>
                      <td className="px-3 py-2 text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            rollbackMutation.isPending ||
                            rev.revisionId === configQuery.data?.revisionId
                          }
                          onClick={() => rollbackMutation.mutate(rev.revisionId)}
                        >
                          <RotateCcw className="h-3 w-3" />
                          このリビジョンへ戻す
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Safe JSON Import Dialog */}
      <Dialog open={importDialogOpen} onOpenChange={setImportDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Safe JSON Config Import</DialogTitle>
            <DialogDescription>
              シークレットを含まないエクスポート済み JSON を貼り付けてインポートします（secret / token / whsec_ を含む場合は拒否されます）。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Textarea
              aria-label="Import config JSON"
              className="min-h-[220px] font-mono text-base md:text-[11px]"
              placeholder='{"format":"orca-social-bridge-config-export","version":2,"entries":{...}}'
              value={importJsonText}
              onChange={(e) => setImportJsonText(e.target.value)}
            />
            {importError && (
              <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-600 dark:text-red-300 flex items-center gap-1.5">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>{importError}</span>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setImportDialogOpen(false)}>
                キャンセル
              </Button>
              <Button onClick={() => importMutation.mutate()} disabled={importMutation.isPending}>
                インポート実行
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* OAuth Client JSON Dialog */}
      <Dialog
        open={oauthDialogService !== null}
        onOpenChange={(open) => !open && setOauthDialogService(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              OAuth Client Credentials (Write-Only): {oauthDialogService}
            </DialogTitle>
            <DialogDescription>
              Google Cloud Console の Desktop App Client JSON（または client_id / client_secret）を貼り付けます。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Textarea
              aria-label="OAuth Client JSON"
              className="min-h-[160px] font-mono text-base md:text-[11px]"
              placeholder='{"installed":{"client_id":"...","client_secret":"..."}}'
              value={oauthCredsJson}
              onChange={(e) => setOauthCredsJson(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setOauthDialogService(null)}>
                キャンセル
              </Button>
              <Button
                disabled={saveOauthCredsMutation.isPending}
                onClick={() => {
                  if (!oauthDialogService) return;
                  try {
                    const parsed = JSON.parse(oauthCredsJson);
                    saveOauthCredsMutation.mutate({ service: oauthDialogService, raw: parsed });
                  } catch (err) {
                    pushToast({
                      title: 'JSON パースエラー',
                      description: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  }
                }}
              >
                Vault に保存
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function StoragePolicyCard({
  item,
  saving,
  onSave,
}: {
  item: StoragePolicyItem;
  saving: boolean;
  onSave: (policy: StorageRetentionPolicy) => void;
}) {
  const [mode, setMode] = React.useState<StorageRetentionPolicy['mode']>(item.policy.mode);
  const [days, setDays] = React.useState<number>(
    item.policy.mode === 'windowed' ? item.policy.retentionDays : 30,
  );

  React.useEffect(() => {
    setMode(item.policy.mode);
    if (item.policy.mode === 'windowed') {
      setDays(item.policy.retentionDays);
    }
  }, [item]);

  return (
    <div className="rounded-lg border border-border bg-background/60 p-3 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">
          {item.displayName}{' '}
          <span className="font-mono text-[11px] text-muted-foreground">({item.source})</span>
        </span>
        <span className="text-[11px] text-muted-foreground font-mono">
          {item.isDefault ? 'Default' : formatDateTimeLocal(item.updatedAt)}
        </span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <NativeSelect
          aria-label={`Storage mode ${item.source}`}
          value={mode}
          onChange={(e) => setMode(e.target.value as StorageRetentionPolicy['mode'])}
        >
          <option value="full">full (全量検索)</option>
          <option value="windowed">windowed (TTL削除)</option>
          <option value="metadata_only">metadata_only (本文非保持)</option>
        </NativeSelect>
        {mode === 'windowed' && (
          <Input
            type="number"
            min={1}
            className="font-mono"
            value={days}
            onChange={(e) => setDays(Math.max(1, Number(e.target.value) || 1))}
          />
        )}
      </div>
      <Button
        size="default"
        variant="outline"
        className="w-full"
        disabled={saving}
        onClick={() => {
          if (mode === 'windowed') {
            onSave({ mode: 'windowed', retentionDays: days });
          } else {
            onSave({ mode });
          }
        }}
      >
        適用
      </Button>
    </div>
  );
}

function StoragePolicyRow({
  item,
  saving,
  onSave,
}: {
  item: StoragePolicyItem;
  saving: boolean;
  onSave: (policy: StorageRetentionPolicy) => void;
}) {
  const [mode, setMode] = React.useState<StorageRetentionPolicy['mode']>(item.policy.mode);
  const [days, setDays] = React.useState<number>(
    item.policy.mode === 'windowed' ? item.policy.retentionDays : 30,
  );

  React.useEffect(() => {
    setMode(item.policy.mode);
    if (item.policy.mode === 'windowed') {
      setDays(item.policy.retentionDays);
    }
  }, [item]);

  return (
    <tr className="border-b border-border/70">
      <td className="px-3 py-2 font-semibold">
        {item.displayName} <span className="font-mono text-[11px] text-muted-foreground">({item.source})</span>
      </td>
      <td className="px-3 py-2">
        <NativeSelect
          aria-label={`Storage mode ${item.source}`}
          className="w-40 h-7 text-[11px]"
          value={mode}
          onChange={(e) => setMode(e.target.value as StorageRetentionPolicy['mode'])}
        >
          <option value="full">full (全量検索)</option>
          <option value="windowed">windowed (TTL削除)</option>
          <option value="metadata_only">metadata_only (本文非保持)</option>
        </NativeSelect>
      </td>
      <td className="px-3 py-2">
        {mode === 'windowed' ? (
          <Input
            type="number"
            min={1}
            className="w-24 h-7 font-mono text-[11px]"
            value={days}
            onChange={(e) => setDays(Math.max(1, Number(e.target.value) || 1))}
          />
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
      <td className="px-3 py-2 text-[11px] text-muted-foreground font-mono">
        {item.isDefault ? 'Default' : formatDateTimeLocal(item.updatedAt)}
      </td>
      <td className="px-3 py-2 text-right">
        <Button
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={() => {
            if (mode === 'windowed') {
              onSave({ mode: 'windowed', retentionDays: days });
            } else {
              onSave({ mode });
            }
          }}
        >
          適用
        </Button>
      </td>
    </tr>
  );
}
