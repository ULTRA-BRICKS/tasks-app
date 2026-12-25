import { test, expect } from 'bun:test';
import { createRequire } from 'node:module';
import type { RecoveryDraft } from '../../src/shared/lib/draft-persistence';
type Persistence = typeof import('../../src/shared/lib/draft-persistence').draftPersistence;
class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  failWrites = false;
  failedRemovals = new Set<string>();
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
    if (this.failWrites || this.failedRemovals.has(key))
      throw new Error('Synthetic storage failure');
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
    expect(draftPersistence.savedDraftInventory(owner).complete).toBe(false);
    (localBlocked ? durable : session).failReads = false;
    expect(draftPersistence.getItem(cleanupKey)).toBe('saved cleanup draft');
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

const requireDocument = createRequire(import.meta.url);
const persistenceModule = requireDocument.resolve('../../src/shared/lib/draft-persistence.ts');
function freshPersistence(): Persistence {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  // Bun ignores query strings in file imports; reset this document-owned module explicitly.
  delete requireDocument.cache[persistenceModule];
  return (requireDocument(persistenceModule) as { draftPersistence: Persistence }).draftPersistence;
}
function putRecovery(store: MemoryStorage, item: RecoveryDraft) {
  store.setItem(
    'tickets-recovery-v1:' + encodeURIComponent(item.key) + ':' + item.writer,
    JSON.stringify(item),
  );
}
function seedOldReceipt(
  session: MemoryStorage,
  durable: MemoryStorage,
  name: string,
  concurrent: boolean,
) {
  const owner = { workspace_id: name, id: 'owner' },
    key = `ticket-new:${name}:owner:delivery`;
  const ancestor: RecoveryDraft = {
    key,
    value: 'ancestor A',
    writer: 'root',
    clock: { root: 1 },
    valueVersion: 'A',
    updatedAt: 1,
    path: '/tasks/new',
  };
  const mirror: RecoveryDraft = {
    ...ancestor,
    value: 'delivered B',
    writer: 'B',
    clock: { root: 2 },
    valueVersion: 'B',
    updatedAt: 2,
  };
  const receipt: RecoveryDraft = {
    ...mirror,
    writer: 'old-receipt',
    value: null,
    valueVersion: undefined,
    acknowledgedVersion: 'B',
    clock: { root: 2, receiver: 1 },
  };
  const branch: RecoveryDraft = {
    ...ancestor,
    value: 'concurrent C',
    writer: 'C',
    clock: { root: 1, other: 1 },
    valueVersion: 'C',
    updatedAt: 3,
  };
  putRecovery(durable, ancestor);
  putRecovery(durable, receipt);
  if (concurrent) putRecovery(durable, branch);
  const original = JSON.stringify(mirror);
  session.setItem(key, original);
  return { owner, key, original, mirror };
}
function checkOldReceiptCase(
  session: MemoryStorage,
  durable: MemoryStorage,
  concurrent: boolean,
  quota: boolean,
  getFirst: boolean,
) {
  const { owner, key, original, mirror } = seedOldReceipt(
    session,
    durable,
    `old-receipt-${concurrent}-${quota}-${getFirst}`,
    concurrent,
  );
  durable.failWrites = quota;
  const first = freshPersistence();
  // Exercise both direct editor hydration and a cold recovery listing.
  if (getFirst) expect(first.getItem(key)).toBe(concurrent ? 'concurrent C' : null);
  expect(first.list(owner).map((item) => item.value)).toEqual(concurrent ? ['concurrent C'] : []);
  if (quota) {
    expect(first.hasMemoryOnly()).toBe(true);
    expect(session.getItem(key)).toBe(original);
  }
  expect(first.getItem(key)).toBe(concurrent ? 'concurrent C' : null);
  if (quota) {
    const submitted = first.capture(key) ?? mirror;
    const changed = concurrent ? 'edited C' : 'new independent draft';
    expect(() => first.setItem(key, changed)).toThrow();
    expect(first.isStored(key, changed)).toBe(false);
    expect(session.getItem(key)).toBe(original);
    expect(() => first.acknowledge(submitted)).toThrow();
    expect(first.hasMemoryOnly()).toBe(true);
    expect(session.getItem(key)).toBe(original);
    durable.failWrites = false;
    first.setItem(key, changed);
    expect(first.isStored(key, changed)).toBe(true);
    first.acknowledge(first.capture(key)!);
  } else if (concurrent) first.acknowledge(first.capture(key)!);
  // Old receipts stay immutable. The new receipt carries the exact B ancestry without its body.
  const stored = Array.from(
    { length: durable.length },
    (_, i) => JSON.parse(durable.getItem(durable.key(i)!)!) as RecoveryDraft,
  ).filter((item) => item.key === key);
  expect(stored.find((item) => item.writer === 'old-receipt')?.acknowledgedClock).toBeUndefined();
  expect(
    stored.some(
      (item) =>
        item.value === null &&
        item.acknowledgedVersion === 'B' &&
        item.acknowledgedClock?.root === 2 &&
        item.acknowledgedValue === undefined,
    ),
  ).toBe(true);
  session.removeItem(key); // A fresh tab has no mirror to repair a missing durable proof.
  const reopened = freshPersistence();
  expect(reopened.list(owner)).toEqual([]);
  expect(reopened.getItem(key)).toBeNull();
}
function checkOldReceiptMigration(session: MemoryStorage, durable: MemoryStorage) {
  for (const concurrent of [false, true])
    for (const quota of [false, true])
      for (const getFirst of [false, true])
        checkOldReceiptCase(session, durable, concurrent, quota, getFirst);
}
function checkSubmittedReceiptClock(session: MemoryStorage, durable: MemoryStorage) {
  const key = 'ticket-new:submitted-clock:owner:delivery',
    owner = { workspace_id: 'submitted-clock', id: 'owner' };
  const first = freshPersistence();
  first.setItem(key, 'durable A');
  const ancestor = first.capture(key)!;
  durable.failWrites = true;
  first.setItem(key, 'session-only B with exact delivery key');
  const submitted = first.capture(key)!;
  durable.failWrites = false;
  const concurrent: RecoveryDraft = {
    ...ancestor,
    writer: 'other-branch',
    clock: { ...ancestor.clock, other: 1 },
    value: 'independent C',
    valueVersion: 'independent-C',
  };
  putRecovery(durable, concurrent);
  first.acknowledge(submitted);
  const receipt = JSON.parse(session.getItem(key)!) as RecoveryDraft;
  expect(receipt.value).toBeNull();
  expect(receipt.acknowledgedClock).toEqual(submitted.clock);
  expect(receipt.acknowledgedValue).toBeUndefined();
  session.removeItem(key);
  const second = freshPersistence();
  expect(second.list(owner).map((item) => item.value)).toEqual(['independent C']);
  expect(second.getItem(key)).toBe('independent C');
  second.acknowledge(second.capture(key)!);
  session.removeItem(key);
  const final = freshPersistence();
  expect(final.list(owner)).toEqual([]);
  expect(final.getItem(key)).toBeNull();
}
function checkSessionReceiptCase(
  session: MemoryStorage,
  durable: MemoryStorage,
  concurrent: boolean,
) {
  const owner = { workspace_id: 'session-receipt-' + concurrent, id: 'owner' };
  const key = `ticket-new:${owner.workspace_id}:owner:delivery`;
  const first = freshPersistence();
  first.setItem(key, 'durable A');
  const ancestor = first.capture(key)!;
  if (concurrent)
    putRecovery(durable, {
      ...ancestor,
      writer: 'independent',
      clock: { independent: 1 },
      value: 'independent C',
      valueVersion: 'independent',
    });
  durable.failWrites = true;
  first.setItem(key, 'submitted B');
  const submitted = first.capture(key)!;
  first.acknowledge(submitted);
  const mirror = session.getItem(key)!;
  expect((JSON.parse(mirror) as RecoveryDraft).value).toBeNull();
  expect(first.hasPendingRecoveryHistory(owner)).toBe(true);
  expect(first.hasMemoryOnly()).toBe(true);
  const second = freshPersistence();
  expect(second.getItem(key)).toBe(concurrent ? 'independent C' : null);
  expect(session.getItem(key)).toBe(mirror);
  expect(second.hasPendingRecoveryHistory(owner)).toBe(true);
  expect(second.hasMemoryOnly()).toBe(true);
  const third = freshPersistence();
  expect(third.getItem(key)).toBe(concurrent ? 'independent C' : null);
  durable.failWrites = false;
  // Cover explicit recovery and a later write promoting the prior receipt first.
  if (concurrent) third.retryRecoveryHistory(owner);
  else third.setItem(key, 'next C edit');
  expect(third.hasPendingRecoveryHistory(owner)).toBe(false);
  expect(third.hasMemoryOnly()).toBe(false);
  third.setItem(key, 'next C edit');
  third.acknowledge(third.capture(key)!);
  session.removeItem(key);
  const reopened = freshPersistence();
  expect(reopened.getItem(key)).toBeNull();
  expect(reopened.list(owner)).toEqual([]);
}
function receiptFixture(key: string) {
  const ancestor: RecoveryDraft = {
    key,
    value: 'Already superseded text',
    updatedAt: 1,
    writer: 'ancestor',
    path: '/tasks/synthetic',
    clock: { ancestor: 1 },
    valueVersion: 'ancestor-value',
  };
  const receipt: RecoveryDraft = {
    key,
    value: null,
    updatedAt: 3,
    writer: 'receipt',
    path: ancestor.path,
    clock: { ancestor: 1, submitted: 1, receipt: 1 },
    acknowledgedVersion: 'submitted-value',
    acknowledgedClock: { ancestor: 1, submitted: 1 },
  };
  return {
    ancestor,
    receipt,
    slot: (writer: string) => 'tickets-recovery-v1:' + encodeURIComponent(key) + ':' + writer,
  };
}
function dispatchStorageChange(store: Storage, key: string, newValue: string | null) {
  const event = new Event('storage');
  Object.defineProperties(event, {
    storageArea: { value: store },
    key: { value: key },
    newValue: { value: newValue },
  });
  window.dispatchEvent(event);
}
function checkSelectiveReceiptCleanup(session: MemoryStorage, durable: MemoryStorage) {
  for (const mode of ['session-receipt', 'durable-receipt', 'session-body']) {
    const owner = { workspace_id: 'selective-cleanup', id: mode },
      key = `input-draft:${owner.workspace_id}:${owner.id}:comment`;
    const { ancestor, receipt, slot } = receiptFixture(key);
    if (mode === 'session-body') {
      session.setItem(key, JSON.stringify(ancestor));
      session.failedRemovals.add(key);
    } else {
      putRecovery(durable, ancestor);
      durable.failedRemovals.add(slot(ancestor.writer));
      session.setItem(key, JSON.stringify(receipt));
    }
    if (mode === 'session-receipt') durable.writesRemaining = 0;
    else putRecovery(durable, receipt);
    const first = freshPersistence();
    expect(first.getItem(key)).toBeNull();
    expect(() => first.removeLocalCopies(owner, true)).toThrow('could not be removed');
    const retained =
      mode === 'session-receipt' ? session.getItem(key) : durable.getItem(slot(receipt.writer));
    expect((JSON.parse(retained!) as RecoveryDraft).acknowledgedVersion).toBe('submitted-value');
    session.failedRemovals.clear();
    durable.failedRemovals.clear();
    durable.writesRemaining = null;
    const reopened = freshPersistence();
    expect(reopened.getItem(key)).toBeNull();
    expect(reopened.list(owner)).toEqual([]);
    reopened.removeLocalCopies(owner);
    expect(session.getItem(key)).toBeNull();
    expect(durable.getItem(slot(ancestor.writer))).toBeNull();
    expect(durable.getItem(slot(receipt.writer))).toBeNull();
    expect(freshPersistence().getItem(key)).toBeNull();
  }
}
function checkReceiptOnlyCleanup(session: MemoryStorage, durable: MemoryStorage) {
  for (const blocked of ['session', 'durable']) {
    const owner = { workspace_id: 'receipt-only-cleanup', id: blocked },
      key = `input-draft:${owner.workspace_id}:${owner.id}:comment`;
    const { ancestor, receipt, slot } = receiptFixture(key);
    const removed: RecoveryDraft = {
      ...receipt,
      writer: 'removed-receipt',
      clock: { ...receipt.clock, removed: 1 },
      acknowledgedValue: 'Private content retained by an old receipt',
    };
    const retained: RecoveryDraft = {
      ...receipt,
      writer: 'retained-receipt',
      clock: { ...receipt.clock, retained: 1 },
    };
    putRecovery(durable, ancestor);
    putRecovery(durable, removed);
    putRecovery(durable, retained);
    session.setItem(key, JSON.stringify(blocked === 'session' ? retained : removed));
    if (blocked === 'session') session.failedRemovals.add(key);
    else durable.failedRemovals.add(slot(retained.writer));
    const first = freshPersistence();
    expect(first.getItem(key)).toBeNull();
    expect(() => first.removeLocalCopies(owner, true)).toThrow('could not be removed');
    expect(durable.getItem(slot(ancestor.writer))).toBeNull();
    expect(durable.getItem(slot(removed.writer))).toBeNull();
    // A queued write event from another tab predates the confirmed body removal.
    dispatchStorageChange(durable, slot(ancestor.writer), JSON.stringify(ancestor));
    expect(first.list(owner)).toEqual([]);
    expect(first.getItem(key)).toBeNull();
    for (const recover of [
      () => first.retryRecoveryHistory(owner),
      () => first.list(owner),
      () => first.getItem(key),
      () => first.retryRecoveryHistory(owner),
    ]) {
      expect(first.hasPendingRecoveryHistory(owner)).toBe(false);
      expect(first.hasMemoryOnly()).toBe(false);
      const leaving = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(leaving);
      expect(leaving.defaultPrevented).toBe(false);
      recover();
      expect(durable.getItem(slot(removed.writer))).toBeNull();
      expect(durable.getItem(slot(retained.writer))).toBe(
        blocked === 'durable' ? JSON.stringify(retained) : null,
      );
      expect(session.getItem(key)).toBe(blocked === 'session' ? JSON.stringify(retained) : null);
    }
    expect(first.hasMemoryOnly()).toBe(false);
    first.setItem(key, 'Fresh work after explicit cleanup');
    const fresh = first.capture(key)!;
    expect(fresh.value).toBe('Fresh work after explicit cleanup');
    first.acknowledge(fresh);
    expect(first.getItem(key)).toBeNull();
    expect(first.hasPendingRecoveryHistory(owner)).toBe(false);
    session.failedRemovals.clear();
    durable.failedRemovals.clear();
    first.removeLocalCopies(owner);
  }
}
function checkCurrentStorageEvents(durable: MemoryStorage) {
  for (const inaccessible of [false, true]) {
    const owner = { workspace_id: 'storage-events', id: String(inaccessible) },
      key = `input-draft:${owner.workspace_id}:${owner.id}:comment`;
    const { ancestor, slot } = receiptFixture(key);
    const current: RecoveryDraft = {
      ...ancestor,
      value: 'Current physical draft',
      updatedAt: 2,
      clock: { ancestor: 2 },
      valueVersion: 'current-value',
    };
    putRecovery(durable, ancestor);
    const first = freshPersistence();
    expect(first.list(owner).map((item) => item.value)).toEqual([ancestor.value]);
    putRecovery(durable, current);
    if (inaccessible) {
      durable.failReads = true;
      dispatchStorageChange(durable, slot(ancestor.writer), null);
      durable.failReads = false;
      expect(first.list(owner).map((item) => item.value)).toEqual([ancestor.value]);
    }
    dispatchStorageChange(durable, slot(ancestor.writer), JSON.stringify(ancestor));
    expect(first.list(owner).map((item) => item.value)).toEqual([current.value]);
    dispatchStorageChange(durable, slot(ancestor.writer), null);
    expect(first.list(owner).map((item) => item.value)).toEqual([current.value]);
    // An unreadable or wrongly addressed replacement is not proof of deletion.
    for (const invalid of ['{', JSON.stringify({ ...current, writer: 'another-writer' })]) {
      durable.setItem(slot(ancestor.writer), invalid);
      dispatchStorageChange(durable, slot(ancestor.writer), null);
      expect(first.list(owner).map((item) => item.value)).toEqual([current.value]);
    }
    durable.removeItem(slot(ancestor.writer));
    dispatchStorageChange(durable, slot(ancestor.writer), JSON.stringify(ancestor));
    expect(first.list(owner)).toEqual([]);
    first.removeLocalCopies(owner);
  }
}
function checkReceiptPromotionAcrossTabs(session: MemoryStorage, durable: MemoryStorage) {
  for (const useEvent of [true, false]) {
    const owner = { workspace_id: 'receipt-promotion', id: String(useEvent) },
      key = `input-draft:${owner.workspace_id}:${owner.id}:comment`;
    const { ancestor, receipt, slot } = receiptFixture(key);
    putRecovery(durable, ancestor);
    session.setItem(key, JSON.stringify(receipt));
    durable.writesRemaining = 0;
    const first = freshPersistence(),
      firstWindow = window;
    expect(first.getItem(key)).toBeNull();
    expect(first.hasPendingRecoveryHistory(owner)).toBe(true);
    expect(first.hasMemoryOnly()).toBe(true);
    durable.writesRemaining = null;
    const second = freshPersistence();
    second.retryRecoveryHistory(owner);
    const promoted = durable.getItem(slot(receipt.writer));
    expect(promoted).not.toBeNull();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: firstWindow });
    if (useEvent) {
      const event = new Event('storage');
      Object.defineProperties(event, {
        storageArea: { value: durable },
        key: { value: slot(receipt.writer) },
        newValue: { value: promoted },
      });
      firstWindow.dispatchEvent(event);
    } else first.retryRecoveryHistory(owner);
    expect(first.hasPendingRecoveryHistory(owner)).toBe(false);
    expect(first.hasMemoryOnly()).toBe(false);
    const leaving = new Event('beforeunload', { cancelable: true });
    firstWindow.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
    second.removeLocalCopies(owner);
  }
}
function checkPlanningPageProtection() {
  const first = freshPersistence(),
    owner = { workspace_id: 'planning-page', id: 'owner' },
    key = 'plan-draft:planning-page:owner:projects:new';
  const value = JSON.stringify({
    name: 'Exact page-only plan',
    attempt: { key: 'same-request', input: { name: 'Exact page-only plan' } },
  });
  sessionStorage.setItem(key, 'Known predecessor C');
  first.setPageOnlyDraft(key, value);
  expect(first.getPageOnlyPredecessor(key, value)).toBe('Known predecessor C');
  expect(first.getPageOnlyPredecessor(key, 'Different draft B')).toBeUndefined();
  sessionStorage.setItem(key, 'Newer stored B');
  first.setPageOnlyDraft(key, value);
  expect(first.getPageOnlyPredecessor(key, value)).toBe('Known predecessor C');
  expect(first.removeConfirmedPageCopy(key, value)).toBe('different-copy');
  expect(sessionStorage.getItem(key)).toBe('Newer stored B');
  expect(first.getPageOnlyDraft(key)).toBe(value);
  const rebased = JSON.stringify({ name: 'Exact page-only plan', version: 2 });
  first.setPageOnlyDraft(key, rebased);
  expect(first.getPageOnlyPredecessor(key, rebased)).toBe('Known predecessor C');
  expect(first.removeConfirmedPageCopy(key, rebased)).toBe('different-copy');
  expect(sessionStorage.getItem(key)).toBe('Newer stored B');
  first.setPageOnlyDraft(key, value);
  expect(first.getPageOnlyPredecessor(key, value)).toBe('Known predecessor C');
  const store = sessionStorage as MemoryStorage;
  store.setItem(key, 'Known predecessor C');
  store.failedRemovals.add(key);
  expect(first.removeConfirmedPageCopy(key, value)).toBe('storage-unavailable');
  expect(first.getPageOnlyDraft(key)).toBe(value);
  expect(store.getItem(key)).toBe('Known predecessor C');
  store.failedRemovals.clear();
  store.failReads = true;
  expect(first.removeConfirmedPageCopy(key, value)).toBe('storage-unavailable');
  store.failReads = false;
  expect(first.getPageOnlyPredecessor(key, value)).toBe('Known predecessor C');
  expect(first.hasMemoryOnly()).toBe(true);
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
  first.removeLocalCopies(owner, true);
  expect(first.getPageOnlyDraft(key)).toBe(value);
  expect(first.hasMemoryOnly()).toBe(true);
  expect(first.removeConfirmedPageCopy(key, value)).toBe('cleared');
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(first.getPageOnlyDraft(key)).toBeUndefined();
  expect(first.getPageOnlyPredecessor(key, value)).toBeUndefined();
  expect(first.hasMemoryOnly()).toBe(false);
  store.setItem(key, 'Newer stored B');
  expect(first.removeConfirmedPageCopy(key, value)).toBe('different-copy');
  expect(store.getItem(key)).toBe('Newer stored B');
  store.setItem(key, value);
  first.setPageOnlyDraft(key, 'Different active page copy B');
  expect(first.removeConfirmedPageCopy(key, value)).toBe('different-copy');
  expect(store.getItem(key)).toBe(value);
  expect(first.getPageOnlyDraft(key)).toBe('Different active page copy B');
  first.setPageOnlyDraft(key, null);
  expect(first.removeConfirmedPageCopy(key, value)).toBe('cleared');
  expect(store.getItem(key)).toBeNull();
}
function checkPlanningWriteOwnership(session: MemoryStorage) {
  const first = freshPersistence(),
    key = 'plan-draft:write-ownership:owner:projects:plan';
  session.setItem(key, 'Known predecessor C');
  session.failWrites = true;
  expect(first.storePageCopy(key, 'Known predecessor C', 'Submitted A')).toBe(
    'storage-unavailable',
  );
  expect(first.getPageOnlyPredecessor(key, 'Submitted A')).toBe('Known predecessor C');
  session.failWrites = false;
  session.setItem(key, 'Unseen physical B');
  expect(first.storePageCopy(key, 'Submitted A', 'Rebased A')).toBe('different-copy');
  expect(first.storePageCopy(key, 'Rebased A', 'Later edit Y')).toBe('different-copy');
  expect(session.getItem(key)).toBe('Unseen physical B');
  expect(first.getPageOnlyDraft(key)).toBe('Later edit Y');
  expect(first.getPageOnlyPredecessor(key, 'Later edit Y')).toBe('Known predecessor C');
  expect(first.removeConfirmedPageCopy(key, 'Later edit Y')).toBe('different-copy');
  expect(first.storePageCopy(key, 'Old abandoned A', 'Old callback')).toBe('superseded');
  expect(first.getPageOnlyDraft(key)).toBe('Later edit Y');
  expect(session.getItem(key)).toBe('Unseen physical B');
  const other = key + '-untracked';
  session.setItem(other, 'Unseen physical B');
  expect(first.storePageCopy(other, 'Acknowledged A', 'Later edit Y')).toBe('different-copy');
  expect(first.getPageOnlyPredecessor(other, 'Later edit Y')).toBeUndefined();
  expect(first.storePageCopy(other, 'Later edit Y', 'Next edit Z')).toBe('different-copy');
  expect(session.getItem(other)).toBe('Unseen physical B');
  session.setItem(key, 'Known predecessor C');
  expect(first.storePageCopy(key, 'Later edit Y', 'Confirmed current draft')).toBe('stored');
  expect(session.getItem(key)).toBe('Confirmed current draft');
  expect(first.getPageOnlyDraft(key)).toBeUndefined();
  expect(first.removeConfirmedPageCopy(key, 'Confirmed current draft')).toBe('cleared');
  first.setPageOnlyDraft(other, null);
  session.removeItem(other);
}
function checkPlanningCanceledCleanup(session: MemoryStorage) {
  const first = freshPersistence(),
    key = 'plan-draft:canceled-cleanup:owner:projects:plan';
  session.setItem(key, 'Canceled edit A');
  session.failedRemovals.add(key);
  expect(first.cancelPageCopy(key, 'Canceled edit A', 'Clean baseline')).toBe(
    'storage-unavailable',
  );
  expect(first.isPageCleanup(key)).toBe(true);
  expect(first.getPageOnlyDraft(key)).toBe('Clean baseline');
  expect(session.getItem(key)).toBe('Canceled edit A');
  expect(first.hasMemoryOnly()).toBe(true);
  expect(first.retryPageCleanup(key)).toBe('storage-unavailable');
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
  session.failedRemovals.delete(key);
  expect(first.retryPageCleanup(key)).toBe('cleared');
  expect(session.getItem(key)).toBeNull();
  expect(first.isPageCleanup(key)).toBe(false);
  expect(first.hasMemoryOnly()).toBe(false);
  session.setItem(key, 'Canceled edit A');
  session.failedRemovals.add(key);
  first.cancelPageCopy(key, 'Canceled edit A', 'Clean baseline');
  session.setItem(key, 'Unrelated B');
  expect(first.retryPageCleanup(key)).toBe('different-copy');
  expect(first.isPageCleanup(key)).toBe(false);
  expect(first.getPageOnlyDraft(key)).toBeUndefined();
  expect(session.getItem(key)).toBe('Unrelated B');
  session.failedRemovals.delete(key);
  session.removeItem(key);
}
function checkPlanningEditAfterCancellation(session: MemoryStorage) {
  const first = freshPersistence(),
    key = 'plan-draft:canceled-edit:owner:projects:plan';
  session.setItem(key, 'Canceled A');
  session.failedRemovals.add(key);
  first.cancelPageCopy(key, 'Canceled A', 'Baseline');
  session.failWrites = true;
  expect(first.storePageCopy(key, 'Fresh server baseline', 'Deliberate new edit')).toBe(
    'storage-unavailable',
  );
  expect(first.isPageCleanup(key)).toBe(false);
  expect(first.getPageOnlyDraft(key)).toBe('Deliberate new edit');
  session.failWrites = false;
  session.failedRemovals.delete(key);
  expect(first.storePageCopy(key, 'Deliberate new edit', 'Rebased deliberate edit')).toBe('stored');
  expect(session.getItem(key)).toBe('Rebased deliberate edit');
  expect(first.getPageOnlyDraft(key)).toBeUndefined();
  expect(first.removeConfirmedPageCopy(key, 'Rebased deliberate edit')).toBe('cleared');
  session.failReads = true;
  expect(first.storePageCopy(key, 'Previous value', 'Page-only next')).toBe('storage-unavailable');
  session.failReads = false;
  session.setItem(key, 'Physical other draft');
  expect(first.storePageCopy(key, 'Page-only next', 'New typing')).toBe('different-copy');
  expect(session.getItem(key)).toBe('Physical other draft');
  expect(first.getPageOnlyPredecessor(key, 'New typing')).toBeUndefined();
  first.setPageOnlyDraft(key, null);
  session.removeItem(key);
}
function checkInventoryKinds(session: MemoryStorage, durable: MemoryStorage) {
  const owner = { workspace_id: 'inventory', id: 'owner' };
  const first = freshPersistence();
  const key = 'input-draft:inventory:owner:' + encodeURIComponent('knowledge:documents:new');
  first.setItem(key, 'document');
  expect(first.savedDraftInventory(owner)).toEqual({ kinds: ['document drafts'], complete: true });
  first.setItem(
    'input-draft:inventory:owner:' + encodeURIComponent('knowledge:initiatives:new'),
    'initiative',
  );
  first.setItem('input-draft:inventory:owner:comment:task', 'comment');
  durable.failReads = true;
  expect(first.savedDraftInventory(owner)).toEqual({
    kinds: ['comments', 'document drafts', 'initiative drafts'],
    complete: false,
  });
  durable.failReads = false;
  expect(session.getItem(key)).not.toBeNull();
}
function checkFreshDocumentReceipts(session: MemoryStorage, durable: MemoryStorage) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')!;
  try {
    checkOldReceiptMigration(session, durable);
    checkSubmittedReceiptClock(session, durable);
    for (const concurrent of [false, true]) checkSessionReceiptCase(session, durable, concurrent);
    checkInventoryKinds(session, durable);
    checkSelectiveReceiptCleanup(session, durable);
    checkReceiptOnlyCleanup(session, durable);
    checkCurrentStorageEvents(durable);
    checkReceiptPromotionAcrossTabs(session, durable);
    checkPlanningPageProtection();
    checkPlanningWriteOwnership(session);
    checkPlanningCanceledCleanup(session);
    checkPlanningEditAfterCancellation(session);
  } finally {
    Object.defineProperty(globalThis, 'window', previousWindow);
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
    checkFreshDocumentReceipts(session, durable);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
