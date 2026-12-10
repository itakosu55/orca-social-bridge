import { z } from 'zod';
import type { CanonicalEnvelope } from './envelope.js';
import { isValidOptInBotId } from './webhook-bots.js';

export const LeafOperatorSchema = z.enum([
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'prefix',
  'glob',
  'exists',
]);
export type LeafOperator = z.infer<typeof LeafOperatorSchema>;

export type RuleFieldPath =
  | 'source'
  | 'scope'
  | 'containers.id'
  | 'containers.kind'
  | 'containers.name'
  | 'sender.id'
  | 'sender.domain'
  | 'sender.kind'
  | 'tags'
  | 'signals'
  | `traits.${string}`;

const STATIC_RULE_FIELDS = new Set<string>([
  'source',
  'scope',
  'containers.id',
  'containers.kind',
  'containers.name',
  'sender.id',
  'sender.domain',
  'sender.kind',
  'tags',
  'signals',
]);

export function isValidRuleFieldPath(field: string): field is RuleFieldPath {
  if (STATIC_RULE_FIELDS.has(field)) {
    return true;
  }
  return field.startsWith('traits.') && field.length > 'traits.'.length;
}

export const RuleFieldPathSchema = z
  .string()
  .refine(isValidRuleFieldPath, {
    message: 'Invalid rule field path',
  }) as z.ZodType<RuleFieldPath>;

export const RuleScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
export type RuleScalar = z.infer<typeof RuleScalarSchema>;

export const RuleValueSchema = z.union([RuleScalarSchema, z.array(RuleScalarSchema)]);
export type RuleValue = z.infer<typeof RuleValueSchema>;

export const RuleLeafPredicateSchema = z.object({
  op: LeafOperatorSchema,
  field: RuleFieldPathSchema,
  value: RuleValueSchema.optional(),
  caseInsensitive: z.boolean().optional(),
});
export type RuleLeafPredicate = z.infer<typeof RuleLeafPredicateSchema>;

export type RuleNode =
  | { op: 'all'; rules: RuleNode[] }
  | { op: 'any'; rules: RuleNode[] }
  | { op: 'not'; rule: RuleNode }
  | RuleLeafPredicate;

export const RuleNodeSchema: z.ZodType<RuleNode> = z.lazy(() =>
  z.union([
    z.object({
      op: z.literal('all'),
      rules: z.array(RuleNodeSchema),
    }),
    z.object({
      op: z.literal('any'),
      rules: z.array(RuleNodeSchema),
    }),
    z.object({
      op: z.literal('not'),
      rule: RuleNodeSchema,
    }),
    RuleLeafPredicateSchema,
  ]),
);

export const DebouncePolicySchema = z.object({
  slidingWindowMs: z.number().int().nonnegative(),
  maxWaitMs: z.number().int().nonnegative(),
  immediate: z.boolean().optional(),
  startupGraceMs: z.number().int().nonnegative().optional(),
});
export type DebouncePolicy = z.infer<typeof DebouncePolicySchema>;

export const RoutingActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('drop'),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('store_only'),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('deliver'),
    targetBotId: z
      .string()
      .trim()
      .min(1)
      .refine(isValidOptInBotId, { message: 'Invalid target bot identifier' }),
    webhookRef: z
      .string()
      .trim()
      .min(1)
      .refine(isValidOptInBotId, { message: 'Invalid webhook ref identifier' }),
    debouncePolicy: DebouncePolicySchema.optional(),
    deliverHandled: z.boolean().optional(),
  }),
]);
export type RoutingAction = z.infer<typeof RoutingActionSchema>;

export const RoutingRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  priority: z.number().int(),
  enabled: z.boolean(),
  when: RuleNodeSchema,
  action: RoutingActionSchema,
  description: z.string().optional(),
});
export type RoutingRule = z.infer<typeof RoutingRuleSchema>;

export const RoutingTableSchema = z.object({
  version: z.number().int().positive(),
  defaultAction: RoutingActionSchema,
  rules: z.array(RoutingRuleSchema),
});
export type RoutingTable = z.infer<typeof RoutingTableSchema>;

export interface RuleTraceNode {
  op: 'all' | 'any' | 'not' | LeafOperator;
  matched: boolean;
  field?: RuleFieldPath;
  extractedValues?: Array<string | number | boolean>;
  expected?: RuleValue;
  reason: string;
  children?: RuleTraceNode[];
}

export interface RuleEvaluationResult {
  matched: boolean;
  trace: RuleTraceNode;
}

export interface RoutingRuleEvaluation {
  ruleId: string;
  ruleName: string;
  priority: number;
  enabled: boolean;
  matched: boolean;
  trace?: RuleTraceNode;
}

export interface RoutingDecision {
  action: RoutingAction;
  matchedRuleId: string | null;
  matchedRuleName: string | null;
  usedDefaultAction: boolean;
  evaluations: RoutingRuleEvaluation[];
}

