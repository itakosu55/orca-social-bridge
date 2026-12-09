import * as React from 'react';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { LogOut, Moon, Radio, Sun } from 'lucide-react';
import { api } from '@/api/client';
import { useSseLiveSync, type SseConnectionState } from '@/api/sse';
import { LoginGate } from '@/components/LoginGate';
import { ConfigAuthScreen } from '@/components/screens/ConfigAuthScreen';
import { MetricsAuditScreen } from '@/components/screens/MetricsAuditScreen';
import { RoutingScreen } from '@/components/screens/RoutingScreen';
import { TopologyScreen, type ConsoleTabId } from '@/components/screens/TopologyScreen';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToastProvider } from '@/components/ui/toast';
import { TooltipProvider } from '@/components/ui/tooltip';

const TAB_ROUTES: Record<ConsoleTabId, string> = {
  topology: '/',
  routing: '/routing',
  config: '/config',
  metrics: '/metrics',
};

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
    <Badge variant={variant} data-testid="sse-status-badge">
      <Radio className="h-3 w-3" />
      SSE: {label}
    </Badge>
  );
}

export function ConsoleAppRoot() {
  const queryClient = useQueryClient();
  const [exchangingTicket, setExchangingTicket] = React.useState(false);
  const [ticketError, setTicketError] = React.useState<string | null>(null);
  const [authenticated, setAuthenticated] = React.useState<boolean | null>(null);
  const [activeTab, setActiveTab] = React.useState<ConsoleTabId>(resolveInitialTabFromPath);
  const [darkMode, setDarkMode] = React.useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  });

  React.useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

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
        } catch (err) {
          if (!cancelled) {
            setAuthenticated(false);
            setTicketError(
              err instanceof Error
                ? `ワンタイムチケットの検証に失敗しました (${err.message})`
                : 'ワンタイムチケットの検証に失敗しました',
            );
          }
        } finally {
          if (!cancelled) setExchangingTicket(false);
        }
        return;
      }

      try {
        const res = await api.getAuthStatus();
        if (!cancelled) {
          setAuthenticated(res.authenticated);
        }
      } catch {
        if (!cancelled) {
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

  const handleLogout = async () => {
    try {
      await api.logout();
    } finally {
      setAuthenticated(false);
      queryClient.clear();
    }
  };

  if (authenticated === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background text-xs text-muted-foreground">
        セッションを確認しています...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginGate
        exchangingTicket={exchangingTicket}
        ticketError={ticketError}
        onAuthenticated={() => {
          setTicketError(null);
          setAuthenticated(true);
        }}
      />
    );
  }

  const cleInfo = providersQuery.data?.providers.cle;

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="sticky top-0 z-30 border-b border-border bg-card/95 backdrop-blur">
        <div className="mx-auto max-w-[1440px] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.2)]" />
            <span className="text-sm font-bold tracking-tight">Orca Social Bridge Control Plane</span>
            <span className="hidden sm:inline-block rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
              v2 Console
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SseStatusBadge status={sseStatus} />

            {cleInfo && (
              <Badge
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
              aria-label="Toggle dark mode"
              onClick={() => setDarkMode((d) => !d)}
            >
              {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>

            <Button size="sm" variant="outline" onClick={handleLogout}>
              <LogOut className="h-3.5 w-3.5" />
              ログアウト
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] px-4 py-4">
        <Tabs value={activeTab} onValueChange={(v) => navigateTab(v as ConsoleTabId)}>
          <TabsList className="mb-3">
            <TabsTrigger value="topology">1. トポロジ & 接続状況</TabsTrigger>
            <TabsTrigger value="routing">2. スマートルーティング & Webhook</TabsTrigger>
            <TabsTrigger value="config">3. 設定・認証一元管理</TabsTrigger>
            <TabsTrigger value="metrics">4. 統計・監査ログ</TabsTrigger>
          </TabsList>

          <TabsContent value="topology">
            <TopologyScreen onNavigateTab={navigateTab} />
          </TabsContent>
          <TabsContent value="routing">
            <RoutingScreen />
          </TabsContent>
          <TabsContent value="config">
            <ConfigAuthScreen />
          </TabsContent>
          <TabsContent value="metrics">
            <MetricsAuditScreen />
          </TabsContent>
        </Tabs>
      </main>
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
