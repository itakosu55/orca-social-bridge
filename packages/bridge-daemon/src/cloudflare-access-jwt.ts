import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { ConfigError } from './config.js';

export interface CloudflareAccessJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
  kty: string;
}

export interface CloudflareAccessJwks {
  keys: CloudflareAccessJwk[];
}

export interface CloudflareAccessClaims {
  sub?: string;
  email: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
}

export type VerifyCloudflareAccessJwtResult =
  | { ok: true; claims: CloudflareAccessClaims }
  | { ok: false; error: string };

export interface CloudflareAccessJwtVerifierOptions {
  /** Cloudflare Zero Trust team domain (e.g. `myteam.cloudflareaccess.com` or `https://myteam.cloudflareaccess.com`). */
  teamDomain: string;
  /** Cloudflare Access Application Audience (AUD) tag. */
  audience: string;
  /** Non-empty allowlist of authorized user emails. */
  allowedEmails: readonly string[];
  /** JWKS cache TTL in ms (default: 10 minutes). */
  jwksCacheTtlMs?: number;
  /** Minimum interval in ms between forced refreshes triggered by an unknown `kid` (default: 30 seconds). */
  unknownKidRefreshCooldownMs?: number;
  /** Clock skew tolerance in seconds for `exp` / `nbf` (default: 60 seconds). */
  clockSkewSec?: number;
  /** HTTP fetch timeout in ms for JWKS endpoint (default: 5000 ms). */
  requestTimeoutMs?: number;
  /** Optional custom fetch implementation (for testing). */
  fetch?: typeof fetch;
  /** Optional custom JWKS provider (for testing / DI). */
  jwksProvider?: () => Promise<CloudflareAccessJwks>;
  /** Optional clock provider in ms (for testing). */
  nowMs?: () => number;
}

const DEFAULT_JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_UNKNOWN_KID_COOLDOWN_MS = 30 * 1000;
const DEFAULT_CLOCK_SKEW_SEC = 60;
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Normalizes a Cloudflare Access team domain into an `https://<hostname>` issuer origin.
 */
