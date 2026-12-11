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
    session.failWrites = true;
    expect(draftPersistence.getItem(mirrorKey)).toBe(durableEdit.value);
    expect(draftPersistence.capture(mirrorKey)?.valueVersion).toBe(durableEdit.valueVersion);
    session.failWrites = false;
    const key = 'input-draft:workspace:actor:comment:synthetic-task';
    draftPersistence.setItem(key, 'first exact comment');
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
