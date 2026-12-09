import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const SESSION_COOKIE_NAME = 'osb_session';
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TICKET_TTL_MS = 60 * 1000;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function timingSafeCompareStrings(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function verifyBearerHeader(
  authHeader: string | undefined,
  expectedToken: string,
): 'ok' | 'missing' | 'invalid' {
  if (!authHeader || authHeader.trim().length === 0) {
    return 'missing';
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return 'invalid';
  }
  return timingSafeCompareStrings(match[1].trim(), expectedToken) ? 'ok' : 'invalid';
}

export function parseCookieHeader(cookieHeader: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) {
      out.set(name, val);
    }
  }
  return out;
}

/**
 * Validates the HTTP `Host` header against loopback-only hostnames (`127.0.0.1`, `localhost`, `[::1]`)
 * and optional bound port to block DNS Rebinding attacks.
 */
export function isAllowedLoopbackHostHeader(
  hostHeader: string | undefined,
  expectedPort?: number,
): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') {
    return false;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;

  let hostname: string;
  let portStr: string | undefined;

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 0) return false;
    hostname = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false;
      portStr = rest.slice(1);
    }
  } else {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx >= 0) {
      hostname = trimmed.slice(0, colonIdx);
      portStr = trimmed.slice(colonIdx + 1);
    } else {
      hostname = trimmed;
    }
  }

  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') {
    return false;
  }

  if (portStr !== undefined) {
    if (!/^\d+$/.test(portStr)) return false;
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) return false;
    if (expectedPort !== undefined && expectedPort > 0 && portNum !== expectedPort) {
      return false;
    }
  } else if (expectedPort !== undefined && expectedPort > 0 && expectedPort !== 80) {
    return false;
  }

  return true;
}

/**
 * Checks whether a browser `Origin` header is an allowed `chrome-extension://<id>` origin.
 * When `allowAnyWhenEmpty` is true and `allowedExtensionIds` is empty, any syntactically valid
 * Chrome extension ID is accepted (used for Bearer-authenticated local extension requests).
 */
export function isAllowedExtensionOrigin(
  originHeader: string | undefined,
  allowedExtensionIds: readonly string[] = [],
  allowAnyWhenEmpty = false,
): boolean {
  if (!originHeader || typeof originHeader !== 'string') {
    return false;
  }
  const raw = originHeader.trim();
  if (!raw || raw === 'null') {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'chrome-extension:') {
    return false;
  }
  const extId = parsed.hostname.toLowerCase();
  if (!/^[a-z0-9_-]{16,64}$/.test(extId)) {
    return false;
  }
  if (allowedExtensionIds.length === 0) {
    return allowAnyWhenEmpty;
  }
  return allowedExtensionIds.some((id) => id.trim().toLowerCase() === extId);
}

/**
 * Checks whether a browser `Origin` header is an allowed loopback UI origin or configured `chrome-extension://` ID.
 */
export function isAllowedLocalOrigin(
  originHeader: string | undefined,
  expectedPort?: number,
  allowedExtensionIds: readonly string[] = [],
): boolean {
  if (!originHeader || typeof originHeader !== 'string') {
    return false;
  }
  const raw = originHeader.trim();
  if (!raw || raw === 'null') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  if (parsed.protocol === 'chrome-extension:') {
    return isAllowedExtensionOrigin(raw, allowedExtensionIds, false);
  }

  if (parsed.protocol !== 'http:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return false;
  }

  const originPort = parsed.port ? Number(parsed.port) : 80;
  if (expectedPort !== undefined && expectedPort > 0 && originPort !== expectedPort) {
    return false;
  }

  return true;
}

interface SessionEntry {
  sessionId: string;
  method: 'token' | 'ticket';
  createdAtMs: number;
  expiresAtMs: number;
}

interface TicketEntry {
  ticket: string;
  expiresAtMs: number;
}

export interface LocalWebSecurityOptions {
  bridgeToken: string;
  getPort: () => number;
  allowedExtensionIds?: readonly string[];
  sessionTtlMs?: number;
  ticketTtlMs?: number;
  nowMs?: () => number;
}