export function normalizeCloudflareTeamIssuer(rawDomain: string): string {
  const trimmed = rawDomain.trim();
  if (!trimmed) {
    throw new ConfigError('REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN が未設定です');
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ConfigError(`REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN の形式が不正です: ${trimmed}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new ConfigError('REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN は https ドメインである必要があります');
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new ConfigError(`REMOTE_MCP_CF_ACCESS_TEAM_DOMAIN にパス・ポート・認証情報は指定できません: ${trimmed}`);
  }
  return `https://${parsed.hostname.toLowerCase()}`;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!segment || !BASE64URL_SEGMENT_RE.test(segment)) {
    return null;
  }
  try {
    const jsonText = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function decodeBase64UrlBytes(segment: string): Buffer | null {
  if (!segment || !BASE64URL_SEGMENT_RE.test(segment)) {
    return null;
  }
  try {
    const buf = Buffer.from(segment, 'base64url');
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Verifies Cloudflare Access `Cf-Access-Jwt-Assertion` tokens using Node built-in `node:crypto`
 * (`RS256` signature verification against cached team JWKS) with Fail-Closed semantics.
 */
export class CloudflareAccessJwtVerifier {
  private readonly expectedIssuer: string;
  private readonly certsUrl: string;
  private readonly expectedAudience: string;
  private readonly allowedEmails: ReadonlySet<string>;
  private readonly jwksCacheTtlMs: number;
  private readonly unknownKidRefreshCooldownMs: number;
  private readonly clockSkewSec: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly jwksProvider?: () => Promise<CloudflareAccessJwks>;
  private readonly nowMsFn: () => number;

  private cachedKeys = new Map<string, KeyObject>();
  private cachedAtMs: number | null = null;
  private lastForcedRefreshAtMs: number | null = null;
  private inFlightRefresh: Promise<Map<string, KeyObject>> | null = null;

  constructor(options: CloudflareAccessJwtVerifierOptions) {
    this.expectedIssuer = normalizeCloudflareTeamIssuer(options.teamDomain);
    this.certsUrl = `${this.expectedIssuer}/cdn-cgi/access/certs`;

    const aud = options.audience.trim();
    if (!aud) {
      throw new ConfigError('REMOTE_MCP_CF_ACCESS_AUD が未設定です');
    }
    this.expectedAudience = aud;

    const normalizedEmails = options.allowedEmails
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0);
    if (normalizedEmails.length === 0) {
      throw new ConfigError('REMOTE_MCP_ALLOWED_EMAILS は 1 件以上の許可メールアドレスが必要です');
    }
    this.allowedEmails = new Set(normalizedEmails);

    this.jwksCacheTtlMs = Math.max(1000, options.jwksCacheTtlMs ?? DEFAULT_JWKS_CACHE_TTL_MS);
    this.unknownKidRefreshCooldownMs = Math.max(
      0,
      options.unknownKidRefreshCooldownMs ?? DEFAULT_UNKNOWN_KID_COOLDOWN_MS,
    );
    this.clockSkewSec = Math.max(0, options.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC);
    this.requestTimeoutMs = Math.max(500, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.jwksProvider = options.jwksProvider;
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  getExpectedIssuer(): string {
    return this.expectedIssuer;
  }

  getCertsUrl(): string {
    return this.certsUrl;
  }

  async verifyToken(rawToken: string): Promise<VerifyCloudflareAccessJwtResult> {
    if (this.allowedEmails.size === 0) {
      return { ok: false, error: 'allowed_emails_empty' };
    }

    const token = rawToken.trim();
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return { ok: false, error: 'malformed_jwt' };
    }
    const [headerB64, payloadB64, signatureB64] = parts;

    const header = decodeBase64UrlJson(headerB64);
    if (!header) {
      return { ok: false, error: 'invalid_jwt_header' };
    }
    if (header.alg !== 'RS256') {
      return { ok: false, error: 'unsupported_jwt_alg' };
    }
    const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
    if (!kid) {
      return { ok: false, error: 'missing_jwt_kid' };
    }

    const payload = decodeBase64UrlJson(payloadB64);
    if (!payload) {
      return { ok: false, error: 'invalid_jwt_payload' };
    }

    const signatureBuf = decodeBase64UrlBytes(signatureB64);
    if (!signatureBuf) {
      return { ok: false, error: 'invalid_jwt_signature_encoding' };
    }

    let publicKey: KeyObject | undefined;
    try {
      publicKey = await this.resolveSigningKey(kid);
    } catch {
      return { ok: false, error: 'jwks_fetch_failed' };
    }

    if (!publicKey) {
      return { ok: false, error: 'unknown_jwt_kid' };
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    let signatureValid = false;
    try {
      signatureValid = verify('RSA-SHA256', signingInput, publicKey, signatureBuf);
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      return { ok: false, error: 'invalid_jwt_signature' };
    }

    const iss = typeof payload.iss === 'string' ? payload.iss.trim().replace(/\/+$/, '').toLowerCase() : '';
    if (iss !== this.expectedIssuer) {
      return { ok: false, error: 'invalid_jwt_issuer' };
    }

    const rawAud = payload.aud;
    const audMatches =
      typeof rawAud === 'string'
        ? rawAud === this.expectedAudience
        : Array.isArray(rawAud) && rawAud.some((entry) => entry === this.expectedAudience);
    if (!audMatches) {
      return { ok: false, error: 'invalid_jwt_audience' };
    }

    const nowSec = Math.floor(this.nowMsFn() / 1000);
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { ok: false, error: 'missing_jwt_exp' };
    }
    if (nowSec >= payload.exp + this.clockSkewSec) {
      return { ok: false, error: 'jwt_expired' };
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
        return { ok: false, error: 'invalid_jwt_nbf' };
      }
      if (nowSec + this.clockSkewSec < payload.nbf) {
        return { ok: false, error: 'jwt_not_yet_valid' };
      }
    }

    if (payload.iat !== undefined && (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat))) {
      return { ok: false, error: 'invalid_jwt_iat' };
    }

    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (!email) {
      return { ok: false, error: 'missing_jwt_email' };
    }
    if (!this.allowedEmails.has(email)) {
      return { ok: false, error: 'forbidden_email' };
    }

    return {
      ok: true,
      claims: {
        ...(typeof payload.sub === 'string' ? { sub: payload.sub } : {}),
        email,
        iss,
        aud: rawAud as string | string[],
        exp: payload.exp,
        ...(typeof payload.nbf === 'number' ? { nbf: payload.nbf } : {}),
        ...(typeof payload.iat === 'number' ? { iat: payload.iat } : {}),
      },
    };
  }

  private async resolveSigningKey(kid: string): Promise<KeyObject | undefined> {
    const nowMs = this.nowMsFn();
    const isFresh =
      this.cachedAtMs !== null && nowMs - this.cachedAtMs < this.jwksCacheTtlMs;

    if (!isFresh) {
      const keys = await this.refreshJwks(false);
      const found = keys.get(kid);
      if (found) return found;
      return undefined;
    }

    const cached = this.cachedKeys.get(kid);
    if (cached) {
      return cached;
    }

    // Unknown kid while cache is still within TTL: allow one rate-limited refresh for key rotation.
    const canForceRefresh =
      this.lastForcedRefreshAtMs === null ||
      nowMs - this.lastForcedRefreshAtMs >= this.unknownKidRefreshCooldownMs;
    if (!canForceRefresh) {
      return undefined;
    }

    const keys = await this.refreshJwks(true);
    return keys.get(kid);
  }

  private async refreshJwks(isForcedUnknownKid: boolean): Promise<Map<string, KeyObject>> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const nowMs = this.nowMsFn();
    if (isForcedUnknownKid) {
      this.lastForcedRefreshAtMs = nowMs;
    }

    const promise = (async () => {
      const jwks = this.jwksProvider ? await this.jwksProvider() : await this.fetchJwksFromCloudflare();
      if (!jwks || !Array.isArray(jwks.keys)) {
        throw new Error('Invalid JWKS payload');
      }

      const nextMap = new Map<string, KeyObject>();
      for (const jwk of jwks.keys) {
        if (!jwk || typeof jwk !== 'object') continue;
        if (jwk.kty !== 'RSA') continue;
        if (jwk.alg && jwk.alg !== 'RS256') continue;
        if (jwk.use && jwk.use !== 'sig') continue;
        const kid = typeof jwk.kid === 'string' ? jwk.kid.trim() : '';
        if (!kid) continue;
        try {
          const keyObj = createPublicKey({ key: jwk, format: 'jwk' });
          nextMap.set(kid, keyObj);
        } catch {
          // Ignore malformed individual JWK entries while continuing to process valid keys.
        }
      }

      if (nextMap.size === 0) {
        throw new Error('JWKS contained no usable RS256 public keys');
      }

      this.cachedKeys = nextMap;
      this.cachedAtMs = this.nowMsFn();
      return nextMap;
    })();

    this.inFlightRefresh = promise;
    try {
      return await promise;
    } finally {
      if (this.inFlightRefresh === promise) {
        this.inFlightRefresh = null;
      }
    }
  }

  private async fetchJwksFromCloudflare(): Promise<CloudflareAccessJwks> {
    const res = await this.fetchFn(this.certsUrl, {
      method: 'GET',
      headers: {
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Cloudflare Access JWKS HTTP ${res.status}`);
    }
    return (await res.json()) as CloudflareAccessJwks;
  }
}
