import * as React from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BarChart3,
  ExternalLink,
  Fingerprint,
  GitBranch,
  LogOut,
  Moon,
  Network,
  Radio,
  RefreshCw,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import { api } from '@/api/client';
import { useSseLiveSync, type SseConnectionState } from '@/api/sse';
import type { AuthStatusResponse } from '@/api/types';
import { LoginGate } from '@/components/LoginGate';
import { ConfigAuthScreen } from '@/components/screens/ConfigAuthScreen';
import { MetricsAuditScreen } from '@/components/screens/MetricsAuditScreen';
import { RoutingScreen } from '@/components/screens/RoutingScreen';
import { TopologyScreen, type ConsoleTabId } from '@/components/screens/TopologyScreen';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToastProvider, useToast } from '@/components/ui/toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const TAB_ROUTES: Record<ConsoleTabId, string> = {
  topology: '/',
  routing: '/routing',
  config: '/config',
  metrics: '/metrics',
};

const MOBILE_NAV_ITEMS: Array<{
  id: ConsoleTabId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'topology', label: 'トポロジ', icon: Network },
  { id: 'routing', label: 'ルーティング', icon: GitBranch },
  { id: 'config', label: '設定', icon: SlidersHorizontal },
  { id: 'metrics', label: '統計・監査', icon: BarChart3 },
];

function resolveInitialTabFromPath(): ConsoleTabId {
  if (typeof window === 'undefined') return 'topology';
  const viewParam = new URLSearchParams(window.location.search).get('view')?.trim();
  if (viewParam === 'routing' || viewParam === 'config' || viewParam === 'metrics' || viewParam === 'topology') {
    return viewParam;
  }
  const path = window.location.pathname;
  if (path.startsWith('/routing')) return 'routing';
  if (path.startsWith('/config')) return 'config';
  if (path.startsWith('/metrics')) return 'metrics';
  return 'topology';
}

function SseStatusBadge({ status }: { status: SseConnectionState }) {
  const variant = status === 'live' ? 'ok' : status === 'reconnecting' ? 'warn' : 'err';
  const label = status === 'live' ? 'Live' : status === 'reconnecting' ? 'Reconnecting' : 'Disconnected';
  return (
    <Badge variant={variant} data-testid="sse-status-badge" className="shrink-0">
      <Radio className="h-3 w-3 shrink-0" />
      <span className="hidden sm:inline">SSE: </span>
      <span>{label}</span>
    </Badge>
  );
}

function getPasskeyDismissStorageKey(authStatus: AuthStatusResponse | null): string | null {
  if (!authStatus || authStatus.passkeySupportedHost === undefined) return null;
  if (authStatus.passkeySupportedHost && authStatus.rpId) {
    return `orca_passkey_prompt_dismissed_${authStatus.rpId}`;
  }
  if (!authStatus.passkeySupportedHost && authStatus.suggestedLocalUrl) {
    return 'orca_passkey_prompt_dismissed_local_ip';
  }
  return null;
}

