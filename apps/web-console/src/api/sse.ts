import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';

export type SseConnectionState = 'live' | 'reconnecting' | 'disconnected';

export function useSseLiveSync(authenticated: boolean): SseConnectionState {
  const queryClient = useQueryClient();
  const [status, setStatus] = React.useState<SseConnectionState>('disconnected');

  React.useEffect(() => {
    if (!authenticated || typeof EventSource === 'undefined') {
      setStatus('disconnected');
      return;
    }

    setStatus('reconnecting');
    const es = new EventSource('/v2/stream', { withCredentials: true });

    const onOpen = () => {
      setStatus('live');
    };

    const onError = () => {
      if (es.readyState === EventSource.CLOSED) {
        setStatus('disconnected');
      } else {
        setStatus('reconnecting');
      }
    };

    const invalidateKeys = (keys: readonly string[]) => {
      for (const k of keys) {
        void queryClient.invalidateQueries({ queryKey: [k] });
      }
    };

    const onTopology = () => invalidateKeys(['topology']);
    const onOutbox = () => invalidateKeys(['outbox', 'audit-events', 'metrics', 'topology']);
    const onPoller = () => invalidateKeys(['pollers', 'topology', 'auth-providers']);
    const onExtension = () => invalidateKeys(['topology']);
    const onMetrics = () => invalidateKeys(['metrics', 'mcp-clients', 'topology']);
    const onConfig = () =>
      invalidateKeys([
        'config',
        'config-revisions',
        'routing-rules',
        'storage-policies',
        'topology',
        'webhooks',
        'auth-providers',
        'review-status',
        'review-config',
        'review-crawl-policy',
        'review-cursors',
        'review-batches',
      ]);
    const onReview = () =>
      invalidateKeys([
        'review-status',
        'review-config',
        'review-cursors',
        'review-batches',
        'audit-events',
        'topology',
      ]);

    es.addEventListener('open', onOpen);
    es.addEventListener('error', onError);
    es.addEventListener('topology', onTopology);
    es.addEventListener('outbox', onOutbox);
    es.addEventListener('poller', onPoller);
    es.addEventListener('extension', onExtension);
    es.addEventListener('metrics', onMetrics);
    es.addEventListener('config', onConfig);
    es.addEventListener('review', onReview);

    return () => {
      es.removeEventListener('open', onOpen);
      es.removeEventListener('error', onError);
      es.removeEventListener('topology', onTopology);
      es.removeEventListener('outbox', onOutbox);
      es.removeEventListener('poller', onPoller);
      es.removeEventListener('extension', onExtension);
      es.removeEventListener('metrics', onMetrics);
      es.removeEventListener('config', onConfig);
      es.removeEventListener('review', onReview);
      es.close();
      setStatus('disconnected');
    };
  }, [authenticated, queryClient]);

  return status;
}
