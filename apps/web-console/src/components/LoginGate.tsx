import * as React from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { api, ApiError } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

interface LoginGateProps {
  exchangingTicket: boolean;
  ticketError: string | null;
  onAuthenticated: () => void;
}

export function LoginGate({ exchangingTicket, ticketError, onAuthenticated }: LoginGateProps) {
  const [token, setToken] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(ticketError);

  React.useEffect(() => {
    setError(ticketError);
  }, [ticketError]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError('BRIDGE_TOKEN を入力してください');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.loginWithToken(trimmed);
      setToken('');
      onAuthenticated();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError('トークンが一致しません。BRIDGE_TOKEN を確認してください。');
      } else {
        setError(err instanceof Error ? err.message : '認証に失敗しました');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-dvh overflow-x-clip flex items-center justify-center bg-background p-4 pt-[calc(1rem+env(safe-area-inset-top))] pb-[calc(1rem+env(safe-area-inset-bottom))]">
      <Card className="w-full max-w-md shadow-md">
        <CardHeader className="space-y-3">
          <div className="flex items-center gap-3">
            <img
              src="/logo.svg"
              alt="Orca Social Bridge"
              width={48}
              height={48}
              className="h-12 w-12 rounded-xl shadow-xs shrink-0"
            />
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-1.5 text-primary">
                <ShieldCheck className="h-4 w-4 shrink-0" />
                <span className="text-[11px] font-semibold uppercase tracking-wider truncate">
                  Local Control Plane
                </span>
              </div>
              <CardTitle className="text-lg leading-tight">Orca Social Bridge Console</CardTitle>
            </div>
          </div>
          <CardDescription>
            管理コンソールにアクセスするにはローカルセッション認証が必要です（HttpOnly; SameSite=Strict Cookie）。
          </CardDescription>
        </CardHeader>
        <CardContent>
          {exchangingTicket ? (
            <div className="rounded-md border border-border bg-muted/50 p-4 text-center text-xs text-muted-foreground">
              ワンタイムチケットを検証しています...
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-3.5">
              <div className="space-y-1.5">
                <label htmlFor="bridge-token-input" className="text-xs font-medium flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                  BRIDGE_TOKEN
                </label>
                <Input
                  id="bridge-token-input"
                  type="password"
                  autoComplete="current-password"
                  placeholder="Enter BRIDGE_TOKEN"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  disabled={submitting}
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-300 break-words"
                >
                  {error}
                </div>
              )}

              <Button type="submit" className="w-full min-h-11 md:min-h-9" disabled={submitting}>
                {submitting ? '認証中...' : 'セッションを開始する'}
              </Button>

              <p className="text-[11px] text-muted-foreground leading-relaxed">
                CLI からワンタイムチケット付き URL で開く場合は{' '}
                <code className="rounded bg-muted px-1 py-0.5 font-mono">pnpm ui</code> を実行してください。
              </p>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
