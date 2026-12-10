import {
  parseRoutingTable,
  parseWebhookBotOptInConfig,
  WEBHOOK_BOTS_CONFIG_KEY,
} from '@orca-social-bridge/domain';
import type {
  ClockPort,
  ConfigRepositoryPort,
  ConfigRevision,
  ConfigSnapshot,
  DomainEventBusPort,
} from '../ports.js';
import { noopEventBus, systemClockPort } from '../utils.js';

export class OptimisticConcurrencyError extends Error {
  constructor(
    public readonly expectedRevision: number,
    public readonly actualRevision: number,
  ) {
    super(`Config revision conflict: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = 'OptimisticConcurrencyError';
  }
}

export class SecretLeakageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretLeakageError';
  }
}

const SECRET_KEY_PATTERN = /(secret|token|password|passwd|webhook_url|webhookurl|credentials|oauth|api_key|apikey|signing_key|private_key)/i;
const SECRET_VALUE_PATTERN = /(\bwhsec_[A-Za-z0-9+/=_-]{4,}|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

export const SAFE_CONFIG_EXPORT_FORMAT = 'orca-social-bridge-config-export' as const;
export const SAFE_CONFIG_EXPORT_VERSION = 2 as const;

export interface SafeConfigExportPayload {
  format: typeof SAFE_CONFIG_EXPORT_FORMAT;
  version: typeof SAFE_CONFIG_EXPORT_VERSION;
  exportedAt: string;
  revisionId: number;
  entries: Record<string, unknown>;
}

function assertNoSecretsInValue(path: string, value: unknown): void {
  if (typeof value === 'string') {
    if (SECRET_VALUE_PATTERN.test(value)) {
      throw new SecretLeakageError(`Secret-like value rejected at config path "${path}"`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoSecretsInValue(`${path}[${i}]`, value[i]);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        throw new SecretLeakageError(`Secret-like key "${path}.${k}" is not allowed in non-secret config`);
      }
      assertNoSecretsInValue(`${path}.${k}`, v);
    }
  }
}

function stripSecretsForExport(value: unknown): unknown {
  if (typeof value === 'string') {
    return SECRET_VALUE_PATTERN.test(value) ? '[REDACTED]' : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretsForExport(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        continue;
      }
      out[k] = stripSecretsForExport(v);
    }
    return out;
  }
  return value;
}

function validateKnownConfigEntries(entries: Record<string, unknown>): void {
  if (entries['routing.table'] !== undefined) {
    parseRoutingTable(entries['routing.table']);
  }
  if (entries[WEBHOOK_BOTS_CONFIG_KEY] !== undefined) {
    parseWebhookBotOptInConfig(entries[WEBHOOK_BOTS_CONFIG_KEY]);
  }
}

export interface ManageConfigUseCaseDeps {
  configRepo: ConfigRepositoryPort;
  clock?: ClockPort;
  eventBus?: DomainEventBusPort;
}

export interface UpdateConfigInput {
  expectedRevision?: number;
  patch?: Record<string, unknown>;
  replaceEntries?: Record<string, unknown>;
  removeKeys?: string[];
  summary: string;
}

export interface RollbackConfigInput {
  targetRevisionId: number;
  expectedRevision?: number;
  summary?: string;
}

export class ManageConfigUseCase {
  private readonly clock: ClockPort;
  private readonly eventBus: DomainEventBusPort;

  constructor(private readonly deps: ManageConfigUseCaseDeps) {
    this.clock = deps.clock ?? systemClockPort;
    this.eventBus = deps.eventBus ?? noopEventBus;
  }

  async getSnapshot(): Promise<ConfigSnapshot> {
    return this.deps.configRepo.getSnapshot();
  }

  async listRevisions(limit = 50): Promise<ConfigRevision[]> {
    return this.deps.configRepo.listRevisions(limit);
  }

  async updateConfig(input: UpdateConfigInput): Promise<ConfigRevision> {
    const current = await this.deps.configRepo.getSnapshot();
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== current.revisionId
    ) {
      throw new OptimisticConcurrencyError(input.expectedRevision, current.revisionId);
    }

    const nextEntries: Record<string, unknown> = input.replaceEntries
      ? structuredClone(input.replaceEntries)
      : structuredClone(current.entries);

    if (input.patch) {
      for (const [k, v] of Object.entries(input.patch)) {
        nextEntries[k] = structuredClone(v);
      }
    }

    if (input.removeKeys) {
      for (const k of input.removeKeys) {
        delete nextEntries[k];
      }
    }

    for (const [k, v] of Object.entries(nextEntries)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        throw new SecretLeakageError(`Secret key "${k}" must be stored in SecretVault, not ConfigRepository`);
      }
      assertNoSecretsInValue(k, v);
    }

    validateKnownConfigEntries(nextEntries);

    const changedAt = new Date(this.clock.nowMs()).toISOString();
    const revision = await this.deps.configRepo.commitSnapshot({
      expectedRevision: input.expectedRevision ?? current.revisionId,
      entries: nextEntries,
      summary: input.summary,
      changedAt,
    });

    await this.eventBus.publish({
      type: 'config.updated',
      revisionId: revision.revisionId,
      summary: revision.summary,
    });

    return revision;
  }

  async rollbackToRevision(input: RollbackConfigInput): Promise<ConfigRevision> {
    const target = await this.deps.configRepo.getRevision(input.targetRevisionId);
    if (!target) {
      throw new Error(`Config revision not found: ${input.targetRevisionId}`);
    }

    return this.updateConfig({
      expectedRevision: input.expectedRevision,
      replaceEntries: target.snapshot,
      summary: input.summary ?? `Rollback to revision #${input.targetRevisionId}`,
    });
  }

  async exportSafeJson(): Promise<SafeConfigExportPayload> {
    const snapshot = await this.deps.configRepo.getSnapshot();
    const sanitizedEntries: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(snapshot.entries)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        continue;
      }
      sanitizedEntries[k] = stripSecretsForExport(v);
    }

    return {
      format: SAFE_CONFIG_EXPORT_FORMAT,
      version: SAFE_CONFIG_EXPORT_VERSION,
      exportedAt: new Date(this.clock.nowMs()).toISOString(),
      revisionId: snapshot.revisionId,
      entries: sanitizedEntries,
    };
  }

  async importSafeJson(
    rawPayload: unknown,
    options: { expectedRevision?: number; summary?: string } = {},
  ): Promise<ConfigRevision> {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new Error('Invalid Safe JSON export payload: expected object');
    }
    const obj = rawPayload as Record<string, unknown>;
    if (obj.format !== SAFE_CONFIG_EXPORT_FORMAT || obj.version !== SAFE_CONFIG_EXPORT_VERSION) {
      throw new Error('Unsupported Safe JSON config export format or version');
    }
    if (!obj.entries || typeof obj.entries !== 'object' || Array.isArray(obj.entries)) {
      throw new Error('Invalid Safe JSON export payload: entries must be a plain object');
    }

    const entries = obj.entries as Record<string, unknown>;
    for (const [k, v] of Object.entries(entries)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        throw new SecretLeakageError(`Secret key "${k}" rejected during Safe JSON import`);
      }
      assertNoSecretsInValue(k, v);
    }

    return this.updateConfig({
      expectedRevision: options.expectedRevision,
      replaceEntries: entries,
      summary: options.summary ?? `Imported Safe JSON config (source revision #${String(obj.revisionId ?? 'unknown')})`,
    });
  }
}
