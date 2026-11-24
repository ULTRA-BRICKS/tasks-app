/** Account-scoped Knowledge projection. Legacy conversion is explicit and originals
 * are removed only after the converted copy is durably accepted. No ambient I/O. */
import {
  createDraftPersistence,
  type DraftPersistencePorts,
  type RecoveryDraft,
} from '@ultrabricks/state-toolkit-async/draft-persistence';
import type { DraftRevisionHost } from '@ultrabricks/state-toolkit-async/draft-persistence';
import type { Owner } from './types';
import { acknowledgesCopy } from '../draft-receipt';
import { followsClock, sameClock } from '@ultrabricks/state-toolkit-async/draft-version';
import type { RecoveryDraft as Legacy } from '../draft-persistence';

const namespace = 'tickets-knowledge';
export function ownsKnowledge(key: string, owner: Owner): boolean {
  let parts: string[];
  try {
    parts = key.split(':').map(decodeURIComponent);
  } catch {
    return false;
  }
  return Boolean(
    owner.id &&
    owner.workspace_id &&
    parts.length === 4 &&
    parts[0] === 'input-draft' &&
    parts[1] === owner.workspace_id &&
    parts[2] === owner.id &&
    /^knowledge:(documents|initiatives):[^:]+$/.test(parts[3] ?? ''),
  );
}
const fields = new Set([
  'title',
  'body',
  'project_id',
  'initiative_id',
  'project_ids',
  'owner_id',
  'target_date',
  'status',
  'version',
  'revision',
  'attempt',
]);
export function knowledgeValue(raw: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return false;
  }
  const sensitive = (v: unknown): boolean =>
    Boolean(
      v &&
      typeof v === 'object' &&
      Object.entries(v).some(
        ([key, item]) => /password|secret|token|authorization|cookie/i.test(key) || sensitive(item),
      ),
    );
  return Boolean(
    value &&
    typeof value === 'object' &&
    'title' in value &&
    typeof value.title === 'string' &&
    value.title.length <= 300 &&
    'body' in value &&
    typeof value.body === 'string' &&
    value.body.length <= 4 * 1024 * 1024 &&
    'version' in value &&
    Number.isSafeInteger(value.version) &&
    'revision' in value &&
    typeof value.revision === 'string' &&
    Object.keys(value).every((key) => fields.has(key)) &&
    !sensitive(value),
  );
}
function legacy(raw: string): Legacy | null {
  let item: unknown;
  try {
    item = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !item ||
    typeof item !== 'object' ||
    'schema' in item ||
    'namespace' in item ||
    !('key' in item) ||
    typeof item.key !== 'string' ||
    !('writer' in item) ||
    typeof item.writer !== 'string' ||
    !('updatedAt' in item) ||
    typeof item.updatedAt !== 'number' ||
    !Number.isFinite(item.updatedAt) ||
    ('valueVersion' in item &&
      (typeof item.valueVersion !== 'string' ||
        !item.valueVersion ||
        item.valueVersion.length > 128)) ||
    ('acknowledgedVersion' in item &&
      (typeof item.acknowledgedVersion !== 'string' ||
        !item.acknowledgedVersion ||
        item.acknowledgedVersion.length > 128)) ||
    ('acknowledgedValue' in item && typeof item.acknowledgedValue !== 'string') ||
    !('path' in item) ||
    typeof item.path !== 'string' ||
    !('value' in item) ||
    (item.value !== null && typeof item.value !== 'string')
  )
    return null;
  const clock: Record<string, number> = {};
  if ('clock' in item) {
    if (!item.clock || typeof item.clock !== 'object' || Array.isArray(item.clock)) return null;
    for (const [key, value] of Object.entries(item.clock)) {
      if (
        !/^[a-zA-Z0-9_-]+$/.test(key) ||
        ['__proto__', 'constructor', 'prototype'].includes(key) ||
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value <= 0
      )
        return null;
      clock[key] = value;
    }
  } else clock['legacy-' + item.writer] = 1;
  if (Object.keys(clock).length === 0) clock['legacy-' + item.writer] = 1;
  return {
    key: item.key,
    writer: item.writer,
    value: item.value,
    updatedAt: item.updatedAt,
    path: item.path,
    clock,
    ...('valueVersion' in item && typeof item.valueVersion === 'string'
      ? { valueVersion: item.valueVersion }
      : {}),
    ...('acknowledgedVersion' in item && typeof item.acknowledgedVersion === 'string'
      ? { acknowledgedVersion: item.acknowledgedVersion }
      : {}),
    ...('acknowledgedValue' in item && typeof item.acknowledgedValue === 'string'
      ? { acknowledgedValue: item.acknowledgedValue }
      : {}),
  };
}
export function createKnowledgeRecovery(
  runtime: DraftRevisionHost,
  owner: Owner,
  ports: DraftPersistencePorts,
) {
  const core = createDraftPersistence(runtime, { namespace, owner, owns: ownsKnowledge, ports });
  const sessionWriter = 'legacy-session-' + ports.uuid();
  const unknown = new Set<string>();
  const accepted = (raw: string | null) => (raw !== null && knowledgeValue(raw) ? raw : null);
  const oldSession = (key: string) => {
    runtime.assertOperationBoundary();
    const raw = ports.session().getItem(key);
    if (raw === null) return null;
    const envelope = legacy(raw);
    const value = envelope?.key === key ? envelope.value : raw;
    if (value !== null && !knowledgeValue(value)) unknown.add(key);
    return accepted(value);
  };
  function migrateLegacy() {
    runtime.assertOperationBoundary();
    const candidates = (() => {
      const source = ports.local(),
        session = ports.session();
      const candidates: { item: Legacy; session?: boolean; remove(): void }[] = [];
      for (let i = 0; i < source.length; i++) {
        const name = source.key(i);
        if (!name?.startsWith('tickets-recovery-v1:')) continue;
        const raw = source.getItem(name),
          item = raw === null ? null : legacy(raw);
        if (
          item &&
          ownsKnowledge(item.key, owner) &&
          name === 'tickets-recovery-v1:' + encodeURIComponent(item.key) + ':' + item.writer
        )
          candidates.push({ item, remove: () => source.removeItem(name) });
        if (!item) {
          try {
            const key = decodeURIComponent(
              name.slice('tickets-recovery-v1:'.length).split(':')[0] ?? '',
            );
            if (ownsKnowledge(key, owner)) unknown.add(key);
          } catch {
            /* Preserve unrecognizable original paths. */
          }
        }
      }
      const names = Array.from({ length: session.length }, (_, i) => session.key(i));
      for (const key of names) {
        if (!key || !ownsKnowledge(key, owner)) continue;
        const raw = session.getItem(key);
        if (raw === null) continue;
        const item = legacy(raw);
        if (item?.key === key)
          candidates.push({ item, session: true, remove: () => session.removeItem(key) });
        else if (knowledgeValue(raw))
          candidates.push({
            session: true,
            item: {
              key,
              value: raw,
              writer: sessionWriter,
              updatedAt: 0,
              path: ports.path(),
              clock: { [sessionWriter]: 1 },
            },
            remove: () => session.removeItem(key),
          });
        else unknown.add(key);
      }
      return candidates;
    })();
    candidates.sort(
      (a, b) =>
        Number(Boolean(b.session)) - Number(Boolean(a.session)) ||
        b.item.updatedAt - a.item.updatedAt,
    );
    for (const candidate of candidates) {
      const old = candidate.item;
      if (old.value === null || !knowledgeValue(old.value)) continue;
      if (
        candidates.some(
          ({ item: ack }) =>
            ack.value === null &&
            acknowledgesCopy(ack, old) &&
            (old.valueVersion !== undefined || followsClock(ack.clock ?? {}, old.clock ?? {})),
        )
      )
        continue;
      const clock = old.clock ?? { ['legacy-' + old.writer]: 1 };
      const path = old.path.split(/[?#]/, 1)[0] ?? '/documents';
      // Imported storage slots get fresh writers. Match the original revision's
      // content and provenance, never the generated physical slot identifier.
      const prior = core.list(owner, true).find((copy) => {
        if (copy.key !== old.key || copy.value !== old.value || copy.updatedAt !== old.updatedAt)
          return false;
        if (old.writer !== sessionWriter) return copy.path === path && sameClock(copy.clock, clock);
        // Raw session values never carried a route; reopening elsewhere cannot change their identity.
        const actors = Object.entries(copy.clock);
        return (
          actors.length === 1 && actors[0]![0].startsWith('legacy-session-') && actors[0]![1] === 1
        );
      });
      const item: RecoveryDraft = {
        schema: 1,
        namespace,
        key: old.key,
        value: old.value,
        writer: 'legacy-' + old.writer,
        valueVersion: old.valueVersion ?? prior?.valueVersion ?? ports.uuid(),
        clock,
        updatedAt: old.updatedAt,
        path,
      };
      if (core.importCopy(item)) candidate.remove();
    }
  }
  return Object.freeze({
    ...core,
    migrateLegacy,
    getItem(key: string) {
      if (!ownsKnowledge(key, owner))
        throw new TypeError('Knowledge draft is outside this account');
      const current = core.getItem(key);
      if (current !== null && !knowledgeValue(current)) {
        unknown.add(key);
        return null;
      }
      return current ?? (core.hasRecord(key) ? null : oldSession(key));
    },
    setItem(key: string, value: string) {
      if (!knowledgeValue(value))
        throw new TypeError('Only nonsensitive Knowledge fields may be retained');
      core.setItem(key, value);
    },
    capture: (key: string) => {
      const copy = core.capture(key);
      return copy?.value !== null && copy?.value !== undefined && knowledgeValue(copy.value)
        ? copy
        : null;
    },
    list: (scope: Owner) =>
      core.list(scope).filter((copy) => copy.value !== null && knowledgeValue(copy.value)),
    restore: (item: RecoveryDraft, scope: Owner) => {
      if (item.value === null || !knowledgeValue(item.value))
        throw new TypeError('Invalid Knowledge projection');
      core.restore(item, scope);
    },
    importCopy: (item: RecoveryDraft) => {
      if (item.value === null || !knowledgeValue(item.value))
        throw new TypeError('Invalid Knowledge projection');
      return core.importCopy(item);
    },
    migrationWarnings: () => [...unknown].map(() => 'Unsupported legacy draft kept unchanged'),
  });
}
