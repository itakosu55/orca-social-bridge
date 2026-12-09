import { existsSync } from 'node:fs';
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

export interface AuthLifecycleManagerDeps {
  config: BridgeDaemonConfig;
  secretVault: FileSecretVault;
  sseHub: SseBroadcastHub;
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

export class AuthLifecycleManager {
  private readonly nowMsFn: () => number;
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