function readDismissedFlag(key: string | null): boolean {
  if (!key || typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function ConsoleAppRoot() {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [exchangingTicket, setExchangingTicket] = React.useState(false);
  const [ticketError, setTicketError] = React.useState<string | null>(null);
  const [authenticated, setAuthenticated] = React.useState<boolean | null>(null);
  const [authStatus, setAuthStatus] = React.useState<AuthStatusResponse | null>(null);
  const [passkeyCreating, setPasskeyCreating] = React.useState(false);
  const [localhostHopping, setLocalhostHopping] = React.useState(false);
  const [bannerDismissed, setBannerDismissed] = React.useState(false);
  const [activeTab, setActiveTab] = React.useState<ConsoleTabId>(resolveInitialTabFromPath);
  const [refreshing, setRefreshing] = React.useState(false);
  const [darkMode, setDarkMode] = React.useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  });

  React.useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  const refreshAuthStatus = React.useCallback(async () => {
    try {
      const res = await api.getAuthStatus();
      setAuthStatus(res);
      setAuthenticated(res.authenticated);
      return res;
    } catch {
      return null;
    }
  }, []);

  const dismissKey = getPasskeyDismissStorageKey(authStatus);
  React.useEffect(() => {
    setBannerDismissed(readDismissedFlag(dismissKey));
  }, [dismissKey]);

  // Bootstrap authentication & handle ?ticket=... one-time ticket exchange
  React.useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      const params = new URLSearchParams(window.location.search);
      const ticket = params.get('ticket');
      if (ticket) {
        setExchangingTicket(true);
        // Strip ?ticket=... immediately so it doesn't linger in browser history/referer
        const cleanUrl = `${window.location.pathname}${window.location.hash}`;
        window.history.replaceState({}, '', cleanUrl || '/');
        try {
          const res = await api.exchangeTicket(ticket);
          if (!cancelled) {
            setAuthenticated(res.authenticated);
            setTicketError(null);
          }
          try {
            const fullStatus = await api.getAuthStatus();
            if (!cancelled) {
              setAuthStatus(fullStatus);
              setAuthenticated(fullStatus.authenticated);
            }
          } catch {
            if (!cancelled) {
              setAuthStatus(res);
            }
          }
        } catch (err) {
          if (!cancelled) {
            setAuthenticated(false);
            setTicketError(
              err instanceof Error
                ? `ワンタイムチケットの検証に失敗しました (${err.message})`
                : 'ワンタイムチケットの検証に失敗しました',
            );
            try {
              const status = await api.getAuthStatus();
              if (!cancelled) setAuthStatus(status);
            } catch {
              // ignore
            }
          }
        } finally {
          if (!cancelled) setExchangingTicket(false);
        }
        return;
      }

      try {
        const res = await api.getAuthStatus();
        if (!cancelled) {
          setAuthStatus(res);
          setAuthenticated(res.authenticated);
        }
      } catch {
        if (!cancelled) {
          setAuthStatus(null);
          setAuthenticated(false);
        }
      }
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync browser back/forward navigation with tabs
  React.useEffect(() => {
    const onPop = () => setActiveTab(resolveInitialTabFromPath());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigateTab = (tab: ConsoleTabId) => {
    setActiveTab(tab);
    const targetPath = TAB_ROUTES[tab];
    if (typeof window !== 'undefined' && window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
  };

  const sseStatus = useSseLiveSync(authenticated === true);

  const providersQuery = useQuery({
    queryKey: ['auth-providers'],
    queryFn: () => api.getAuthProviders(),
    enabled: authenticated === true,
    refetchInterval: 60_000,
  });

  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      await Promise.all([queryClient.invalidateQueries(), refreshAuthStatus()]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } finally {
      setAuthenticated(false);
      queryClient.clear();
      await refreshAuthStatus();
    }
  };

  const handleDismissPasskeyBanner = () => {
    if (dismissKey && typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(dismissKey, '1');
      } catch {
        // ignore storage failure
      }
    }
    setBannerDismissed(true);
  };

  const handleCreatePasskeyFromBanner = async () => {
    setPasskeyCreating(true);
    try {
      const { challengeId, options } = await api.getPasskeyRegisterOptions();
      const attestation = await startRegistration({ optionsJSON: options });
      const res = await api.verifyPasskeyRegister(challengeId, attestation);
      await Promise.all([
        refreshAuthStatus(),
        queryClient.invalidateQueries({ queryKey: ['passkeys'] }),
      ]);
      pushToast({
        title: `パスキー「${res.passkey.label}」を登録しました`,
        description: '7日後のセッション期限切れ時も生体認証 1 タップで復帰できます。',
        tone: 'success',
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
        pushToast({
          title: 'パスキーの作成がキャンセルされました',
          tone: 'info',
        });
      } else {
        pushToast({
          title: 'パスキーの登録に失敗しました',
          description: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    } finally {
      setPasskeyCreating(false);
    }
  };

  const handleOpenLocalhostForPasskey = async () => {
    setLocalhostHopping(true);
    try {
      const res = await api.issueLocalhostTicket();
      window.location.href = res.url;
    } catch (err) {
      pushToast({
        title: 'localhost への切り替えに失敗しました',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
      setLocalhostHopping(false);
    }
  };

  if (authenticated === null) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-background text-xs text-muted-foreground">
        セッションを確認しています...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginGate
        exchangingTicket={exchangingTicket}
        ticketError={ticketError}
        authStatus={authStatus}
        onAuthenticated={() => {
          setTicketError(null);
          setAuthenticated(true);
          void refreshAuthStatus();
        }}
      />
    );
  }

  const cleInfo = providersQuery.data?.providers.cle;
  const showPasskeyRegisterBanner =
    !bannerDismissed &&
    authStatus?.passkeySupportedHost === true &&
    (authStatus.passkeyCountForHost ?? 0) === 0;
  const showLocalhostSwitchBanner =
    !bannerDismissed &&
    authStatus?.passkeySupportedHost === false &&
    Boolean(authStatus?.suggestedLocalUrl);

  return (
    <div className="min-h-dvh overflow-x-clip bg-background text-foreground">
      <header className="sticky top-0 z-30 border-b border-border bg-card/95 backdrop-blur pt-[env(safe-area-inset-top)]">
        <div className="mx-auto max-w-[1440px] px-3 sm:px-4 py-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <img
              src="/logo.svg"
              alt=""
              width={32}
              height={32}
              className="h-7 w-7 sm:h-8 sm:w-8 rounded-lg shrink-0"
            />
            <span className="truncate text-sm font-bold tracking-tight">
              <span className="sm:hidden">Social Bridge</span>
              <span className="hidden sm:inline">Orca Social Bridge Control Plane</span>
            </span>
            <span className="hidden lg:inline-block rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground shrink-0">
              v2 Console
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <SseStatusBadge status={sseStatus} />

            {cleInfo && (
              <Badge
                className="hidden sm:inline-flex"
                variant={
                  cleInfo.authState !== 'ok'
                    ? 'err'
                    : (cleInfo.mfaRemainingDaysEstimate ?? 30) <= 7
                      ? 'warn'
                      : 'ok'
                }
              >
                CLE MFA:{' '}
                {cleInfo.mfaRemainingDaysEstimate !== null
                  ? `残 ${cleInfo.mfaRemainingDaysEstimate} 日`
                  : cleInfo.authState}
              </Badge>
            )}

            <Button
              size="icon"
              variant="outline"
              aria-label="データを更新"
              onClick={() => void handleRefreshAll()}
              disabled={refreshing}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            </Button>

            <Button
              size="icon"
              variant="outline"
              aria-label="Toggle dark mode"
              onClick={() => setDarkMode((d) => !d)}
            >
              {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>

            <Button
              size="sm"
              variant="outline"
              aria-label="ログアウト"
              className="h-10 min-w-10 px-2.5 sm:h-8 md:h-7 sm:px-2.5"
              onClick={handleLogout}
            >
              <LogOut className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">ログアウト</span>
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] px-3 sm:px-4 py-3 sm:py-4 pb-24 md:pb-8 min-w-0">
        {showPasskeyRegisterBanner && (
          <div
            data-testid="passkey-setup-banner"
            className="mb-3 rounded-lg border border-primary/30 bg-primary/5 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
          >
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <Fingerprint className="h-4 w-4 text-primary shrink-0 mt-0.5 sm:mt-0" />
              <p className="text-xs text-foreground leading-relaxed">
                パスキーを作成すると、7日後のセッション期限切れ時も生体認証 1 タップで安全にログイン復帰できます
                {authStatus?.rpId ? `（${authStatus.rpId}）` : ''}。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                data-testid="banner-create-passkey-btn"
                disabled={passkeyCreating}
                onClick={() => void handleCreatePasskeyFromBanner()}
              >
                <Fingerprint className="h-3.5 w-3.5" />
                {passkeyCreating ? '作成中...' : 'パスキーを作成'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="banner-dismiss-passkey-btn"
                onClick={handleDismissPasskeyBanner}
              >
                あとで
              </Button>
            </div>
          </div>
        )}

        {showLocalhostSwitchBanner && (
          <div
            data-testid="passkey-localhost-banner"
            className="mb-3 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
          >
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <Fingerprint className="h-4 w-4 text-primary shrink-0 mt-0.5 sm:mt-0" />
              <p className="text-xs text-foreground leading-relaxed">
                <code className="font-mono">127.0.0.1</code> ではブラウザ仕様上パスキーを使用できません。
                <code className="font-mono mx-1">localhost</code> へ切り替えると 7日後の生体認証復帰を設定できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                data-testid="banner-switch-localhost-btn"
                disabled={localhostHopping}
                onClick={() => void handleOpenLocalhostForPasskey()}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {localhostHopping ? '切り替え中...' : 'localhost で開いてパスキーを設定'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={handleDismissPasskeyBanner}
              >
                あとで
              </Button>
            </div>
          </div>
        )}

        <Tabs value={activeTab} onValueChange={(v) => navigateTab(v as ConsoleTabId)}>
          <TabsList className="hidden md:inline-flex mb-3">
            <TabsTrigger value="topology">1. トポロジ & 接続状況</TabsTrigger>
            <TabsTrigger value="routing">2. スマートルーティング & Webhook</TabsTrigger>
            <TabsTrigger value="config">3. 設定・認証一元管理</TabsTrigger>
            <TabsTrigger value="metrics">4. 統計・監査ログ</TabsTrigger>
          </TabsList>

          <TabsContent value="topology" className="mt-0 md:mt-3 min-w-0">
            <TopologyScreen onNavigateTab={navigateTab} />
          </TabsContent>
          <TabsContent value="routing" className="mt-0 md:mt-3 min-w-0">
            <RoutingScreen />
          </TabsContent>
          <TabsContent value="config" className="mt-0 md:mt-3 min-w-0">
            <ConfigAuthScreen
              authStatus={authStatus}
              onAuthStatusChange={() => {
                void refreshAuthStatus();
              }}
            />
          </TabsContent>
          <TabsContent value="metrics" className="mt-0 md:mt-3 min-w-0">
            <MetricsAuditScreen />
          </TabsContent>
        </Tabs>
      </main>

      <nav
        aria-label="モバイルナビゲーション"
        data-testid="mobile-bottom-nav"
        className="md:hidden fixed inset-x-0 bottom-0 z-40 border-t border-border/80 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/85 pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-4">
          {MOBILE_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`mobile-nav-${item.id}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => navigateTab(item.id)}
                className={cn(
                  'min-h-14 flex flex-col items-center justify-center gap-1 px-1 py-1.5 text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'text-primary font-semibold'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span
                  className={cn(
                    'flex h-6 w-11 items-center justify-center rounded-full transition-colors',
                    active && 'bg-primary/15 text-primary',
                  )}
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="truncate max-w-full">{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

export function createConsoleQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        staleTime: 5_000,
      },
    },
  });
}

export function App() {
  const [queryClient] = React.useState(createConsoleQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ToastProvider>
          <ConsoleAppRoot />
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
