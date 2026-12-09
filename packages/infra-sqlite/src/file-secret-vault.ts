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
import type {
  SecretMetadata,
  SecretVaultPort,
  WebhookTargetCredentials,
} from '@orca-social-bridge/application';

interface StoredSecretEntry {
  value: string;
  updatedAt: string;
}

interface SecretVaultFileSchema {
  version: 1;
  secrets: Record<string, StoredSecretEntry>;
}

const REQUIRED_FILE_MODE = 0o600;
const REQUIRED_DIR_MODE = 0o700;

export function maskSecretValue(value: string): string {
  if (value.length === 0) {
    return '****';
  }
  if (value.startsWith('whsec_') && value.length > 10) {
    return `whsec_****${value.slice(-4)}`;
  }
  if (value.length <= 8) {
    return '****';
  }
  return `${value.slice(0, 2)}****${value.slice(-4)}`;
}

export function webhookUrlSecretKey(webhookRef: string): string {
  return `webhook.${webhookRef}.url`;
}

export function webhookSigningSecretKey(webhookRef: string): string {
  return `webhook.${webhookRef}.secret`;
}

/**
 * Physical 0600-protected JSON secret vault.
 * Secrets are never stored in SQLite and never returned in plaintext from metadata queries.
 */
export class FileSecretVault implements SecretVaultPort {
  constructor(private readonly filePath: string) {}

  get path(): string {
    return this.filePath;
  }

  private ensureParentDir(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: REQUIRED_DIR_MODE });
    }
    try {
      chmodSync(dir, REQUIRED_DIR_MODE);
    } catch {
      // Ignore if directory is owned by another user in read-only tests.
    }
  }

  private enforceFilePermissions(): void {
    if (!existsSync(this.filePath)) return;
    const st = statSync(this.filePath);
    const mode = st.mode & 0o777;
    if (mode !== REQUIRED_FILE_MODE) {
      chmodSync(this.filePath, REQUIRED_FILE_MODE);
    }
  }

  private loadStore(): SecretVaultFileSchema {
    if (!existsSync(this.filePath)) {
      return { version: 1, secrets: {} };
    }
    this.enforceFilePermissions();
    const raw = readFileSync(this.filePath, 'utf8');
    if (raw.trim().length === 0) {
      return { version: 1, secrets: {} };
    }
    const parsed = JSON.parse(raw) as Partial<SecretVaultFileSchema>;
    if (!parsed || typeof parsed !== 'object' || !parsed.secrets || typeof parsed.secrets !== 'object') {
      throw new Error(`Invalid secret vault format at ${this.filePath}`);
    }
    const secrets: Record<string, StoredSecretEntry> = {};
    for (const [k, v] of Object.entries(parsed.secrets)) {
      if (v && typeof v === 'object' && typeof v.value === 'string') {
        secrets[k] = {
          value: v.value,
          updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : new Date(0).toISOString(),
        };
      }
    }
    return { version: 1, secrets };
  }

  private saveStore(store: SecretVaultFileSchema): void {
    this.ensureParentDir();
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, {
        encoding: 'utf8',
        mode: REQUIRED_FILE_MODE,
      });
      chmodSync(tmpPath, REQUIRED_FILE_MODE);
      renameSync(tmpPath, this.filePath);
      chmodSync(this.filePath, REQUIRED_FILE_MODE);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }
  }

  getSecret(key: string): string | null {
    const store = this.loadStore();
    return store.secrets[key]?.value ?? null;
  }

  setSecret(key: string, value: string, nowIso = new Date().toISOString()): SecretMetadata {
    if (!key || key.trim().length === 0) {
      throw new Error('Secret key must be a non-empty string');
    }
    const store = this.loadStore();
    store.secrets[key] = {
      value,
      updatedAt: nowIso,
    };
    this.saveStore(store);

    return {
      key,
      configured: value.length > 0,
      maskedValue: value.length > 0 ? maskSecretValue(value) : null,
      updatedAt: nowIso,
    };
  }

  deleteSecret(key: string): boolean {
    const store = this.loadStore();
    if (!(key in store.secrets)) {
      return false;
    }
    delete store.secrets[key];
    this.saveStore(store);
    return true;
  }

  listMetadata(): SecretMetadata[] {
    const store = this.loadStore();
    return Object.keys(store.secrets)
      .sort()
      .map((key) => {
        const entry = store.secrets[key]!;
        return {
          key,
          configured: entry.value.length > 0,
          maskedValue: entry.value.length > 0 ? maskSecretValue(entry.value) : null,
          updatedAt: entry.updatedAt,
        };
      });
  }

  resolveWebhookTarget(webhookRef: string): WebhookTargetCredentials | null {
    const store = this.loadStore();
    const url =
      store.secrets[webhookUrlSecretKey(webhookRef)]?.value ??
      store.secrets[`${webhookRef}.url`]?.value;

    if (!url || url.trim().length === 0) {
      return null;
    }

    const signingSecret =
      store.secrets[webhookSigningSecretKey(webhookRef)]?.value ??
      store.secrets[`${webhookRef}.secret`]?.value;

    return {
      url: url.trim(),
      ...(signingSecret && signingSecret.trim().length > 0
        ? { signingSecret: signingSecret.trim() }
        : {}),
    };
  }
}
