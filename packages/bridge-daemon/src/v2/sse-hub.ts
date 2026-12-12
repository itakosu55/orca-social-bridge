import type { IncomingMessage, ServerResponse } from 'node:http';

export type V2StreamEventType =
  | 'topology'
  | 'outbox'
  | 'poller'
  | 'extension'
  | 'metrics'
  | 'config'
  | 'review';

/**
 * Manages Server-Sent Events (SSE) clients on `GET /v2/stream` with periodic heartbeats
 * and clean shutdown support.
 */
export class SseBroadcastHub {
  private readonly clients = new Set<ServerResponse>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private eventSeq = 0;

  constructor(private readonly heartbeatIntervalMs = 15_000) {}

  start(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendComment('heartbeat');
    }, Math.max(1_000, this.heartbeatIntervalMs));
    this.heartbeatTimer.unref?.();
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const res of [...this.clients]) {
      try {
        res.end();
      } catch {
        // Ignore close error
      }
      this.clients.delete(res);
    }
  }

  attachClient(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    this.clients.add(res);

    const cleanup = () => {
      this.clients.delete(res);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
  }

  broadcast(eventType: V2StreamEventType, payload: unknown): void {
    if (this.clients.size === 0) return;
    this.eventSeq += 1;
    const frame = `id: ${this.eventSeq}\nevent: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...this.clients]) {
      try {
        if (!res.writableEnded) {
          res.write(frame);
        } else {
          this.clients.delete(res);
        }
      } catch {
        this.clients.delete(res);
      }
    }
  }

  sendComment(comment: string): void {
    if (this.clients.size === 0) return;
    const frame = `: ${comment}\n\n`;
    for (const res of [...this.clients]) {
      try {
        if (!res.writableEnded) {
          res.write(frame);
        } else {
          this.clients.delete(res);
        }
      } catch {
        this.clients.delete(res);
      }
    }
  }

  getClientCount(): number {
    return this.clients.size;
  }
}
