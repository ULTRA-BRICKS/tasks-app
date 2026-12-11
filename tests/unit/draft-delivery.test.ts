import { test, expect } from 'bun:test';
class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  failWrites = false;
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.failWrites) throw new Error('Synthetic storage failure');
    this.values.set(key, value);
  }
  removeItem(key: string) {
    if (this.failWrites) throw new Error('Synthetic storage failure');
    this.values.delete(key);
  }
}
test('exact comment revisions retain delivery identity and memory-only copies warn outside the editor lifetime', async () => {
  const session = new MemoryStorage(),
    durable = new MemoryStorage(),
    events = new EventTarget();
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    sessionStorage: session,
    localStorage: durable,
    window: events,
  })) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  try {
    const { draftPersistence } = await import('../../src/shared/lib/draft-persistence');
    const mirrorKey = 'input-draft:workspace:actor:comment:stale-tab';
    const original = {
      key: mirrorKey,
      value: 'old text',
      updatedAt: 1,
      writer: 'earlier-page',
      path: '/tasks/synthetic',
      clock: { 'earlier-page': 1 },
      valueVersion: 'revision-old',
    };
    const durableEdit = {
      ...original,
      value: 'durable edited text',
      updatedAt: 2,
      writer: 'later-page',
      clock: { ...original.clock, 'later-page': 1 },
      valueVersion: 'revision-edited',
    };
    session.setItem(mirrorKey, JSON.stringify(original));
    durable.setItem(
      'tickets-recovery-v1:' + encodeURIComponent(mirrorKey) + ':' + durableEdit.writer,
      JSON.stringify(durableEdit),
    );
    const completedKey = 'input-draft:workspace:actor:comment:completed-branch';
    const concurrentKey = 'input-draft:workspace:actor:comment:concurrent-branch';
    for (const branchKey of [completedKey, concurrentKey]) {
      const ancestor = {
        key: branchKey,
        value: 'superseded',
        updatedAt: 1,
        path: '/tasks/synthetic',
        writer: 'old',
        clock: { old: 1 },
        valueVersion: 'old-revision',
      };
      const tip = {
        ...ancestor,
        value: 'delivered',
        updatedAt: 2,
        writer: 'new',
        clock: { old: 1, new: 1 },
        valueVersion: 'delivered-revision',
      };
      const receipt = {
        ...tip,
        value: null,
        writer: 'receipt',
        clock: { old: 1, new: 2 },
        valueVersion: undefined,
        acknowledgedValue: tip.value,
        acknowledgedVersion: tip.valueVersion,
      };
      const branch = {
        ...ancestor,
        value: 'concurrent work',
        updatedAt: 3,
        writer: 'other',
        clock: { old: 1, other: 1 },
        valueVersion: 'concurrent-revision',
      };
      for (const item of [ancestor, tip, receipt, ...(branchKey === concurrentKey ? [branch] : [])])
        durable.setItem(
          'tickets-recovery-v1:' + encodeURIComponent(branchKey) + ':' + item.writer,
          JSON.stringify(item),
        );
    }
    session.failWrites = true;
    expect(draftPersistence.getItem(mirrorKey)).toBe(durableEdit.value);
    expect(draftPersistence.capture(mirrorKey)?.valueVersion).toBe(durableEdit.valueVersion);
    session.failWrites = false;
    expect(draftPersistence.getItem(completedKey)).toBeNull();
    expect(draftPersistence.getItem(concurrentKey)).toBe('concurrent work');
    const legacyKey = 'ticket-new:workspace:actor:legacy';
    const raw = JSON.stringify({ title: 'legacy raw draft', label_ids: [] });
    session.setItem(legacyKey, raw);
    session.failWrites = true;
    expect(draftPersistence.getItem(legacyKey)).toBe(raw);
    draftPersistence.setItem(
      legacyKey,
      JSON.stringify({
        title: 'legacy raw draft',
        label_ids: [],
        attempt: { key: 'same-delivery-key' },
      }),
    );
    expect(session.getItem(legacyKey)).toBe(raw);
    const durableCopies = Array.from(
      { length: durable.length },
      (_, i) =>
        JSON.parse(durable.getItem(durable.key(i)!)!) as { key: string; value: string | null },
    );
    expect(durableCopies.some((item) => item.key === legacyKey && item.value === raw)).toBe(true);
    expect(
      durableCopies.some(
        (item) => item.key === legacyKey && item.value?.includes('same-delivery-key'),
      ),
    ).toBe(true);
    session.failWrites = false;
    const key = 'input-draft:workspace:actor:comment:synthetic-task';
    draftPersistence.setItem(key, 'first exact comment');
    const storedLeaving = new Event('beforeunload', { cancelable: true });
    events.dispatchEvent(storedLeaving);
    expect(storedLeaving.defaultPrevented).toBe(false);
    const first = draftPersistence.capture(key)!;
    expect(first.valueVersion).toMatch(/^[a-f0-9-]{36}$/);
    draftPersistence.setItem(key, first.value!);
    expect(draftPersistence.capture(key)?.valueVersion).toBe(first.valueVersion);
    draftPersistence.setItem(key, 'a deliberately edited comment');
    const edited = draftPersistence.capture(key)!;
    expect(edited.valueVersion).not.toBe(first.valueVersion);
    draftPersistence.acknowledge(first);
    expect(draftPersistence.getItem(key)).toBe(edited.value);
    expect(draftPersistence.capture(key)?.valueVersion).toBe(edited.valueVersion);
    session.failWrites = true;
    durable.failWrites = true;
    expect(() => draftPersistence.setItem(key, 'only in document memory')).toThrow(
      'Draft remains only in page memory',
    );
    const volatile = draftPersistence.capture(key)!;
    expect(volatile.value).toBe('only in document memory');
    expect(draftPersistence.hasMemoryOnly()).toBe(true);
    session.failWrites = false;
    durable.failWrites = false;
    const otherKey = 'ticket-new:workspace:other-actor:private';
    draftPersistence.setItem(otherKey, 'Other account draft');
    draftPersistence.removeLocalCopies({ workspace_id: 'workspace', id: 'actor' }, true);
    expect(draftPersistence.getItem(key)).toBe(volatile.value);
    expect(draftPersistence.getItem(otherKey)).toBe('Other account draft');
    expect(session.getItem(legacyKey)).toBeNull();
    expect(draftPersistence.getItem(concurrentKey)).toBeNull();
    const leaving = new Event('beforeunload', { cancelable: true });
    events.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    // There is no component subscription: auth teardown cannot remove this document-owned warning.
    session.failWrites = false;
    durable.failWrites = false;
    draftPersistence.acknowledge(volatile);
    const afterCommit = new Event('beforeunload', { cancelable: true });
    events.dispatchEvent(afterCommit);
    expect(afterCommit.defaultPrevented).toBe(false);
    expect(draftPersistence.hasMemoryOnly()).toBe(false);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
