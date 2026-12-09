import { z } from 'zod';

export const SourceIngestionModeSchema = z.enum(['push', 'poll', 'hybrid']);
export type SourceIngestionMode = z.infer<typeof SourceIngestionModeSchema>;

export type SourceAuthKind =
  | 'cdp'
  | 'oauth2'
  | 'webhook_token'
  | 'session_cookie'
  | 'api_key'
  | 'none'
  | (string & {});

export const TraitValueTypeSchema = z.enum(['string', 'number', 'boolean', 'string_array']);
export type TraitValueType = z.infer<typeof TraitValueTypeSchema>;

export const TraitDefinitionSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  valueType: TraitValueTypeSchema,
  optionsSource: z.string().min(1).optional(),
  description: z.string().optional(),
});
export type TraitDefinition = z.infer<typeof TraitDefinitionSchema>;

export const StorageRetentionPolicySchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('full'),
  }),
  z.object({
    mode: z.literal('windowed'),
    retentionDays: z.number().int().positive(),
  }),
  z.object({
    mode: z.literal('metadata_only'),
  }),
]);
export type StorageRetentionPolicy = z.infer<typeof StorageRetentionPolicySchema>;

export const SourceManifestSchema = z.object({
  source: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().optional(),
  mode: SourceIngestionModeSchema,
  authKind: z.string().min(1) as z.ZodType<SourceAuthKind>,
  containerKinds: z.array(z.string().min(1)),
  traitDefinitions: z.array(TraitDefinitionSchema),
  defaultRetentionPolicy: StorageRetentionPolicySchema,
});
export type SourceManifest = z.infer<typeof SourceManifestSchema>;

/**
 * Validates and parses a self-describing source adapter manifest.
 */
export function parseSourceManifest(input: unknown): SourceManifest {
  return SourceManifestSchema.parse(input);
}
