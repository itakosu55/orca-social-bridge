import * as React from 'react';
import type {
  LeafOperator,
  RuleFieldPath,
  RuleLeafPredicate,
  RuleNode,
  RuleScalar,
  RuleValue,
  SourceManifest,
} from '@orca-social-bridge/domain';
import { Plus, Trash2 } from 'lucide-react';
import type { ObservedEntitiesPayload } from '@/api/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/select';

export interface DynamicFieldDescriptor {
  field: RuleFieldPath;
  label: string;
  group: string;
  valueType: 'string' | 'number' | 'boolean' | 'string_array';
  description?: string;
}

const LEAF_OPERATORS: Array<{ value: LeafOperator; label: string }> = [
  { value: 'eq', label: 'eq (=)' },
  { value: 'neq', label: 'neq (!=)' },
  { value: 'in', label: 'in (list)' },
  { value: 'not_in', label: 'not_in (list)' },
  { value: 'contains', label: 'contains' },
  { value: 'prefix', label: 'prefix' },
  { value: 'glob', label: 'glob (*)' },
  { value: 'exists', label: 'exists' },
];

const COMMON_FIELD_DESCRIPTORS: DynamicFieldDescriptor[] = [
  { field: 'source', label: 'source', group: 'Envelope', valueType: 'string' },
  { field: 'scope', label: 'scope', group: 'Envelope', valueType: 'string' },
  { field: 'containers.id', label: 'containers.id', group: 'Containers', valueType: 'string' },
  { field: 'containers.kind', label: 'containers.kind', group: 'Containers', valueType: 'string' },
  { field: 'containers.name', label: 'containers.name', group: 'Containers', valueType: 'string' },
  { field: 'sender.id', label: 'sender.id', group: 'Sender', valueType: 'string' },
  { field: 'sender.domain', label: 'sender.domain', group: 'Sender', valueType: 'string' },
  { field: 'sender.kind', label: 'sender.kind', group: 'Sender', valueType: 'string' },
  { field: 'tags', label: 'tags', group: 'Labels & Signals', valueType: 'string_array' },
  { field: 'signals', label: 'signals', group: 'Labels & Signals', valueType: 'string_array' },
];

export function buildFieldCatalog(manifests: SourceManifest[]): DynamicFieldDescriptor[] {
  const fields: DynamicFieldDescriptor[] = [...COMMON_FIELD_DESCRIPTORS];
  const seenTraitKeys = new Set<string>();
  for (const manifest of manifests) {
    for (const trait of manifest.traitDefinitions) {
      const fieldPath = `traits.${trait.key}` as RuleFieldPath;
      if (seenTraitKeys.has(fieldPath)) continue;
      seenTraitKeys.add(fieldPath);
      fields.push({
        field: fieldPath,
        label: `${manifest.displayName}: ${trait.label} (${fieldPath})`,
        group: `Traits (${manifest.source})`,
        valueType: trait.valueType,
        description: trait.description,
      });
    }
  }
  return fields;
}