function extractFieldValues(
  envelope: CanonicalEnvelope,
  field: RuleFieldPath,
): Array<string | number | boolean> {
  switch (field) {
    case 'source':
      return [envelope.source];
    case 'scope':
      return [envelope.scope];
    case 'containers.id':
      return envelope.containers.map((c) => c.id);
    case 'containers.kind':
      return envelope.containers.map((c) => c.kind);
    case 'containers.name':
      return envelope.containers
        .map((c) => c.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0);
    case 'sender.id':
      return [envelope.sender.id];
    case 'sender.domain':
      return typeof envelope.sender.domain === 'string' && envelope.sender.domain.length > 0
        ? [envelope.sender.domain]
        : [];
    case 'sender.kind':
      return [envelope.sender.kind];
    case 'tags':
      return [...envelope.tags];
    case 'signals':
      return [...envelope.signals];
    default: {
      if (field.startsWith('traits.')) {
        const key = field.slice('traits.'.length);
        const val = envelope.traits[key];
        if (val === undefined || val === null) {
          return [];
        }
        if (Array.isArray(val)) {
          return val.filter((v): v is string => typeof v === 'string');
        }
        return [val];
      }
      return [];
    }
  }
}

function normalizeScalar(value: string | number | boolean, caseInsensitive: boolean): string | number | boolean {
  if (caseInsensitive && typeof value === 'string') {
    return value.toLowerCase();
  }
  return value;
}

function globToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  // Escape regex metacharacters except '*' and '?' to avoid ReDoS or accidental regex injection.
  let regexStr = '^';
  for (const ch of pattern) {
    if (ch === '*') {
      regexStr += '.*';
    } else if (ch === '?') {
      regexStr += '.';
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, caseInsensitive ? 'i' : '');
}

function evaluateLeafPredicate(
  leaf: RuleLeafPredicate,
  envelope: CanonicalEnvelope,
): RuleEvaluationResult {
  const values = extractFieldValues(envelope, leaf.field);
  const ci = leaf.caseInsensitive === true;

  if (leaf.op === 'exists') {
    const expectExists = leaf.value === false ? false : true;
    const hasValue = values.length > 0;
    const matched = expectExists ? hasValue : !hasValue;
    return {
      matched,
      trace: {
        op: 'exists',
        field: leaf.field,
        extractedValues: values,
        expected: expectExists,
        matched,
        reason: matched
          ? `field "${leaf.field}" ${expectExists ? 'exists' : 'is absent'}`
          : `field "${leaf.field}" ${expectExists ? 'is absent' : 'exists'}`,
      },
    };
  }

  const expected = leaf.value;
  if (expected === undefined) {
    return {
      matched: false,
      trace: {
        op: leaf.op,
        field: leaf.field,
        extractedValues: values,
        matched: false,
        reason: `operator "${leaf.op}" requires a comparison value`,
      },
    };
  }

  switch (leaf.op) {
    case 'eq': {
      const target = Array.isArray(expected) ? expected[0] : expected;
      if (target === undefined) {
        return {
          matched: false,
          trace: { op: 'eq', field: leaf.field, extractedValues: values, expected, matched: false, reason: 'empty target' },
        };
      }
      const normTarget = normalizeScalar(target, ci);
      const matched = values.some((v) => normalizeScalar(v, ci) === normTarget);
      return {
        matched,
        trace: {
          op: 'eq',
          field: leaf.field,
          extractedValues: values,
          expected,
          matched,
          reason: matched ? `${leaf.field} matched eq ${String(target)}` : `${leaf.field} did not equal ${String(target)}`,
        },
      };
    }

    case 'neq': {
      const target = Array.isArray(expected) ? expected[0] : expected;
      if (target === undefined) {
        return {
          matched: true,
          trace: { op: 'neq', field: leaf.field, extractedValues: values, expected, matched: true, reason: 'empty target' },
        };
      }
      const normTarget = normalizeScalar(target, ci);
      const matched = values.every((v) => normalizeScalar(v, ci) !== normTarget);
      return {
        matched,
        trace: {
          op: 'neq',
          field: leaf.field,
          extractedValues: values,
          expected,
          matched,
          reason: matched ? `${leaf.field} excluded ${String(target)}` : `${leaf.field} contained ${String(target)}`,
        },
      };
    }

    case 'in': {
      const list = Array.isArray(expected) ? expected : [expected];
      const normSet = new Set(list.map((v) => normalizeScalar(v, ci)));
      const matched = values.some((v) => normSet.has(normalizeScalar(v, ci)));
      return {
        matched,
        trace: {
          op: 'in',
          field: leaf.field,
          extractedValues: values,
          expected: list,
          matched,
          reason: matched ? `${leaf.field} matched in-set` : `${leaf.field} not in allowed set`,
        },
      };
    }

    case 'not_in': {
      const list = Array.isArray(expected) ? expected : [expected];
      const normSet = new Set(list.map((v) => normalizeScalar(v, ci)));
      const matched = values.every((v) => !normSet.has(normalizeScalar(v, ci)));
      return {
        matched,
        trace: {
          op: 'not_in',
          field: leaf.field,
          extractedValues: values,
          expected: list,
          matched,
          reason: matched ? `${leaf.field} has no forbidden values` : `${leaf.field} hit forbidden value`,
        },
      };
    }

    case 'contains': {
      const needle = String(Array.isArray(expected) ? expected[0] ?? '' : expected);
      const normNeedle = ci ? needle.toLowerCase() : needle;
      const matched =
        normNeedle.length > 0 &&
        values.some((v) => {
          const hay = ci ? String(v).toLowerCase() : String(v);
          return hay.includes(normNeedle);
        });
      return {
        matched,
        trace: {
          op: 'contains',
          field: leaf.field,
          extractedValues: values,
          expected: needle,
          matched,
          reason: matched ? `${leaf.field} contains "${needle}"` : `${leaf.field} does not contain "${needle}"`,
        },
      };
    }

    case 'prefix': {
      const prefix = String(Array.isArray(expected) ? expected[0] ?? '' : expected);
      const normPrefix = ci ? prefix.toLowerCase() : prefix;
      const matched = values.some((v) => {
        const str = ci ? String(v).toLowerCase() : String(v);
        return str.startsWith(normPrefix);
      });
      return {
        matched,
        trace: {
          op: 'prefix',
          field: leaf.field,
          extractedValues: values,
          expected: prefix,
          matched,
          reason: matched ? `${leaf.field} starts with "${prefix}"` : `${leaf.field} does not start with "${prefix}"`,
        },
      };
    }

    case 'glob': {
      const patterns = Array.isArray(expected) ? expected.map(String) : [String(expected)];
      const regexes = patterns.map((p) => globToRegExp(p, ci));
      const matched = values.some((v) => regexes.some((rx) => rx.test(String(v))));
      return {
        matched,
        trace: {
          op: 'glob',
          field: leaf.field,
          extractedValues: values,
          expected,
          matched,
          reason: matched ? `${leaf.field} matched glob` : `${leaf.field} did not match glob`,
        },
      };
    }
  }
}

