/** Domain mapping and retained draft shape shared by native and state editors. */
import type { Recovery } from '@/shared/lib/knowledge-recovery';
export type Kind = 'documents' | 'initiatives';
export type Knowledge = {
  id: string;
  title?: string;
  body?: string;
  name?: string;
  description?: string;
  status?: string;
  project_id?: string | null;
  initiative_id?: string | null;
  project_ids?: string[];
  owner_id?: string | null;
  owner_source_id?: string | null;
  target_date?: string | null;
  version: number;
  updated_at: string;
  archived_at: string | null;
};
export type KnowledgeInput =
  | { title: string; body: string; project_id: string | null; initiative_id: string | null }
  | {
      name: string;
      description: string;
      status: string;
      owner_id: string | null;
      target_date: string | null;
      project_ids: string[];
    };
export function knowledgeInput(kind: Kind, draft: KnowledgeDraft): KnowledgeInput {
  return kind === 'documents'
    ? {
        title: draft.title.trim(),
        body: draft.body,
        project_id: draft.project_id,
        initiative_id: draft.initiative_id,
      }
    : {
        name: draft.title.trim(),
        description: draft.body,
        status: draft.status,
        owner_id: draft.owner_id,
        target_date: draft.target_date || null,
        project_ids: [...draft.project_ids],
      };
}
export type KnowledgeDraft = {
  title: string;
  body: string;
  project_id: string | null;
  initiative_id: string | null;
  project_ids: string[];
  owner_id: string | null;
  target_date: string;
  status: string;
  version: number;
  revision: string;
  attempt?: { key: string; input: KnowledgeInput };
};
export const fromServer = (row?: Knowledge): KnowledgeDraft => ({
  title: row?.title ?? row?.name ?? '',
  body: row?.body ?? row?.description ?? '',
  project_id: row?.project_id ?? null,
  initiative_id: row?.initiative_id ?? null,
  project_ids: row?.project_ids ?? [],
  owner_id: row?.owner_id ?? row?.owner_source_id ?? null,
  target_date: row?.target_date ?? '',
  status: row?.status ?? 'planned',
  version: row?.version ?? 0,
  revision: crypto.randomUUID(),
});
const nullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';
function parseInput(value: unknown): KnowledgeInput | null {
  if (!value || typeof value !== 'object') return null;
  if (
    'title' in value &&
    typeof value.title === 'string' &&
    'body' in value &&
    typeof value.body === 'string' &&
    'project_id' in value &&
    nullableString(value.project_id) &&
    'initiative_id' in value &&
    nullableString(value.initiative_id) &&
    Object.keys(value).length === 4
  )
    return {
      title: value.title,
      body: value.body,
      project_id: value.project_id,
      initiative_id: value.initiative_id,
    };
  if (
    'name' in value &&
    typeof value.name === 'string' &&
    'description' in value &&
    typeof value.description === 'string' &&
    'status' in value &&
    typeof value.status === 'string' &&
    'owner_id' in value &&
    nullableString(value.owner_id) &&
    'target_date' in value &&
    nullableString(value.target_date) &&
    'project_ids' in value &&
    Array.isArray(value.project_ids) &&
    value.project_ids.every((id: unknown): id is string => typeof id === 'string') &&
    Object.keys(value).length === 6
  )
    return {
      name: value.name,
      description: value.description,
      status: value.status,
      owner_id: value.owner_id,
      target_date: value.target_date,
      project_ids: value.project_ids,
    };
  return null;
}
export function restore(
  persistence: Pick<Recovery, 'getItem'>,
  key: string,
  row?: Knowledge,
): KnowledgeDraft {
  try {
    const value: unknown = JSON.parse(persistence.getItem(key) ?? 'null');
    if (
      !value ||
      typeof value !== 'object' ||
      !('title' in value) ||
      typeof value.title !== 'string' ||
      value.title.length > 300 ||
      !('body' in value) ||
      typeof value.body !== 'string' ||
      value.body.length > 4 * 1024 * 1024 ||
      !('version' in value) ||
      typeof value.version !== 'number' ||
      !Number.isSafeInteger(value.version) ||
      !('revision' in value) ||
      typeof value.revision !== 'string' ||
      !('project_ids' in value) ||
      !Array.isArray(value.project_ids) ||
      !value.project_ids.every((id: unknown): id is string => typeof id === 'string')
    )
      return fromServer(row);
    const project_id = 'project_id' in value ? value.project_id : null;
    const initiative_id = 'initiative_id' in value ? value.initiative_id : null;
    const owner_id = 'owner_id' in value ? value.owner_id : null;
    const target_date = 'target_date' in value ? value.target_date : '';
    const status = 'status' in value ? value.status : 'planned';
    if (
      !nullableString(project_id) ||
      !nullableString(initiative_id) ||
      !nullableString(owner_id) ||
      typeof target_date !== 'string' ||
      typeof status !== 'string'
    )
      return fromServer(row);
    let attempt: KnowledgeDraft['attempt'];
    if ('attempt' in value && value.attempt !== undefined) {
      const retained = value.attempt;
      if (
        !retained ||
        typeof retained !== 'object' ||
        !('key' in retained) ||
        typeof retained.key !== 'string' ||
        !retained.key ||
        !('input' in retained)
      )
        return fromServer(row);
      const input = parseInput(retained.input);
      if (!input) return fromServer(row);
      attempt = { key: retained.key, input };
    }
    return {
      title: value.title,
      body: value.body,
      version: value.version,
      revision: value.revision,
      project_ids: value.project_ids,
      project_id,
      initiative_id,
      owner_id,
      target_date,
      status,
      ...(attempt ? { attempt } : {}),
    };
  } catch {}
  return fromServer(row);
}