export function getCandidateValuesForField(
  field: RuleFieldPath,
  manifests: SourceManifest[],
  observed?: ObservedEntitiesPayload,
): Array<{ value: string; label: string }> {
  switch (field) {
    case 'source':
      return manifests.map((m) => ({ value: m.source, label: `${m.displayName} (${m.source})` }));
    case 'scope':
      return [
        { value: 'direct', label: 'direct' },
        { value: 'group_direct', label: 'group_direct' },
        { value: 'room', label: 'room' },
        { value: 'broadcast', label: 'broadcast' },
        { value: 'assignment', label: 'assignment' },
      ];
    case 'sender.kind':
      return [
        { value: 'human', label: 'human' },
        { value: 'bot', label: 'bot' },
        { value: 'system', label: 'system' },
        { value: 'owner', label: 'owner' },
      ];
    case 'signals':
      return [
        'direct_message',
        'direct_mention',
        'group_mention',
        'reply_to_owner',
        'urgent',
        'deadline_updated',
        'activity_only',
      ].map((s) => ({ value: s, label: s }));
    case 'containers.kind': {
      const kinds = new Set<string>();
      for (const m of manifests) {
        for (const k of m.containerKinds) kinds.add(k);
      }
      return [...kinds].map((k) => ({ value: k, label: k }));
    }
    case 'containers.id': {
      const out: Array<{ value: string; label: string }> = [];
      for (const s of observed?.spaces ?? []) {
        out.push({ value: s.id, label: `[${s.source}] ${s.name ?? s.id}` });
      }
      for (const c of observed?.channels ?? []) {
        out.push({ value: c.id, label: `[${c.source}] #${c.name ?? c.id}` });
      }
      for (const course of observed?.cleCourses ?? []) {
        out.push({ value: course.courseId, label: `[cle] ${course.title}` });
      }
      return out.slice(0, 80);
    }
    case 'containers.name': {
      const out: Array<{ value: string; label: string }> = [];
      for (const s of observed?.spaces ?? []) {
        if (s.name) out.push({ value: s.name, label: `[${s.source}] ${s.name}` });
      }
      for (const c of observed?.channels ?? []) {
        if (c.name) out.push({ value: c.name, label: `[${c.source}] ${c.name}` });
      }
      for (const course of observed?.cleCourses ?? []) {
        out.push({ value: course.title, label: `[cle] ${course.title}` });
      }
      return out.slice(0, 80);
    }
    case 'tags': {
      const out: Array<{ value: string; label: string }> = (observed?.tags ?? []).map((t) => ({
        value: t,
        label: t,
      }));
      for (const r of observed?.roles ?? []) {
        out.push({ value: `role:${r.id}`, label: `role:${r.name}` });
      }
      return out.slice(0, 80);
    }
    default:
      return [];
  }
}

function formatRuleValueToInput(value: RuleValue | undefined): string {
  if (value === undefined) return '';
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  return String(value);
}

function parseInputToRuleValue(
  raw: string,
  op: LeafOperator,
  valueType: DynamicFieldDescriptor['valueType'],
): RuleValue | undefined {
  if (op === 'exists') {
    return raw.trim().toLowerCase() !== 'false';
  }
  const parseScalar = (token: string): RuleScalar => {
    const trimmed = token.trim();
    if (valueType === 'boolean') {
      return trimmed.toLowerCase() === 'true';
    }
    if (valueType === 'number' && trimmed !== '' && Number.isFinite(Number(trimmed))) {
      return Number(trimmed);
    }
    return trimmed;
  };
  if (op === 'in' || op === 'not_in') {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map(parseScalar);
  }
  return parseScalar(raw);
}

interface RuleNodeEditorProps {
  node: RuleNode;
  onChange: (next: RuleNode) => void;
  onRemove?: () => void;
  manifests: SourceManifest[];
  observed?: ObservedEntitiesPayload;
  depth?: number;
}