/**
 * Pure, platform-agnostic evaluator for RuleNode AST against a CanonicalEnvelope.
 */
export function evaluateRule(node: RuleNode, envelope: CanonicalEnvelope): RuleEvaluationResult {
  if (node.op === 'all') {
    const children: RuleTraceNode[] = [];
    let matched = true;
    for (const child of node.rules) {
      const res = evaluateRule(child, envelope);
      children.push(res.trace);
      if (!res.matched) {
        matched = false;
      }
    }
    return {
      matched,
      trace: {
        op: 'all',
        matched,
        reason: matched ? `all ${node.rules.length} conditions matched` : 'at least one condition in "all" failed',
        children,
      },
    };
  }

  if (node.op === 'any') {
    const children: RuleTraceNode[] = [];
    let matched = false;
    for (const child of node.rules) {
      const res = evaluateRule(child, envelope);
      children.push(res.trace);
      if (res.matched) {
        matched = true;
      }
    }
    return {
      matched,
      trace: {
        op: 'any',
        matched,
        reason: matched ? 'at least one condition in "any" matched' : 'no condition in "any" matched',
        children,
      },
    };
  }

  if (node.op === 'not') {
    const inner = evaluateRule(node.rule, envelope);
    const matched = !inner.matched;
    return {
      matched,
      trace: {
        op: 'not',
        matched,
        reason: matched ? 'negated condition was false' : 'negated condition was true',
        children: [inner.trace],
      },
    };
  }

  return evaluateLeafPredicate(node, envelope);
}

/**
 * Evaluates an ordered RoutingTable (highest priority first; declaration order breaks ties).
 */
export function evaluateRoutingTable(
  table: RoutingTable,
  envelope: CanonicalEnvelope,
): RoutingDecision {
  const ordered = table.rules
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => (b.rule.priority !== a.rule.priority ? b.rule.priority - a.rule.priority : a.index - b.index));

  const evaluations: RoutingRuleEvaluation[] = [];
  let winner: RoutingRule | null = null;

  for (const { rule } of ordered) {
    if (!rule.enabled) {
      evaluations.push({
        ruleId: rule.id,
        ruleName: rule.name,
        priority: rule.priority,
        enabled: false,
        matched: false,
      });
      continue;
    }

    const result = evaluateRule(rule.when, envelope);
    evaluations.push({
      ruleId: rule.id,
      ruleName: rule.name,
      priority: rule.priority,
      enabled: true,
      matched: result.matched,
      trace: result.trace,
    });

    if (!winner && result.matched) {
      winner = rule;
    }
  }

  if (winner) {
    return {
      action: winner.action,
      matchedRuleId: winner.id,
      matchedRuleName: winner.name,
      usedDefaultAction: false,
      evaluations,
    };
  }

  return {
    action: table.defaultAction,
    matchedRuleId: null,
    matchedRuleName: null,
    usedDefaultAction: true,
    evaluations,
  };
}

export function parseRoutingTable(input: unknown): RoutingTable {
  return RoutingTableSchema.parse(input);
}
