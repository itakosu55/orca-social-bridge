import { z } from 'zod';

export type SourceType = 'discord' | 'google_chat' | 'gmail' | 'cle' | (string & {});

export const EnvelopeScopeSchema = z.enum([
  'direct',
  'group_direct',
  'room',
  'broadcast',
  'assignment',
]);
export type EnvelopeScope = z.infer<typeof EnvelopeScopeSchema>;

export const ContainerRefSchema = z.object({
  kind: z.string().min(1),
  id: z.string().min(1),
  name: z.string().optional(),
});
export type ContainerRef = z.infer<typeof ContainerRefSchema>;

export const SenderKindSchema = z.enum(['owner', 'human', 'bot', 'system']);
export type SenderKind = z.infer<typeof SenderKindSchema>;

export const SenderRefSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  handle: z.string().optional(),
  address: z.string().optional(),
  domain: z.string().optional(),
  kind: SenderKindSchema,
});
export type SenderRef = z.infer<typeof SenderRefSchema>;

export const AttentionSignalSchema = z.enum([
  'direct_message',
  'direct_mention',
  'group_mention',
  'reply_to_owner',
  'urgent',
  'deadline_updated',
  'activity_only',
]);
export type AttentionSignal = z.infer<typeof AttentionSignalSchema>;

export const AttachmentRefSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  contentType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  localPath: z.string().optional(),
  downloadStatus: z.enum(['pending', 'downloaded', 'skipped', 'failed']).optional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const ReplyReferenceSchema = z.object({
  itemId: z.string().min(1),
  authorName: z.string().optional(),
  preview: z.string().optional(),
});
export type ReplyReference = z.infer<typeof ReplyReferenceSchema>;

export const EnvelopeContentSchema = z.object({
  rawText: z.string(),
  normalizedText: z.string(),
  resolvedText: z.string().optional(),
  replyTo: ReplyReferenceSchema.optional(),
  attachments: z.array(AttachmentRefSchema),
});
export type EnvelopeContent = z.infer<typeof EnvelopeContentSchema>;

export const TraitValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);
export type TraitValue = z.infer<typeof TraitValueSchema>;

export const EnvelopeTimestampsSchema = z.object({
  occurredAt: z.string().min(1),
  capturedAt: z.string().min(1),
});
export type EnvelopeTimestamps = z.infer<typeof EnvelopeTimestampsSchema>;

export const CanonicalEnvelopeSchema = z.object({
  source: z.string().min(1) as z.ZodType<SourceType>,
  itemKey: z.string().min(1),
  conversationKey: z.string().min(1),
  scope: EnvelopeScopeSchema,
  containers: z.array(ContainerRefSchema),
  sender: SenderRefSchema,
  tags: z.array(z.string()),
  signals: z.array(AttentionSignalSchema),
  content: EnvelopeContentSchema,
  traits: z.record(z.string(), TraitValueSchema),
  timestamps: EnvelopeTimestampsSchema,
  jumpUrl: z.string().optional(),
});
export type CanonicalEnvelope = z.infer<typeof CanonicalEnvelopeSchema>;

export const ConversationThreadSchema = z.object({
  conversationKey: z.string().min(1),
  source: z.string().min(1) as z.ZodType<SourceType>,
  scope: EnvelopeScopeSchema,
  containers: z.array(ContainerRefSchema),
  title: z.string().optional(),
  tags: z.array(z.string()),
  lastItemKey: z.string().optional(),
  lastOccurredAt: z.string().optional(),
  jumpUrl: z.string().optional(),
});
export type ConversationThread = z.infer<typeof ConversationThreadSchema>;

/**
 * Validates and normalizes an untrusted input into a CanonicalEnvelope.
 */
export function parseCanonicalEnvelope(input: unknown): CanonicalEnvelope {
  return CanonicalEnvelopeSchema.parse(input);
}

/**
 * Selects the single canonical display text without duplicating raw and resolved copies.
 */
export function extractBestEnvelopeText(envelope: CanonicalEnvelope): string {
  const resolved = envelope.content.resolvedText?.trim();
  if (resolved && resolved.length > 0) {
    return resolved;
  }
  const normalized = envelope.content.normalizedText.trim();
  if (normalized.length > 0) {
    return normalized;
  }
  return envelope.content.rawText;
}

/**
 * Derives a ConversationThread summary from a CanonicalEnvelope.
 */
export function deriveConversationThread(envelope: CanonicalEnvelope): ConversationThread {
  const leafContainer = envelope.containers.at(-1);
  const title = leafContainer?.name ?? envelope.sender.displayName;
  return {
    conversationKey: envelope.conversationKey,
    source: envelope.source,
    scope: envelope.scope,
    containers: envelope.containers.map((c) => ({ ...c })),
    title,
    tags: [...envelope.tags],
    lastItemKey: envelope.itemKey,
    lastOccurredAt: envelope.timestamps.occurredAt,
    ...(envelope.jumpUrl ? { jumpUrl: envelope.jumpUrl } : {}),
  };
}
