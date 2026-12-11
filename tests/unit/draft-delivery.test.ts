import { test, expect } from 'bun:test';
import type { RecoveryDraft } from '../../src/shared/lib/draft-persistence';
type Persistence = typeof import('../../src/shared/lib/draft-persistence').draftPersistence;
class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  failWrites = false;
  failReads = false;
  writesRemaining: number | null = null;
  get length() {
    if (this.failReads) throw new Error('Synthetic inaccessible store');
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string) {
    if (this.failReads) throw new Error('Synthetic inaccessible store');
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.failWrites || this.writesRemaining === 0) throw new Error('Synthetic storage failure');
    if (this.writesRemaining !== null) this.writesRemaining--;
    this.values.set(key, value);
  }
  removeItem(key: string) {
    if (this.failWrites) throw new Error('Synthetic storage failure');
    this.values.delete(key);
  }
}
function seedBranchRecords(durable: MemoryStorage, completedKey: string, concurrentKey: string) {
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
}

function seedMirroredBranches(
  session: MemoryStorage,
  durable: MemoryStorage,
  original: RecoveryDraft & { value: string },
) {
  const mirroredBranches: [string, string | null][] = [];
  const cases = [
    [false, false, false],
    [false, true, false],
    [true, false, false],
    [true, true, false],
    [true, false, true],
    [true, true, true],
  ] as const;
  for (const [rawMirror, bothDelivered, implicitClock] of cases) {
    const key = `input-draft:workspace:actor:mirror-${rawMirror}-${bothDelivered}-${implicitClock}`;
    const baseClock: Record<string, number> = implicitClock ? { 'legacy-root': 1 } : { root: 1 };
    const ancestor = {
      ...original,
      key,
      writer: 'root',
      clock: implicitClock ? undefined : baseClock,
    };
    const first = {
      ...ancestor,
      writer: 'left',
      clock: { ...baseClock, left: 1 },
      value: 'left tip',
      valueVersion: 'left',
    };
    const second = {
      ...ancestor,
      writer: 'right',
      clock: { ...baseClock, right: 1 },
      value: 'right tip',
      valueVersion: 'right',
      updatedAt: 3,
    };
    const receipt = (item: typeof first | typeof second) => ({
      ...item,
      value: null,
      writer: item.writer + '-ack',
      acknowledgedValue: item.value,
      acknowledgedVersion: item.valueVersion,
      valueVersion: undefined,
    });
    session.setItem(key, rawMirror ? ancestor.value : JSON.stringify(ancestor));
    for (const item of [
      ancestor,
      first,
      second,
      receipt(first),
      ...(bothDelivered ? [receipt(second)] : []),
    ])
      durable.setItem(
        'tickets-recovery-v1:' + encodeURIComponent(key) + ':' + item.writer,
        JSON.stringify(item),
      );
    mirroredBranches.push([key, bothDelivered ? null : second.value]);
  }
  return mirroredBranches;
}

