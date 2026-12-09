import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { FileSecretVault } from '@orca-social-bridge/infra-sqlite';
import type { CleAuthState, SafeLogger } from '@orca-social-bridge/core';
import { computeMfaRemainingDaysEstimate } from '../adapters/cle-adapter.js';
import { runCleAuthCli } from '../cle-auth-cli.js';
import { findCleBrowserExecutable, loadClePollerState } from '../cle-state.js';
import type { CleSyncService } from '../cle-sync.js';
import type { BridgeDaemonConfig } from '../config.js';
import { loadGmailOAuthClientCredentials, runGmailInteractiveOAuth } from '../gmail-oauth.js';
import {
  DEFAULT_GOOGLE_AUTH_URI,
  DEFAULT_GOOGLE_TOKEN_URI,
  loadGoogleOAuthClientCredentials,
  parseGoogleOAuthClientCredentials,
  readGoogleChatTokenFile,
  runGoogleChatInteractiveOAuth,
  type GoogleOAuthClientCredentials,
} from '../google-chat-oauth.js';
import type {
  PersistedSessionRecord,
  SessionAuthMethod,
  SessionPersistencePort,
  WebAuthnHostContext,
} from './security-middleware.js';
import type { SseBroadcastHub } from './sse-hub.js';

export type ReauthJobStatus = 'idle' | 'running' | 'awaiting_callback' | 'succeeded' | 'failed';

export interface ReauthJobState {
  status: ReauthJobStatus;
  startedAt: string | null;
  finishedAt: string | null;
  authUrl: string | null;
  error: string | null;
}

export interface AuthProvidersSnapshot {
  bridgeToken: {
    configured: boolean;
    source: 'vault' | 'env' | 'ephemeral';
  };
  google_chat: {
    enabled: boolean;
    tokenConfigured: boolean;
    clientCredentialsConfigured: boolean;
    ownerEmail: string | null;
    expiresAt: string | null;
    updatedAt: string | null;
    reauth: ReauthJobState;
  };
  gmail: {
    enabled: boolean;
    tokenConfigured: boolean;
    clientCredentialsConfigured: boolean;
    ownerEmail: string | null;
    expiresAt: string | null;
    updatedAt: string | null;
    reauth: ReauthJobState;
  };
  cle: {
    enabled: boolean;
    authState: CleAuthState;
    mfaRemainingDaysEstimate: number | null;
    lastReauthAt: string | null;
    authStateUpdatedAt: string | null;
    browserAvailable: boolean;
    displayAvailable: boolean;
    reauth: ReauthJobState;
  };
}

export type CleReauthLauncher = () => Promise<{ ok: boolean; error?: string }>;
export type GoogleOAuthReauthLauncher = (params: {
  service: 'google_chat' | 'gmail';
  client: GoogleOAuthClientCredentials;
  tokenFilePath: string;
  onAuthUrl: (authUrl: string) => void;
}) => Promise<void>;

export type AuthenticatorTransportFuture = AuthenticatorTransport;

