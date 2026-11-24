import { test, expect } from 'bun:test';
import { createKnowledgeEditor } from '../../src/pages/knowledge/editor';
import { restore, type Knowledge, type KnowledgeDraft } from '../../src/pages/knowledge/domain';
const row: Knowledge = {
  id: 'one',
  title: 'Source',
  body: 'Body',
  version: 1,
  updated_at: '',
  archived_at: null,
};
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
test('late exact same-value edit stays dirty and serial property save uses acknowledged version', async () => {
  const first = pending<Knowledge>();
  const sent: Array<{ title: string; project_id: string | null; version: number }> = [];
  const editor = createKnowledgeEditor({
    kind: 'documents',
    initial: row,
    save: async (draft) => {
      sent.push(draft);
      return sent.length === 1
        ? first.promise
        : { ...row, title: draft.title, project_id: draft.project_id, version: 3 };
    },
  });
  editor.change({ title: 'Changed' });
  const flight = editor.save();
  editor.change({ title: 'Temporary' });
  editor.change({ title: 'Changed', project_id: 'project' });
  const queued = editor.save();
  expect(sent).toHaveLength(1);
  first.resolve({ ...row, title: 'Changed', version: 2 });
  await flight;
  await queued;
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ title: 'Changed', project_id: 'project', version: 2 });
  expect(editor.getSnapshot().dirty).toBe(false);
});
test('current error survives with dirty input and retry sends actual current draft', async () => {
  const first = pending<Knowledge>();
  let calls = 0;
  const editor = createKnowledgeEditor({
    kind: 'documents',
    initial: row,
    save: async (draft) => {
      if (++calls === 1) return first.promise;
      return { ...row, title: draft.title, version: 2 };
    },
  });
  editor.change({ title: 'Sent' });
  const flight = editor.save();
  editor.change({ title: 'Current' });
  first.reject(Error('Current transport failure'));
  await flight;
  expect(editor.getSnapshot().error).toBe('Current transport failure');
  expect(editor.getSnapshot().draft.value.title).toBe('Current');
  await editor.save();
  expect(calls).toBe(2);
  expect(editor.getSnapshot().error).toBe(null);
  expect(editor.getSnapshot().dirty).toBe(false);
});
test('acknowledgement does not clear a newer same-value draft without another requested save', async () => {
  const write = pending<Knowledge>();
  const editor = createKnowledgeEditor({
    kind: 'documents',
    initial: row,
    save: () => write.promise,
  });
  editor.change({ title: 'Same' });
  const flight = editor.save();
  editor.change({ title: 'Other' });
  editor.change({ title: 'Same' });
  write.resolve({ ...row, title: 'Same', version: 2 });
  await flight;
  expect(editor.getSnapshot().draft.value.title).toBe('Same');
  expect(editor.getSnapshot().draft.value.version).toBe(2);
  expect(editor.getSnapshot().dirty).toBe(true);
});
test('creation persists one frozen attempt before dispatch, restores it across reload and owns outcome after unmount', async () => {
  const retained: { value: string | null } = { value: null };
  const calls: Array<NonNullable<KnowledgeDraft['attempt']>> = [];
  let acknowledged = 0;
  const delayed = pending<Knowledge>();
  const options = {
    kind: 'documents' as const,
    restore: () => (retained.value ? restore({ getItem: () => retained.value }, 'test') : null),
    persist: (draft: import('../../src/pages/knowledge/domain').KnowledgeDraft, dirty: boolean) => {
      retained.value = dirty ? JSON.stringify(draft) : null;
    },
    save: async (draft: import('../../src/pages/knowledge/domain').KnowledgeDraft) => {
      expect(retained.value).not.toBe(null);
      expect(draft.attempt).toBeDefined();
      if (!draft.attempt) throw Error('Missing persisted attempt');
      calls.push(draft.attempt);
      if (calls.length === 1) throw Error('Ambiguous response');
      await delayed.promise;
      acknowledged++;
      return { ...row, title: draft.title };
    },
  };
  const first = createKnowledgeEditor(options);
  first.change({ title: 'Frozen POST' });
  await first.save();
  expect(calls).toHaveLength(1);
  expect(first.getSnapshot().error).toBe('Ambiguous response');
  expect(retained.value).not.toBe(null);
  const sent = first.getSnapshot().draft.value.attempt;
  if (!sent) throw Error('Expected persisted attempt');
  expect(calls[0]).toEqual(sent);
  expect(sent.input).toEqual({
    title: 'Frozen POST',
    body: '',
    project_id: null,
    initiative_id: null,
  });
  expect(retained.value).toContain(sent.key);
  first.deactivate();
  await Promise.resolve();
  const second = createKnowledgeEditor(options);
  const retry = second.save();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(sent);
  second.deactivate();
  await Promise.resolve();
  delayed.resolve(row);
  await retry;
  expect(acknowledged).toBe(1);
});
test('retained Knowledge parser rejects invalid field and frozen attempt shapes without treating them as a draft', () => {
  const invalid = JSON.stringify({
    title: 'Invalid retained',
    body: 'Body',
    project_id: 42,
    project_ids: [],
    version: 1,
    revision: 'bad',
    attempt: { key: 'key', input: { password: 'secret' } },
  });
  expect(restore({ getItem: () => invalid }, 'test', row).title).toBe('Source');
});
test('a frozen creation attempt rejects further input and every submit entry point persists its attempt first', async () => {
  let sent: KnowledgeDraft | undefined;
  const delayed = pending<Knowledge>();
  const editor = createKnowledgeEditor({
    kind: 'documents',
    save: async (draft) => {
      sent = draft;
      return delayed.promise;
    },
  });
  editor.change({ title: 'Frozen input' });
  const flight = editor.commit();
  expect(sent?.attempt?.input).toEqual({
    title: 'Frozen input',
    body: '',
    project_id: null,
    initiative_id: null,
  });
  editor.change({ title: 'Hijacked input' });
  expect(editor.getSnapshot().draft.value.title).toBe('Frozen input');
  delayed.resolve({ ...row, title: 'Frozen input' });
  await flight;
});
test('rejected notification deactivation leaves creation error cleanup authorized', async () => {
  const { ApiError } = await import('../../src/shared/api/client');
  const editor = createKnowledgeEditor({
    kind: 'documents',
    save: async () => {
      throw new ApiError(422, 'INVALID', 'Invalid title');
    },
  });
  editor.subscribe(() => {
    try {
      editor.deactivate();
    } catch {}
  });
  editor.change({ title: 'Editable' });
  await editor.save();
  expect(editor.getSnapshot().draft.value.attempt).toBeUndefined();
});
test('server conflict discard adopts the full typed metadata while retry preserves local metadata', async () => {
  const { ApiError } = await import('../../src/shared/api/client');
  const server = {
    ...row,
    title: 'Server title',
    project_id: 'server-project',
    status: 'completed',
    owner_id: 'server-owner',
    target_date: '2026-11-01',
    project_ids: ['server-project'],
    version: 4,
  };
  const editor = createKnowledgeEditor({
    kind: 'initiatives',
    initial: row,
    save: async () => {
      throw new ApiError(409, 'CONFLICT', 'Concurrent change', { current: server });
    },
  });
  editor.change({
    title: 'Local title',
    project_id: 'local-project',
    status: 'active',
    owner_id: 'local-owner',
  });
  await editor.save();
  editor.discard();
  expect(editor.getSnapshot().draft.value).toMatchObject({
    title: 'Server title',
    project_id: 'server-project',
    status: 'completed',
    owner_id: 'server-owner',
    target_date: '2026-11-01',
    project_ids: ['server-project'],
    version: 4,
  });
});
test('storage retry republishes the same intent without transport and does not dirty an acknowledged held save', async () => {
  let fail = true;
  let writes = 0;
  let calls = 0;
  const response = pending<Knowledge>();
  const editor = createKnowledgeEditor({
    kind: 'documents',
    initial: row,
    persist: () => {
      writes++;
      if (fail) throw new DOMException('Synthetic quota', 'QuotaExceededError');
    },
    save: () => {
      calls++;
      return response.promise;
    },
  });
  editor.change({ title: 'Stored intent' });
  expect(editor.getSnapshot().storageError).toBe(true);
  const revision = editor.getSnapshot().draft.value.revision;
  const flight = editor.save();
  fail = false;
  const before = writes;
  editor.retryStorage();
  expect(writes).toBe(before + 1);
  expect(editor.getSnapshot().storageError).toBe(false);
  expect(editor.getSnapshot().draft.value.revision).toBe(revision);
  expect(calls).toBe(1);
  response.resolve({ ...row, title: 'Stored intent', version: 2 });
  await flight;
  expect(editor.getSnapshot().dirty).toBe(false);
  expect(editor.getSnapshot().draft.value.version).toBe(2);
});
test('a newer local raw draft keeps the exact acknowledged base and conflicts with unseen remote metadata', async () => {
  const { ApiError } = await import('../../src/shared/api/client');
  const response = pending<Knowledge>();
  const remote = {
    ...row,
    title: 'Remote title',
    body: 'Remote body',
    project_id: 'remote-project',
    version: 3,
  };
  const sent: KnowledgeDraft[] = [];
  const editor = createKnowledgeEditor({
    kind: 'documents',
    initial: { ...row, project_id: 'old-project' },
    save: async (draft) => {
      sent.push(draft);
      if (sent.length === 1) return response.promise;
      throw new ApiError(409, 'CONFLICT', 'Concurrent metadata', { current: remote });
    },
  });
  editor.change({ title: '  Accepted title  ' });
  const flight = editor.save();
  editor.change({ body: 'Newer unsent body' });
  editor.observe(remote);
  response.resolve({ ...row, project_id: 'old-project', title: 'Accepted title', version: 2 });
  await flight;
  expect(editor.getSnapshot().draft.value).toMatchObject({
    title: '  Accepted title  ',
    body: 'Newer unsent body',
    project_id: 'old-project',
    version: 2,
  });
  expect(editor.getSnapshot().dirty).toBe(true);
  await editor.save();
  expect(sent[1].version).toBe(2);
  expect(editor.getSnapshot().conflict).toEqual(remote);
  editor.discard();
  expect(editor.getSnapshot().draft.value).toMatchObject({
    title: 'Remote title',
    body: 'Remote body',
    project_id: 'remote-project',
    version: 3,
  });
});
test('without a newer local intent an acknowledged normalized title is adopted', async () => {
  const editor = createKnowledgeEditor({
    kind: 'documents',
    initial: row,
    save: async () => ({ ...row, title: 'Normalized title', version: 2 }),
  });
  editor.change({ title: '  Normalized title  ' });
  await editor.save();
  expect(editor.getSnapshot().draft.value.title).toBe('Normalized title');
  expect(editor.getSnapshot().dirty).toBe(false);
});