function seedRecoveryBoundaries(
  session: MemoryStorage,
  durable: MemoryStorage,
  original: RecoveryDraft,
) {
  const mirrorKey = 'input-draft:mirror-only:owner:completed';
  const ancestor = { ...original, key: mirrorKey, writer: 'ancestor', clock: { ancestor: 1 } };
  const tip = {
    ...ancestor,
    writer: 'tip',
    value: 'mirror-only delivered tip',
    clock: { ancestor: 1, tip: 1 },
    valueVersion: 'mirror-only-tip',
  };
  const receipt = {
    ...tip,
    writer: 'receipt',
    value: null,
    valueVersion: undefined,
    acknowledgedValue: tip.value,
    acknowledgedVersion: tip.valueVersion,
  };
  session.setItem(mirrorKey, JSON.stringify(tip));
  for (const item of [ancestor, receipt])
    durable.setItem(
      'tickets-recovery-v1:' + encodeURIComponent(item.key) + ':' + item.writer,
      JSON.stringify(item),
    );
  const legacyKey = 'ticket-new:clockless:owner:unbranched';
  const legacy = {
    ...original,
    key: legacyKey,
    writer: '000',
    clock: undefined,
    value: 'raw clockless draft',
  };
  session.setItem(legacyKey, legacy.value);
  durable.setItem(
    'tickets-recovery-v1:' + encodeURIComponent(legacyKey) + ':' + legacy.writer,
    JSON.stringify(legacy),
  );
  return { mirrorKey, legacyKey };
}
function checkReceiptOnlyCoverage(
  draftPersistence: Persistence,
  session: MemoryStorage,
  durable: MemoryStorage,
) {
  const key = 'ticket-new:receipt-only:owner:attempt',
    value = JSON.stringify({
      title: 'Exact creation',
      attempt: { key: 'fixed-key', input: { title: 'Exact creation' } },
    });
  draftPersistence.setItem(key, value);
  const live = draftPersistence.capture(key)!;
  session.removeItem(key);
  for (const name of Array.from({ length: durable.length }, (_, i) => durable.key(i)!))
    if (name.includes(encodeURIComponent(key))) durable.removeItem(name);
  const receipt = {
    ...live,
    writer: 'receipt-only',
    value: null,
    valueVersion: undefined,
    acknowledgedValue: live.value!,
    acknowledgedVersion: live.valueVersion,
  };
  durable.setItem(
    'tickets-recovery-v1:' + encodeURIComponent(key) + ':receipt-only',
    JSON.stringify(receipt),
  );
  expect(draftPersistence.getItem(key)).toBe(value);
  expect(draftPersistence.isStored(key, value)).toBe(false);
  expect(draftPersistence.savedDraftKinds({ workspace_id: 'receipt-only', id: 'owner' })).toEqual(
    [],
  );
  draftPersistence.removeLocalCopies({ workspace_id: 'receipt-only', id: 'owner' });
}

function checkIndependentCleanup(
  draftPersistence: Persistence,
  session: MemoryStorage,
  durable: MemoryStorage,
  otherKey: string,
) {
  for (const localBlocked of [true, false]) {
    const owner = { workspace_id: 'cleanup', id: String(localBlocked) };
    const cleanupKey = `ticket-new:cleanup:${owner.id}:draft`;
    draftPersistence.setItem(cleanupKey, 'saved cleanup draft');
    const physicalKeys = Array.from({ length: durable.length }, (_, i) => durable.key(i)!).filter(
      (name) => name.includes(encodeURIComponent(cleanupKey)),
    );
    (localBlocked ? durable : session).failReads = true;
    expect(() => draftPersistence.removeLocalCopies(owner)).toThrow('could not be removed');
    if (localBlocked) expect(session.getItem(cleanupKey)).toBeNull();
    else expect(physicalKeys.every((name) => durable.getItem(name) === null)).toBe(true);
    (localBlocked ? durable : session).failReads = false;
    draftPersistence.removeLocalCopies(owner);
    expect(draftPersistence.getItem(otherKey)).toBe('Other account draft');
  }
}