export interface PasskeyCredentialRecord {
  id: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  rpId: string;
  transports?: AuthenticatorTransportFuture[];
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PublicPasskeyMetadata {
  id: string;
  label: string;
  rpId: string;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  isCurrentHost: boolean;
}

interface AuthStateFileSchema {
  version: 1;
  sessions: PersistedSessionRecord[];
  passkeys: PasskeyCredentialRecord[];
}

interface PasskeyChallengeEntry {
  challengeId: string;
  challenge: string;
  rpId: string;
  expectedOrigin: string;
  purpose: 'register' | 'login';
  label?: string;
  expiresAtMs: number;
}

const REQUIRED_FILE_MODE = 0o600;
const REQUIRED_DIR_MODE = 0o700;
const PASSKEY_CHALLENGE_TTL_MS = 120_000;
const PASSKEY_LOGIN_RATE_LIMIT_WINDOW_MS = 60_000;
const PASSKEY_LOGIN_MAX_FAILURES = 10;
const LAST_SEEN_TOUCH_PERSIST_INTERVAL_MS = 15_000;
const PASSKEY_OWNER_USER_ID = new Uint8Array(
  Buffer.from('orca-social-bridge-owner', 'utf8'),
);
const VALID_TRANSPORTS = new Set<string>([
  'ble',
  'cable',
  'hybrid',
  'internal',
  'nfc',
  'smart-card',
  'usb',
]);

function sanitizePasskeyLabel(raw: unknown, fallback = 'パスキー'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeTransports(raw: unknown): AuthenticatorTransportFuture[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const filtered = raw.filter(
    (t): t is AuthenticatorTransportFuture => typeof t === 'string' && VALID_TRANSPORTS.has(t),
  );
  return filtered.length > 0 ? filtered : undefined;
}

export interface AuthLifecycleManagerDeps {
  config: BridgeDaemonConfig;
  secretVault: FileSecretVault;
  sseHub: SseBroadcastHub;
  authStatePath?: string | null;
  cleSync?: CleSyncService | null;
  logger?: SafeLogger;
  nowMs?: () => number;
  launchCleReauth?: CleReauthLauncher;
  launchGoogleOAuthReauth?: GoogleOAuthReauthLauncher;
}

function createIdleJob(): ReauthJobState {
  return {
    status: 'idle',
    startedAt: null,
    finishedAt: null,
    authUrl: null,
    error: null,
  };
}

export class AuthLifecycleManager implements SessionPersistencePort {
  private readonly nowMsFn: () => number;
  private readonly authStatePath: string | null;
  private readonly persistedSessions = new Map<string, PersistedSessionRecord>();
  private readonly passkeys = new Map<string, PasskeyCredentialRecord>();
  private readonly challenges = new Map<string, PasskeyChallengeEntry>();
  private readonly failedPasskeyLoginTimestamps: number[] = [];
  private lastTouchPersistMs = 0;
  private authStateDirty = false;
  private cleJob: ReauthJobState = createIdleJob();
  private cleInFlight = false;
  private googleJobs: Record<'google_chat' | 'gmail', ReauthJobState> = {
    google_chat: createIdleJob(),
    gmail: createIdleJob(),
  };
  private googleInFlight: Record<'google_chat' | 'gmail', boolean> = {
    google_chat: false,
    gmail: false,
  };

  constructor(private readonly deps: AuthLifecycleManagerDeps) {
    this.nowMsFn = deps.nowMs ?? (() => Date.now());
    this.authStatePath =
      typeof deps.authStatePath === 'string' && deps.authStatePath.trim().length > 0
        ? deps.authStatePath.trim()
        : null;
    this.loadAuthState();
  }

  getAuthStatePath(): string | null {
    return this.authStatePath;
  }

  getSessionCount(): number {
    this.pruneExpiredSessions(this.nowMsFn());
    return this.persistedSessions.size;
  }

  saveSession(record: PersistedSessionRecord): void {
    const nowMs = this.nowMsFn();
    this.pruneExpiredInMemory(nowMs);
    this.persistedSessions.set(record.tokenHash, { ...record });
    this.saveAuthState();
  }

  verifyAndTouchSession(tokenHash: string, nowMs: number): PersistedSessionRecord | null {
    const pruned = this.pruneExpiredInMemory(nowMs);
    const entry = this.persistedSessions.get(tokenHash);
    if (!entry) {
      if (pruned > 0) this.saveAuthState();
      return null;
    }
    const expiresAtMs = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      this.persistedSessions.delete(tokenHash);
      this.saveAuthState();
      return null;
    }

    const prevLastSeenMs = Date.parse(entry.lastSeenAt);
    entry.lastSeenAt = new Date(nowMs).toISOString();
    this.authStateDirty = true;

    if (
      pruned > 0 ||
      !Number.isFinite(prevLastSeenMs) ||
      nowMs - this.lastTouchPersistMs >= LAST_SEEN_TOUCH_PERSIST_INTERVAL_MS
    ) {
      this.lastTouchPersistMs = nowMs;
      this.saveAuthState();
    }

    return { ...entry };
  }

  deleteSession(tokenHash: string): boolean {
    const existed = this.persistedSessions.delete(tokenHash);
    if (existed) {
      this.saveAuthState();
    }
    return existed;
  }

  pruneExpiredSessions(nowMs = this.nowMsFn()): number {
    const removed = this.pruneExpiredInMemory(nowMs);
    if (removed > 0) {
      this.saveAuthState();
    }
    return removed;
  }

  flushAuthState(): void {
    if (this.authStateDirty) {
      this.saveAuthState();
    }
  }

  countPasskeysForRpId(rpId: string | null): number {
    if (!rpId) return 0;
    let count = 0;
    for (const pk of this.passkeys.values()) {
      if (pk.rpId === rpId) count += 1;
    }
    return count;
  }

  listPasskeys(currentRpId: string | null): PublicPasskeyMetadata[] {
    return [...this.passkeys.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((pk) => ({
        id: pk.id,
        label: pk.label,
        rpId: pk.rpId,
        deviceType: pk.deviceType,
        backedUp: pk.backedUp,
        createdAt: pk.createdAt,
        lastUsedAt: pk.lastUsedAt,
        isCurrentHost: currentRpId !== null && pk.rpId === currentRpId,
      }));
  }

  deletePasskey(id: string): boolean {
    const existed = this.passkeys.delete(id);
    if (existed) {
      this.saveAuthState();
    }
    return existed;
  }

  async createPasskeyRegistrationOptions(
    hostCtx: WebAuthnHostContext,
    rawLabel?: unknown,
  ): Promise<
    | { ok: true; challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }
    | { ok: false; status: number; error: string }
  > {
    if (!hostCtx.passkeySupportedHost || !hostCtx.rpId || !hostCtx.expectedOrigin) {
      return { ok: false, status: 400, error: 'passkey_unsupported_host' };
    }

    const nowMs = this.nowMsFn();
    this.pruneExpiredChallenges(nowMs);

    const existingForRp = [...this.passkeys.values()]
      .filter((pk) => pk.rpId === hostCtx.rpId)
      .map((pk) => ({
        id: pk.credentialId,
        ...(pk.transports ? { transports: pk.transports } : {}),
      }));

    const options = await generateRegistrationOptions({
      rpName: 'Orca Social Bridge',
      rpID: hostCtx.rpId,
      userName: 'owner',
      userID: PASSKEY_OWNER_USER_ID,
      userDisplayName: 'Orca Bridge Owner',
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
      excludeCredentials: existingForRp,
    });

    const challengeId = `pkc_${randomBytes(18).toString('base64url')}`;
    this.challenges.set(challengeId, {
      challengeId,
      challenge: options.challenge,
      rpId: hostCtx.rpId,
      expectedOrigin: hostCtx.expectedOrigin,
      purpose: 'register',
      label: sanitizePasskeyLabel(rawLabel),
      expiresAtMs: nowMs + PASSKEY_CHALLENGE_TTL_MS,
    });

    return { ok: true, challengeId, options };
  }

  async verifyPasskeyRegistration(
    hostCtx: WebAuthnHostContext,
    rawBody: unknown,
  ): Promise<
    | { ok: true; passkey: PublicPasskeyMetadata }
    | { ok: false; status: number; error: string }
  > {
    if (!hostCtx.passkeySupportedHost || !hostCtx.rpId || !hostCtx.expectedOrigin) {
      return { ok: false, status: 400, error: 'passkey_unsupported_host' };
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return { ok: false, status: 400, error: 'expected_object_body' };
    }

    const body = rawBody as Record<string, unknown>;
    const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
    const response = body.response as RegistrationResponseJSON | undefined;
    if (!challengeId || !response || typeof response !== 'object') {
      return { ok: false, status: 400, error: 'invalid_passkey_registration_payload' };
    }

    const nowMs = this.nowMsFn();
    this.pruneExpiredChallenges(nowMs);
    const challengeEntry = this.challenges.get(challengeId);
    if (challengeEntry) {
      this.challenges.delete(challengeId); // single-use
    }

    if (
      !challengeEntry ||
      challengeEntry.purpose !== 'register' ||
      challengeEntry.expiresAtMs <= nowMs ||
      challengeEntry.rpId !== hostCtx.rpId ||
      challengeEntry.expectedOrigin !== hostCtx.expectedOrigin
    ) {
      return { ok: false, status: 400, error: 'invalid_or_expired_challenge' };
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challengeEntry.challenge,
        expectedOrigin: challengeEntry.expectedOrigin,
        expectedRPID: challengeEntry.rpId,
        requireUserVerification: true,
      });
    } catch (err) {
      this.deps.logger?.warn('Passkey registration verification failed', err);
      return { ok: false, status: 400, error: 'passkey_registration_verification_failed' };
    }

    if (!verification.verified || !verification.registrationInfo) {
      return { ok: false, status: 400, error: 'passkey_registration_not_verified' };
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    for (const existing of this.passkeys.values()) {
      if (existing.rpId === challengeEntry.rpId && existing.credentialId === credential.id) {
        return { ok: false, status: 409, error: 'passkey_already_registered' };
      }
    }

    const transports = normalizeTransports(
      credential.transports ?? response.response?.transports,
    );
    const id = `pk_${randomBytes(12).toString('base64url')}`;
    const label =
      typeof body.label === 'string' && body.label.trim().length > 0
        ? sanitizePasskeyLabel(body.label)
        : challengeEntry.label ?? 'パスキー';

    const record: PasskeyCredentialRecord = {
      id,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      rpId: challengeEntry.rpId,
      ...(transports ? { transports } : {}),
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      label,
      createdAt: new Date(nowMs).toISOString(),
      lastUsedAt: null,
    };

    this.passkeys.set(record.id, record);
    this.saveAuthState();

    return {
      ok: true,
      passkey: {
        id: record.id,
        label: record.label,
        rpId: record.rpId,
        deviceType: record.deviceType,
        backedUp: record.backedUp,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
        isCurrentHost: true,
      },
    };
  }

  async createPasskeyLoginOptions(
    hostCtx: WebAuthnHostContext,
  ): Promise<
    | { ok: true; challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }
    | { ok: false; status: number; error: string }
  > {
    if (!hostCtx.passkeySupportedHost || !hostCtx.rpId || !hostCtx.expectedOrigin) {
      return { ok: false, status: 400, error: 'passkey_unsupported_host' };
    }

    const nowMs = this.nowMsFn();
    this.pruneExpiredChallenges(nowMs);

    const matchingPasskeys = [...this.passkeys.values()].filter(
      (pk) => pk.rpId === hostCtx.rpId,
    );
    if (matchingPasskeys.length === 0) {
      return { ok: false, status: 400, error: 'no_passkeys_registered_for_host' };
    }

    const options = await generateAuthenticationOptions({
      rpID: hostCtx.rpId,
      userVerification: 'required',
      allowCredentials: matchingPasskeys.map((pk) => ({
        id: pk.credentialId,
        ...(pk.transports ? { transports: pk.transports } : {}),
      })),
    });

    const challengeId = `pka_${randomBytes(18).toString('base64url')}`;
    this.challenges.set(challengeId, {
      challengeId,
      challenge: options.challenge,
      rpId: hostCtx.rpId,
      expectedOrigin: hostCtx.expectedOrigin,
      purpose: 'login',
      expiresAtMs: nowMs + PASSKEY_CHALLENGE_TTL_MS,
    });

    return { ok: true, challengeId, options };
  }

  async verifyPasskeyLogin(
    hostCtx: WebAuthnHostContext,
    rawBody: unknown,
  ): Promise<
    | { ok: true; passkeyId: string }
    | { ok: false; status: number; error: string }
  > {
    if (!hostCtx.passkeySupportedHost || !hostCtx.rpId || !hostCtx.expectedOrigin) {
      return { ok: false, status: 400, error: 'passkey_unsupported_host' };
    }

    const nowMs = this.nowMsFn();
    this.pruneLoginFailures(nowMs);
    if (this.failedPasskeyLoginTimestamps.length >= PASSKEY_LOGIN_MAX_FAILURES) {
      return { ok: false, status: 429, error: 'too_many_passkey_login_attempts' };
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      this.recordPasskeyLoginFailure(nowMs);
      return { ok: false, status: 400, error: 'expected_object_body' };
    }

    const body = rawBody as Record<string, unknown>;
    const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
    const response = body.response as AuthenticationResponseJSON | undefined;
    if (!challengeId || !response || typeof response !== 'object' || typeof response.id !== 'string') {
      this.recordPasskeyLoginFailure(nowMs);
      return { ok: false, status: 400, error: 'invalid_passkey_login_payload' };
    }

    this.pruneExpiredChallenges(nowMs);
    const challengeEntry = this.challenges.get(challengeId);
    if (challengeEntry) {
      this.challenges.delete(challengeId); // single-use anti-replay
    }

    if (
      !challengeEntry ||
      challengeEntry.purpose !== 'login' ||
      challengeEntry.expiresAtMs <= nowMs ||
      challengeEntry.rpId !== hostCtx.rpId ||
      challengeEntry.expectedOrigin !== hostCtx.expectedOrigin
    ) {
      this.recordPasskeyLoginFailure(nowMs);
      return { ok: false, status: 401, error: 'invalid_or_expired_challenge' };
    }

    let matched: PasskeyCredentialRecord | undefined;
    for (const pk of this.passkeys.values()) {
      if (pk.credentialId === response.id && pk.rpId === challengeEntry.rpId) {
        matched = pk;
        break;
      }
    }

    if (!matched) {
      this.recordPasskeyLoginFailure(nowMs);
      return { ok: false, status: 401, error: 'unknown_passkey' };
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challengeEntry.challenge,
        expectedOrigin: challengeEntry.expectedOrigin,
        expectedRPID: challengeEntry.rpId,
        credential: {
          id: matched.credentialId,
          publicKey: new Uint8Array(Buffer.from(matched.publicKey, 'base64url')),
          counter: matched.counter,
          ...(matched.transports ? { transports: matched.transports } : {}),
        },
        requireUserVerification: true,
      });
    } catch (err) {
      this.deps.logger?.warn('Passkey authentication verification failed', err);
      this.recordPasskeyLoginFailure(nowMs);
      return { ok: false, status: 401, error: 'passkey_verification_failed' };
    }