export type AuthIdentity =
  | { authenticated: true; method: 'bearer' }
  | { authenticated: true; method: 'session'; sessionId: string; expiresAt: string }
  | { authenticated: false; method: 'none'; invalidBearer?: boolean };

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Local Web Security Middleware providing:
 * 1. Host header allowlist (blocks DNS Rebinding)
 * 2. CSRF / Origin & Sec-Fetch-Site validation on mutating requests (no wildcard CORS)
 * 3. Bearer token + HttpOnly SameSite=Strict session cookie + one-time CLI ticket authentication
 */
export class LocalWebSecurityMiddleware {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly tickets = new Map<string, TicketEntry>();
  private readonly sessionTtlMs: number;
  private readonly ticketTtlMs: number;
  private readonly nowMsFn: () => number;

  constructor(private readonly options: LocalWebSecurityOptions) {
    this.sessionTtlMs = Math.max(60_000, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS);
    this.ticketTtlMs = Math.max(5_000, options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS);
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  validateHost(req: IncomingMessage): boolean {
    const port = this.options.getPort();
    return isAllowedLoopbackHostHeader(req.headers.host, port > 0 ? port : undefined);
  }

  issueOneTimeTicket(ttlMs = this.ticketTtlMs): { ticket: string; expiresAt: string } {
    const now = this.nowMsFn();
    this.pruneExpired(now);
    const ticket = `osbt_${randomBytes(24).toString('base64url')}`;
    const expiresAtMs = now + Math.max(1_000, ttlMs);
    this.tickets.set(ticket, { ticket, expiresAtMs });
    return {
      ticket,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  authenticateRequest(req: IncomingMessage): AuthIdentity {
    const now = this.nowMsFn();
    this.pruneExpired(now);

    const bearerStatus = verifyBearerHeader(req.headers.authorization, this.options.bridgeToken);
    if (bearerStatus === 'ok') {
      return { authenticated: true, method: 'bearer' };
    }

    const rawXBridgeToken = req.headers['x-bridge-token'];
    const xBridgeToken = typeof rawXBridgeToken === 'string' ? rawXBridgeToken.trim() : '';
    const xTokenValid =
      xBridgeToken.length > 0 && timingSafeCompareStrings(xBridgeToken, this.options.bridgeToken);
    if (xTokenValid) {
      return { authenticated: true, method: 'bearer' };
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const rawSessionId = cookies.get(SESSION_COOKIE_NAME);
    if (rawSessionId) {
      const entry = this.sessions.get(rawSessionId);
      if (entry && entry.expiresAtMs > now) {
        return {
          authenticated: true,
          method: 'session',
          sessionId: entry.sessionId,
          expiresAt: new Date(entry.expiresAtMs).toISOString(),
        };
      }
      if (entry) {
        this.sessions.delete(rawSessionId);
      }
    }

    return {
      authenticated: false,
      method: 'none',
      ...(bearerStatus === 'invalid' || (xBridgeToken.length > 0 && !xTokenValid)
        ? { invalidBearer: true }
        : {}),
    };
  }

  getExtensionCorsHeaders(req: IncomingMessage): Record<string, string> {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
    if (!originHeader) return {};
    const allowedExt = this.options.allowedExtensionIds ?? [];
    if (!isAllowedExtensionOrigin(originHeader, allowedExt, true)) {
      return {};
    }
    return {
      'access-control-allow-origin': originHeader,
      vary: 'Origin',
    };
  }

  getCorsPreflightHeaders(req: IncomingMessage): Record<string, string> {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
    const base: Record<string, string> = { 'cache-control': 'no-store' };
    if (!originHeader) return base;
    const port = this.options.getPort();
    const expectedPort = port > 0 ? port : undefined;
    const allowedExt = this.options.allowedExtensionIds ?? [];
    const allowed =
      isAllowedLocalOrigin(originHeader, expectedPort, allowedExt) ||
      isAllowedExtensionOrigin(originHeader, allowedExt, true);
    if (!allowed) {
      return base;
    }
    return {
      ...base,
      'access-control-allow-origin': originHeader,
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type, X-Bridge-Token',
      'access-control-max-age': '600',
      vary: 'Origin',
    };
  }

  validateCsrf(
    req: IncomingMessage,
    auth: AuthIdentity,
    opts: { allowAnonymousSameOrigin?: boolean } = {},
  ): { ok: true } | { ok: false; status: number; error: string } {
    const method = (req.method ?? 'GET').toUpperCase();
    if (!MUTATING_METHODS.has(method)) {
      return { ok: true };
    }

    const port = this.options.getPort();
    const expectedPort = port > 0 ? port : undefined;
    const allowedExt = this.options.allowedExtensionIds ?? [];
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const secFetchSiteRaw = req.headers['sec-fetch-site'];
    const secFetchSite = typeof secFetchSiteRaw === 'string' ? secFetchSiteRaw.trim().toLowerCase() : undefined;

    if (auth.authenticated && auth.method === 'bearer') {
      // API clients using Bearer token do not need an Origin header,
      // but if a browser Origin header IS sent, it must be an allowed local or chrome-extension origin.
      const isAllowedExtOrigin = isAllowedExtensionOrigin(originHeader, allowedExt, true);
      if (
        originHeader !== undefined &&
        !isAllowedExtOrigin &&
        !isAllowedLocalOrigin(originHeader, expectedPort, allowedExt)
      ) {
        return { ok: false, status: 403, error: 'csrf_origin_rejected' };
      }
      if (
        !isAllowedExtOrigin &&
        secFetchSite &&
        secFetchSite !== 'same-origin' &&
        secFetchSite !== 'same-site' &&
        secFetchSite !== 'none'
      ) {
        return { ok: false, status: 403, error: 'csrf_cross_site_rejected' };
      }
      return { ok: true };
    }

    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'same-site' && secFetchSite !== 'none') {
      return { ok: false, status: 403, error: 'csrf_cross_site_rejected' };
    }

    if (auth.authenticated && auth.method === 'session') {
      if (!isAllowedLocalOrigin(originHeader, expectedPort, allowedExt)) {
        return { ok: false, status: 403, error: 'csrf_origin_rejected' };
      }
      return { ok: true };
    }

    if (opts.allowAnonymousSameOrigin) {
      // Used on POST /v2/auth/session & POST /v2/auth/logout before session exists:
      // if Origin is supplied by a browser, it MUST match local origin.
      if (originHeader !== undefined && !isAllowedLocalOrigin(originHeader, expectedPort, allowedExt)) {
        return { ok: false, status: 403, error: 'csrf_origin_rejected' };
      }
      return { ok: true };
    }

    return { ok: false, status: 401, error: 'unauthorized' };
  }

  createSessionFromCredentials(body: {
    token?: unknown;
    ticket?: unknown;
  }): { ok: true; sessionId: string; method: 'token' | 'ticket'; expiresAt: string; cookieHeader: string } | { ok: false } {
    const now = this.nowMsFn();
    this.pruneExpired(now);

    let authMethod: 'token' | 'ticket' | null = null;

    if (typeof body.token === 'string' && body.token.trim().length > 0) {
      if (timingSafeCompareStrings(body.token.trim(), this.options.bridgeToken)) {
        authMethod = 'token';
      }
    } else if (typeof body.ticket === 'string' && body.ticket.trim().length > 0) {
      const candidateTicket = body.ticket.trim();
      const ticketEntry = this.tickets.get(candidateTicket);
      if (ticketEntry) {
        this.tickets.delete(candidateTicket); // single-use
        if (ticketEntry.expiresAtMs > now) {
          authMethod = 'ticket';
        }
      }
    }

    if (!authMethod) {
      return { ok: false };
    }

    const sessionId = randomBytes(32).toString('base64url');
    const expiresAtMs = now + this.sessionTtlMs;
    this.sessions.set(sessionId, {
      sessionId,
      method: authMethod,
      createdAtMs: now,
      expiresAtMs,
    });

    const maxAgeSec = Math.floor(this.sessionTtlMs / 1000);
    const cookieHeader = `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;

    return {
      ok: true,
      sessionId,
      method: authMethod,
      expiresAt: new Date(expiresAtMs).toISOString(),
      cookieHeader,
    };
  }

  logout(req: IncomingMessage, res: ServerResponse): void {
    const cookies = parseCookieHeader(req.headers.cookie);
    const sessionId = cookies.get(SESSION_COOKIE_NAME);
    if (sessionId) {
      this.sessions.delete(sessionId);
    }
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    );
  }

  private pruneExpired(now: number): void {
    for (const [k, s] of this.sessions.entries()) {
      if (s.expiresAtMs <= now) {
        this.sessions.delete(k);
      }
    }
    for (const [k, t] of this.tickets.entries()) {
      if (t.expiresAtMs <= now) {
        this.tickets.delete(k);
      }
    }
  }
}