export function RuleNodeEditor({
  node,
  onChange,
  onRemove,
  manifests,
  observed,
  depth = 0,
}: RuleNodeEditorProps) {
  const fieldCatalog = React.useMemo(() => buildFieldCatalog(manifests), [manifests]);
  const datalistId = React.useId();

  if (node.op === 'all' || node.op === 'any') {
    return (
      <div className="rounded-md border border-border bg-muted/25 p-2.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge variant="info">{node.op.toUpperCase()}</Badge>
            <NativeSelect
              aria-label="Combinator type"
              className="w-32 sm:w-28 h-10 md:h-7 text-base md:text-[11px]"
              value={node.op}
              onChange={(e) => {
                const nextOp = e.target.value as 'all' | 'any';
                onChange({ op: nextOp, rules: node.rules });
              }}
            >
              <option value="all">ALL (AND)</option>
              <option value="any">ANY (OR)</option>
            </NativeSelect>
            <span className="text-[11px] text-muted-foreground">
              {node.rules.length} condition(s)
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                onChange({
                  ...node,
                  rules: [
                    ...node.rules,
                    {
                      op: 'eq',
                      field: 'source',
                      value: manifests[0]?.source ?? 'discord',
                    },
                  ],
                })
              }
            >
              <Plus className="h-3 w-3" />
              条件追加
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                onChange({
                  ...node,
                  rules: [
                    ...node.rules,
                    { op: 'any', rules: [{ op: 'eq', field: 'scope', value: 'direct' }] },
                  ],
                })
              }
            >
              <Plus className="h-3 w-3" />
              グループ
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                onChange({
                  ...node,
                  rules: [
                    ...node.rules,
                    { op: 'not', rule: { op: 'eq', field: 'sender.kind', value: 'bot' } },
                  ],
                })
              }
            >
              + NOT
            </Button>
            {onRemove && (
              <Button size="sm" variant="ghost" onClick={onRemove} aria-label="Remove group">
                <Trash2 className="h-3 w-3 text-destructive" />
              </Button>
            )}
          </div>
        </div>

        <div className="space-y-2 pl-2 sm:pl-3 border-l-2 border-border">
          {node.rules.length === 0 ? (
            <div className="text-[11px] text-muted-foreground py-1">
              条件がありません（「条件追加」で述語を追加してください）。
            </div>
          ) : (
            node.rules.map((child, idx) => (
              <RuleNodeEditor
                key={idx}
                node={child}
                manifests={manifests}
                observed={observed}
                depth={depth + 1}
                onChange={(updated) => {
                  const next = [...node.rules];
                  next[idx] = updated;
                  onChange({ ...node, rules: next });
                }}
                onRemove={() => {
                  onChange({
                    ...node,
                    rules: node.rules.filter((_, i) => i !== idx),
                  });
                }}
              />
            ))
          )}
        </div>
      </div>
    );
  }

  if (node.op === 'not') {
    return (
      <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5 space-y-2">
        <div className="flex items-center justify-between">
          <Badge variant="warn">NOT</Badge>
          {onRemove && (
            <Button size="sm" variant="ghost" onClick={onRemove} aria-label="Remove NOT">
              <Trash2 className="h-3 w-3 text-destructive" />
            </Button>
          )}
        </div>
        <RuleNodeEditor
          node={node.rule}
          manifests={manifests}
          observed={observed}
          depth={depth + 1}
          onChange={(updated) => onChange({ op: 'not', rule: updated })}
        />
      </div>
    );
  }

  // Leaf predicate
  return (
    <RuleLeafPredicateEditor
      leaf={node as RuleLeafPredicate}
      manifests={manifests}
      observed={observed}
      onChange={onChange}
      onRemove={onRemove}
    />
  );
}

interface RuleLeafPredicateEditorProps {
  leaf: RuleLeafPredicate;
  manifests: SourceManifest[];
  observed?: ObservedEntitiesPayload;
  onChange: (next: RuleNode) => void;
  onRemove?: () => void;
}