    if (!verification.verified) {
      this.recordPasskeyLoginFailure(nowMs);
      return { ok: false, status: 401, error: 'passkey_verification_failed' };
    }

    matched.counter = verification.authenticationInfo.newCounter;
    matched.lastUsedAt = new Date(nowMs).toISOString();
    matched.deviceType = verification.authenticationInfo.credentialDeviceType;
    matched.backedUp = verification.authenticationInfo.credentialBackedUp;
    this.saveAuthState();

    return { ok: true, passkeyId: matched.id };
  }

  private pruneLoginFailures(nowMs: number): void {
    const cutoff = nowMs - PASSKEY_LOGIN_RATE_LIMIT_WINDOW_MS;
    while (
      this.failedPasskeyLoginTimestamps.length > 0 &&
      this.failedPasskeyLoginTimestamps[0]! <= cutoff
    ) {
      this.failedPasskeyLoginTimestamps.shift();
    }
  }

  private recordPasskeyLoginFailure(nowMs: number): void {
    this.pruneLoginFailures(nowMs);
    this.failedPasskeyLoginTimestamps.push(nowMs);
  }

  private pruneExpiredChallenges(nowMs: number): void {
    for (const [k, c] of this.challenges.entries()) {
      if (c.expiresAtMs <= nowMs) {
        this.challenges.delete(k);
      }
    }
  }

  private pruneExpiredInMemory(nowMs: number): number {
    let removed = 0;
    for (const [tokenHash, session] of this.persistedSessions.entries()) {
      const expiresAtMs = Date.parse(session.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        this.persistedSessions.delete(tokenHash);
        removed += 1;
      }
    }
    return removed;
  }

  private enforceAuthStateFilePermissions(): void {
    if (!this.authStatePath || !existsSync(this.authStatePath)) return;
    const st = statSync(this.authStatePath);
    if ((st.mode & 0o777) !== REQUIRED_FILE_MODE) {
      chmodSync(this.authStatePath, REQUIRED_FILE_MODE);
    }
  }

  private loadAuthState(): void {
    if (!this.authStatePath || !existsSync(this.authStatePath)) {
      return;
    }
    this.enforceAuthStateFilePermissions();
    const raw = readFileSync(this.authStatePath, 'utf8').trim();
    if (!raw) return;

    const parsed = JSON.parse(raw) as Partial<AuthStateFileSchema>;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`Invalid auth state format at ${this.authStatePath}`);
    }

    const nowMs = this.nowMsFn();
    let droppedExpired = false;

    if (Array.isArray(parsed.sessions)) {
      for (const s of parsed.sessions) {
        if (
          s &&
          typeof s === 'object' &&
          typeof s.tokenHash === 'string' &&
          /^[a-f0-9]{64}$/i.test(s.tokenHash) &&
          typeof s.createdAt === 'string' &&
          typeof s.expiresAt === 'string' &&
          typeof s.lastSeenAt === 'string' &&
          (s.authMethod === 'token' || s.authMethod === 'ticket' || s.authMethod === 'passkey')
        ) {
          const expiresAtMs = Date.parse(s.expiresAt);
          if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs) {
            this.persistedSessions.set(s.tokenHash, {
              tokenHash: s.tokenHash,
              createdAt: s.createdAt,
              expiresAt: s.expiresAt,
              lastSeenAt: s.lastSeenAt,
              authMethod: s.authMethod as SessionAuthMethod,
            });
          } else {
            droppedExpired = true;
          }
        }
      }
    }

    if (Array.isArray(parsed.passkeys)) {
      for (const pk of parsed.passkeys) {
        if (
          pk &&
          typeof pk === 'object' &&
          typeof pk.id === 'string' &&
          typeof pk.credentialId === 'string' &&
          typeof pk.publicKey === 'string' &&
          typeof pk.counter === 'number' &&
          typeof pk.rpId === 'string'
        ) {
          const transports = normalizeTransports(pk.transports);
          this.passkeys.set(pk.id, {
            id: pk.id,
            credentialId: pk.credentialId,
            publicKey: pk.publicKey,
            counter: pk.counter,
            rpId: pk.rpId,
            ...(transports ? { transports } : {}),
            deviceType: pk.deviceType === 'multiDevice' ? 'multiDevice' : 'singleDevice',
            backedUp: Boolean(pk.backedUp),
            label: sanitizePasskeyLabel(pk.label),
            createdAt: typeof pk.createdAt === 'string' ? pk.createdAt : new Date(0).toISOString(),
            lastUsedAt: typeof pk.lastUsedAt === 'string' ? pk.lastUsedAt : null,
          });
        }
      }
    }

    if (droppedExpired) {
      this.saveAuthState();
    }
  }

  private saveAuthState(): void {
    this.authStateDirty = false;
    if (!this.authStatePath) {
      return;
    }

    const dir = dirname(this.authStatePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: REQUIRED_DIR_MODE });
    }
    try {
      chmodSync(dir, REQUIRED_DIR_MODE);
    } catch {
      // Ignore if directory permissions cannot be altered
    }

    const payload: AuthStateFileSchema = {
      version: 1,
      sessions: [...this.persistedSessions.values()],
      passkeys: [...this.passkeys.values()],
    };

    const tmpPath = `${this.authStatePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: REQUIRED_FILE_MODE,
      });
      chmodSync(tmpPath, REQUIRED_FILE_MODE);
      renameSync(tmpPath, this.authStatePath);
      chmodSync(this.authStatePath, REQUIRED_FILE_MODE);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  getProvidersSnapshot(): AuthProvidersSnapshot {
    const nowMs = this.nowMsFn();
    const gcTokenFile =
      this.deps.config.googleChatPoller?.oauthTokenFile ??
      this.deps.config.googleChatWebhook?.oauthTokenFile ??
      null;
    const gmailTokenFile = this.deps.config.gmailPoller?.oauthTokenFile ?? null;

    const gcTokenInfo = this.readTokenSummary(gcTokenFile);
    const gmailTokenInfo = this.readTokenSummary(gmailTokenFile);

    const gcClientConfigured = Boolean(
      this.resolveGoogleClientCredentials('google_chat', false),
    );
    const gmailClientConfigured = Boolean(
      this.resolveGoogleClientCredentials('gmail', false),
    );

    const cleStatus = this.deps.cleSync?.getStatus();
    const cleStateFile = this.deps.config.cle?.pollerStateFile;
    const diskCleState = cleStateFile && existsSync(cleStateFile) ? loadClePollerState(cleStateFile) : null;
    const authState: CleAuthState = cleStatus?.authState ?? diskCleState?.authState ?? 'ok';
    const lastReauthAt = cleStatus?.lastReauthAt ?? diskCleState?.lastReauthAt ?? null;
    const authStateUpdatedAt = cleStatus?.authStateUpdatedAt ?? diskCleState?.authStateUpdatedAt ?? null;
    const mfaRemainingDaysEstimate = computeMfaRemainingDaysEstimate(
      { authState, lastReauthAt, authStateUpdatedAt },
      nowMs,
    );

    const displayAvailable = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
    const browserAvailable = Boolean(findCleBrowserExecutable(this.deps.config.cle?.browserPath));
    const vaultToken = this.deps.secretVault.getSecret('bridge.token');

    return {
      bridgeToken: {
        configured: this.deps.config.bridgeToken.length > 0,
        source: vaultToken
          ? 'vault'
          : this.deps.config.tokenAutoGenerated
            ? 'ephemeral'
            : 'env',
      },
      google_chat: {
        enabled: Boolean(
          this.deps.config.googleChatPoller?.enabled || this.deps.config.googleChatWebhook?.enabled,
        ),
        tokenConfigured: gcTokenInfo.configured,
        clientCredentialsConfigured: gcClientConfigured,
        ownerEmail: gcTokenInfo.ownerEmail,
        expiresAt: gcTokenInfo.expiresAt,
        updatedAt: gcTokenInfo.updatedAt,
        reauth: { ...this.googleJobs.google_chat },
      },
      gmail: {
        enabled: Boolean(this.deps.config.gmailPoller?.enabled),
        tokenConfigured: gmailTokenInfo.configured,
        clientCredentialsConfigured: gmailClientConfigured,
        ownerEmail: gmailTokenInfo.ownerEmail,
        expiresAt: gmailTokenInfo.expiresAt,
        updatedAt: gmailTokenInfo.updatedAt,
        reauth: { ...this.googleJobs.gmail },
      },
      cle: {
        enabled: Boolean(this.deps.config.cle?.enabled),
        authState,
        mfaRemainingDaysEstimate,
        lastReauthAt,
        authStateUpdatedAt,
        browserAvailable,
        displayAvailable,
        reauth: { ...this.cleJob },
      },
    };
  }

  saveGoogleOAuthClientCredentials(
    service: 'google_chat' | 'gmail',
    raw: unknown,
  ): { ok: true; clientIdMasked: string } {
    const parsed = parseGoogleOAuthClientCredentials(raw);
    this.deps.secretVault.setSecret(`oauth.${service}.client_id`, parsed.clientId);
    if (parsed.clientSecret) {
      this.deps.secretVault.setSecret(`oauth.${service}.client_secret`, parsed.clientSecret);
    }
    this.deps.secretVault.setSecret(`oauth.${service}.auth_uri`, parsed.authUri);
    this.deps.secretVault.setSecret(`oauth.${service}.token_uri`, parsed.tokenUri);
    this.deps.sseHub.broadcast('config', { kind: 'oauth_client_updated', service });
    return {
      ok: true,
      clientIdMasked:
        parsed.clientId.length > 10
          ? `${parsed.clientId.slice(0, 6)}...${parsed.clientId.slice(-4)}`
          : 'configured',
    };
  }

  async launchCleReauth(): Promise<
    | { ok: true; started: true; state: ReauthJobState }
    | { ok: false; status: number; error: string; state: ReauthJobState }
  > {
    if (this.cleInFlight) {
      return {
        ok: false,
        status: 409,
        error: 'cle_reauth_already_running',
        state: { ...this.cleJob },
      };
    }

    if (!this.deps.launchCleReauth) {
      const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
      if (!hasDisplay) {
        return {
          ok: false,
          status: 400,
          error: 'display_not_available',
          state: { ...this.cleJob },
        };
      }
      const browserExec = findCleBrowserExecutable(this.deps.config.cle?.browserPath);
      if (!browserExec) {
        return {
          ok: false,
          status: 400,
          error: 'cle_browser_not_found',
          state: { ...this.cleJob },
        };
      }
    }

    this.cleInFlight = true;
    this.cleJob = {
      status: 'running',
      startedAt: new Date(this.nowMsFn()).toISOString(),
      finishedAt: null,
      authUrl: null,
      error: null,
    };
    this.deps.sseHub.broadcast('poller', {
      source: 'cle',
      action: 'reauth_started',
      reauth: this.cleJob,
    });

    const runner =
      this.deps.launchCleReauth ??
      (async () => {
        const args: string[] = [];
        if (this.deps.config.cle?.profileDir) {
          args.push('--profile-dir', this.deps.config.cle.profileDir);
        }
        if (this.deps.config.cle?.pollerStateFile) {
          args.push('--state-file', this.deps.config.cle.pollerStateFile);
        }
        if (this.deps.config.cle?.browserPath) {
          args.push('--browser-path', this.deps.config.cle.browserPath);
        }
        if (this.deps.config.cle?.baseUrl) {
          args.push('--url', `${this.deps.config.cle.baseUrl}/ultra`);
        }
        await runCleAuthCli(args);
        return { ok: true };
      });

    void runner()
      .then((res) => {
        const finishedAt = new Date(this.nowMsFn()).toISOString();
        if (res.ok) {
          this.cleJob = {
            ...this.cleJob,
            status: 'succeeded',
            finishedAt,
            error: null,
          };
        } else {
          this.cleJob = {
            ...this.cleJob,
            status: 'failed',
            finishedAt,
            error: res.error ?? 'cle_reauth_failed',
          };
        }
      })
      .catch((err) => {
        this.cleJob = {
          ...this.cleJob,
          status: 'failed',
          finishedAt: new Date(this.nowMsFn()).toISOString(),
          error: err instanceof Error ? err.message : String(err),
        };
      })
      .finally(() => {
        this.cleInFlight = false;
        this.deps.sseHub.broadcast('poller', {
          source: 'cle',
          action: 'reauth_finished',
          reauth: this.cleJob,
        });
      });

    return {
      ok: true,
      started: true,
      state: { ...this.cleJob },
    };
  }

  async startGoogleOAuthReauth(service: 'google_chat' | 'gmail'): Promise<
    | { ok: true; state: ReauthJobState }
    | { ok: false; status: number; error: string; state: ReauthJobState }
  > {
    if (this.googleInFlight[service]) {
      return {
        ok: false,
        status: 409,
        error: 'google_oauth_already_running',
        state: { ...this.googleJobs[service] },
      };
    }

    const client = this.resolveGoogleClientCredentials(service, true);
    if (!client) {
      return {
        ok: false,
        status: 400,
        error: 'oauth_client_credentials_not_configured',
        state: { ...this.googleJobs[service] },
      };
    }

    const tokenFilePath =
      service === 'google_chat'
        ? (this.deps.config.googleChatPoller?.oauthTokenFile ??
           this.deps.config.googleChatWebhook?.oauthTokenFile ??
           './data/google-chat-oauth.json')
        : (this.deps.config.gmailPoller?.oauthTokenFile ?? './data/gmail-oauth.json');

    this.googleInFlight[service] = true;
    this.googleJobs[service] = {
      status: 'running',
      startedAt: new Date(this.nowMsFn()).toISOString(),
      finishedAt: null,
      authUrl: null,
      error: null,
    };

    let resolveAuthUrl!: (url: string) => void;
    let rejectAuthUrl!: (err: Error) => void;
    const authUrlPromise = new Promise<string>((resolve, reject) => {
      resolveAuthUrl = resolve;
      rejectAuthUrl = reject;
    });
    let authUrlSettled = false;

    const runFlow = async () => {
      const onAuthUrl = (authUrl: string) => {
        this.googleJobs[service] = {
          ...this.googleJobs[service],
          status: 'awaiting_callback',
          authUrl,
        };
        if (!authUrlSettled) {
          authUrlSettled = true;
          resolveAuthUrl(authUrl);
        }
        this.deps.sseHub.broadcast('poller', {
          source: service,
          action: 'oauth_awaiting_callback',
          reauth: this.googleJobs[service],
        });
      };

      if (this.deps.launchGoogleOAuthReauth) {
        await this.deps.launchGoogleOAuthReauth({
          service,
          client,
          tokenFilePath,
          onAuthUrl,
        });
      } else if (service === 'google_chat') {
        await runGoogleChatInteractiveOAuth({
          client,
          tokenFilePath,
          logger: this.deps.logger,
          onAuthUrl,
        });
      } else {
        await runGmailInteractiveOAuth({
          client,
          tokenFilePath,
          logger: this.deps.logger,
          onAuthUrl,
        });
      }
    };

    void runFlow()
      .then(() => {
        this.googleJobs[service] = {
          ...this.googleJobs[service],
          status: 'succeeded',
          finishedAt: new Date(this.nowMsFn()).toISOString(),
          error: null,
        };
        if (!authUrlSettled) {
          authUrlSettled = true;
          resolveAuthUrl(this.googleJobs[service].authUrl ?? '');
        }
      })
      .catch((err) => {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        this.googleJobs[service] = {
          ...this.googleJobs[service],
          status: 'failed',
          finishedAt: new Date(this.nowMsFn()).toISOString(),
          error: errorObj.message,
        };
        if (!authUrlSettled) {
          authUrlSettled = true;
          rejectAuthUrl(errorObj);
        }
      })
      .finally(() => {
        this.googleInFlight[service] = false;
        this.deps.sseHub.broadcast('poller', {
          source: service,
          action: 'oauth_finished',
          reauth: this.googleJobs[service],
        });
      });

    try {
      await authUrlPromise;
      return { ok: true, state: { ...this.googleJobs[service] } };
    } catch (err) {
      return {
        ok: false,
        status: 500,
        error: err instanceof Error ? err.message : 'oauth_start_failed',
        state: { ...this.googleJobs[service] },
      };
    }
  }

  private readTokenSummary(tokenFilePath: string | null): {
    configured: boolean;
    ownerEmail: string | null;
    expiresAt: string | null;
    updatedAt: string | null;
  } {
    if (!tokenFilePath || !existsSync(tokenFilePath)) {
      return { configured: false, ownerEmail: null, expiresAt: null, updatedAt: null };
    }
    try {
      const data = readGoogleChatTokenFile(tokenFilePath);
      return {
        configured: true,
        ownerEmail: data.ownerEmail,
        expiresAt: Number.isFinite(data.expiresAtMs) ? new Date(data.expiresAtMs).toISOString() : null,
        updatedAt: data.updatedAt,
      };
    } catch {
      return { configured: false, ownerEmail: null, expiresAt: null, updatedAt: null };
    }
  }

  private resolveGoogleClientCredentials(
    service: 'google_chat' | 'gmail',
    allowFallbackInherit: boolean,
  ): GoogleOAuthClientCredentials | null {
    const vaultClientId = this.deps.secretVault.getSecret(`oauth.${service}.client_id`);
    if (vaultClientId) {
      return {
        clientId: vaultClientId,
        ...(this.deps.secretVault.getSecret(`oauth.${service}.client_secret`)
          ? { clientSecret: this.deps.secretVault.getSecret(`oauth.${service}.client_secret`)! }
          : {}),
        authUri: this.deps.secretVault.getSecret(`oauth.${service}.auth_uri`) ?? DEFAULT_GOOGLE_AUTH_URI,
        tokenUri: this.deps.secretVault.getSecret(`oauth.${service}.token_uri`) ?? DEFAULT_GOOGLE_TOKEN_URI,
      };
    }

    try {
      if (service === 'google_chat') {
        return loadGoogleOAuthClientCredentials({
          clientFilePath: this.deps.config.googleChatWebhook?.oauthClientFile,
          env: process.env,
        });
      }
      const inheritTokenFilePath = allowFallbackInherit
        ? (this.deps.config.googleChatPoller?.oauthTokenFile ??
           this.deps.config.googleChatWebhook?.oauthTokenFile)
        : undefined;
      return loadGmailOAuthClientCredentials({
        clientFilePath: this.deps.config.gmailPoller?.oauthClientFile,
        inheritTokenFilePath,
        env: process.env,
      });
    } catch {
      return null;
    }
  }
}