/** Validate the server conflict row before it becomes a fresh editable baseline. */
export function isKnowledge(value: unknown): value is Knowledge {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    Boolean(value.id) &&
    'version' in value &&
    typeof value.version === 'number' &&
    Number.isSafeInteger(value.version) &&
    'updated_at' in value &&
    typeof value.updated_at === 'string' &&
    'archived_at' in value &&
    nullableString(value.archived_at) &&
    (('title' in value &&
      typeof value.title === 'string' &&
      'body' in value &&
      typeof value.body === 'string') ||
      ('name' in value &&
        typeof value.name === 'string' &&
        'description' in value &&
        typeof value.description === 'string')) &&
    (!('title' in value) || value.title === undefined || typeof value.title === 'string') &&
    (!('body' in value) || value.body === undefined || typeof value.body === 'string') &&
    (!('name' in value) || value.name === undefined || typeof value.name === 'string') &&
    (!('description' in value) ||
      value.description === undefined ||
      typeof value.description === 'string') &&
    (!('status' in value) || value.status === undefined || typeof value.status === 'string') &&
    (!('project_id' in value) ||
      value.project_id === undefined ||
      nullableString(value.project_id)) &&
    (!('initiative_id' in value) ||
      value.initiative_id === undefined ||
      nullableString(value.initiative_id)) &&
    (!('owner_id' in value) || value.owner_id === undefined || nullableString(value.owner_id)) &&
    (!('owner_source_id' in value) ||
      value.owner_source_id === undefined ||
      nullableString(value.owner_source_id)) &&
    (!('target_date' in value) ||
      value.target_date === undefined ||
      nullableString(value.target_date)) &&
    (!('project_ids' in value) ||
      value.project_ids === undefined ||
      (Array.isArray(value.project_ids) &&
        value.project_ids.every((id: unknown) => typeof id === 'string'))),
  );
}

export function knowledgeWriteError(
  sent: KnowledgeDraft,
  result: Knowledge,
  rowId?: string,
): string | null {
  if (!isKnowledge(result))
    return 'The server returned an invalid knowledge record. Your draft is retained.';
  if (rowId && result.id !== rowId)
    return 'The server returned a different object. Your draft is retained.';
  return Number.isSafeInteger(result.version) && result.version > sent.version
    ? null
    : 'The server did not advance the document version. Your draft is retained.';
}