function RuleLeafPredicateEditor({
  leaf,
  manifests,
  observed,
  onChange,
  onRemove,
}: RuleLeafPredicateEditorProps) {
  const fieldCatalog = React.useMemo(() => buildFieldCatalog(manifests), [manifests]);
  const datalistId = React.useId();
  const descriptor = fieldCatalog.find((d) => d.field === leaf.field);
  const candidates = getCandidateValuesForField(leaf.field, manifests, observed);
  const valueType = descriptor?.valueType ?? 'string';

  const formattedValue = formatRuleValueToInput(leaf.value);
  const [rawInput, setRawInput] = React.useState(formattedValue);

  React.useEffect(() => {
    const parsedCurrent = parseInputToRuleValue(rawInput, leaf.op, valueType);
    if (JSON.stringify(parsedCurrent) !== JSON.stringify(leaf.value)) {
      setRawInput(formattedValue);
    }
    // Only re-sync from external prop updates when leaf.value / leaf.op / valueType change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formattedValue, leaf.op, valueType]);

  return (
    <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-stretch sm:items-center gap-2 sm:gap-1.5 rounded-md border border-border bg-card p-2.5 sm:p-2">
      <NativeSelect
        aria-label="Predicate field"
        className="w-full sm:w-48 h-10 md:h-7 text-base md:text-[11px]"
        value={leaf.field}
        onChange={(e) => {
          const nextField = e.target.value as RuleFieldPath;
          const nextDescriptor = fieldCatalog.find((d) => d.field === nextField);
          const nextValueType = nextDescriptor?.valueType ?? 'string';
          onChange({
            ...leaf,
            field: nextField,
            ...(leaf.op !== 'exists'
              ? { value: parseInputToRuleValue(rawInput, leaf.op, nextValueType) }
              : {}),
          });
        }}
      >
        {!descriptor && <option value={leaf.field}>{leaf.field}</option>}
        {fieldCatalog.map((f) => (
          <option key={f.field} value={f.field}>
            {f.label}
          </option>
        ))}
      </NativeSelect>

      <NativeSelect
        aria-label="Predicate operator"
        className="w-full sm:w-28 h-10 md:h-7 text-base md:text-[11px]"
        value={leaf.op}
        onChange={(e) => {
          const nextOp = e.target.value as LeafOperator;
          if (nextOp === 'exists') {
            onChange({ op: 'exists', field: leaf.field, value: true });
          } else {
            const nextValue = parseInputToRuleValue(rawInput, nextOp, valueType);
            onChange({ ...leaf, op: nextOp, value: nextValue });
          }
        }}
      >
        {LEAF_OPERATORS.map((op) => (
          <option key={op.value} value={op.value}>
            {op.label}
          </option>
        ))}
      </NativeSelect>

      {leaf.op === 'exists' ? (
        <NativeSelect
          aria-label="Exists value"
          className="w-full sm:w-28 h-10 md:h-7 text-base md:text-[11px]"
          value={leaf.value === false ? 'false' : 'true'}
          onChange={(e) => onChange({ ...leaf, value: e.target.value === 'true' })}
        >
          <option value="true">exists (true)</option>
          <option value="false">absent (false)</option>
        </NativeSelect>
      ) : (
        <>
          <Input
            aria-label="Predicate value"
            className="w-full sm:flex-1 sm:min-w-[160px] h-10 md:h-7 text-base md:text-[11px] font-mono"
            list={candidates.length > 0 ? datalistId : undefined}
            placeholder={
              leaf.op === 'in' || leaf.op === 'not_in'
                ? 'comma-separated values'
                : 'value'
            }
            value={rawInput}
            onChange={(e) => {
              const nextRaw = e.target.value;
              setRawInput(nextRaw);
              onChange({
                ...leaf,
                value: parseInputToRuleValue(nextRaw, leaf.op, valueType),
              });
            }}
          />
          {candidates.length > 0 && (
            <datalist id={datalistId}>
              {candidates.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </datalist>
          )}
        </>
      )}

      <div className="flex items-center justify-between sm:contents">
        <label className="inline-flex items-center gap-1.5 text-xs sm:text-[11px] text-muted-foreground px-1 min-h-9 sm:min-h-0">
          <input
            type="checkbox"
            checked={leaf.caseInsensitive === true}
            onChange={(e) => onChange({ ...leaf, caseInsensitive: e.target.checked || undefined })}
          />
          <span>ci</span>
        </label>

        {onRemove && (
          <Button size="sm" variant="ghost" onClick={onRemove} aria-label="Remove predicate">
            <Trash2 className="h-3.5 w-3.5 sm:h-3 sm:w-3 text-destructive" />
          </Button>
        )}
      </div>
    </div>
  );
}