function checkRemoteCopyLoss(
  draftPersistence: Persistence,
  session: MemoryStorage,
  durable: MemoryStorage,
  events: EventTarget,
) {
  for (const hasSessionCopy of [true, false]) {
    const remoteKey = `input-draft:remote:owner:${hasSessionCopy}`;
    session.failWrites = !hasSessionCopy;
    draftPersistence.setItem(remoteKey, 'Current remote draft');
    session.failWrites = false;
    const slots = Array.from({ length: durable.length }, (_, i) => durable.key(i)!).filter((name) =>
      name.includes(encodeURIComponent(remoteKey)),
    );
    for (const slot of slots) {
      durable.removeItem(slot);
      const event = new Event('storage');
      Object.defineProperties(event, {
        storageArea: { value: durable },
        key: { value: slot },
        newValue: { value: null },
      });
      events.dispatchEvent(event);
    }
    expect(draftPersistence.hasMemoryOnly()).toBe(!hasSessionCopy);
    const warning = new Event('beforeunload', { cancelable: true });
    events.dispatchEvent(warning);
    expect(warning.defaultPrevented).toBe(!hasSessionCopy);
    expect(draftPersistence.getItem(remoteKey)).toBe('Current remote draft');
    draftPersistence.removeItem(remoteKey);
    expect(draftPersistence.hasMemoryOnly()).toBe(false);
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
    seedBranchRecords(durable, completedKey, concurrentKey);
    const mirroredBranches = seedMirroredBranches(session, durable, original);
    const boundaries = seedRecoveryBoundaries(session, durable, original);
    const advancingKey = 'ticket-new:workspace:actor:advancing-writer';
    const advancing = {
      ...original,
      key: advancingKey,
      value: 'raw writer value',
      writer: 'live-writer',
      clock: { live: 1 },
    };
    const advancingSlot =
      'tickets-recovery-v1:' + encodeURIComponent(advancingKey) + ':live-writer';
    session.setItem(advancingKey, advancing.value);
    durable.setItem(advancingSlot, JSON.stringify(advancing));
    session.failWrites = true;
    expect(draftPersistence.getItem(mirrorKey)).toBe(durableEdit.value);
    expect(draftPersistence.capture(mirrorKey)?.valueVersion).toBe(durableEdit.valueVersion);
    session.failWrites = false;
    expect(draftPersistence.getItem(completedKey)).toBeNull();
    expect(draftPersistence.getItem(boundaries.mirrorKey)).toBeNull();
    expect(draftPersistence.list({ workspace_id: 'mirror-only', id: 'owner' })).toEqual([]);
    expect(draftPersistence.getItem(boundaries.legacyKey)).toBe('raw clockless draft');
    expect(draftPersistence.capture(boundaries.legacyKey)?.clock).toEqual({ 'legacy-000': 1 });
    expect((JSON.parse(session.getItem(boundaries.legacyKey)!) as RecoveryDraft).clock).toEqual({
      'legacy-000': 1,
    });
    draftPersistence.setItem(boundaries.legacyKey, 'next clockless edit');
    expect(draftPersistence.capture(boundaries.legacyKey)?.clock?.['legacy-000']).toBe(1);
    checkReceiptOnlyCoverage(draftPersistence, session, durable);
    expect(draftPersistence.getItem(concurrentKey)).toBe('concurrent work');
    for (const [key, expected] of mirroredBranches)
      expect(draftPersistence.getItem(key)).toBe(expected);
    session.failWrites = true;
    expect(draftPersistence.getItem(advancingKey)).toBe(advancing.value);
    const newer = {
      ...advancing,
      value: 'newer other-tab draft',
      clock: { live: 2 },
      valueVersion: 'newer',
    };
    durable.setItem(advancingSlot, JSON.stringify(newer));
    draftPersistence.setItem(advancingKey, 'legacy-tab edit');
    expect(JSON.parse(durable.getItem(advancingSlot)!)).toEqual(newer);
    session.failWrites = false;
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
    const quotaKey = 'ticket-new:quota:owner:legacy';
    const quotaRaw = JSON.stringify({ title: 'Quota recovery' });
    const attempt = JSON.stringify({
      title: 'Quota recovery',
      attempt: { key: 'retained-attempt', input: { title: 'Quota recovery' } },
    });
    session.setItem(quotaKey, quotaRaw);
    session.failWrites = true;
    expect(draftPersistence.getItem(quotaKey)).toBe(quotaRaw);
    durable.writesRemaining = 1;
    expect(() => draftPersistence.setItem(quotaKey, attempt)).toThrow();
    expect(draftPersistence.isStored(quotaKey, attempt)).toBe(false);
    expect(draftPersistence.capture(quotaKey)?.value).toBe(attempt);
    durable.writesRemaining = null;
    draftPersistence.setItem(quotaKey, attempt);
    expect(draftPersistence.isStored(quotaKey, attempt)).toBe(true);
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
    checkIndependentCleanup(draftPersistence, session, durable, otherKey);
    checkRemoteCopyLoss(draftPersistence, session, durable, events);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
