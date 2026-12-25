import { acknowledgesCopy, copyIdentity, receiptFor, receiptIdentity } from './draft-receipt';
import { advanceClock, followsClock, sameClock, type DraftClock } from './draft-version';
export type DraftOwner = { workspace_id: string; id: string };
export type RecoveryDraft = {
  key: string;
  value: string | null;
  updatedAt: number;
  writer: string;
  path: string;
  clock?: DraftClock;
  acknowledgedValue?: string;
  valueVersion?: string;
  acknowledgedVersion?: string;
  acknowledgedClock?: DraftClock;
};
const prefix = 'tickets-recovery-v1:';
const writer = typeof crypto !== 'undefined' ? crypto.randomUUID() : String(Date.now());
const memory = new Map<string, RecoveryDraft | null>();
const legacyAnchors = new Map<string, RecoveryDraft>();
const problems = new Map<string, string>();
const memoryOnly = new Set<string>();
// Once explicit cleanup removed every stored body, a failed receipt deletion must
// not republish that history later in this document. Keep only identity and clock.
const discardedReceipts = new Set<string>();
// Planning keeps its existing sessionStorage backend; this document-only fallback
// survives authentication hiding and same-document navigation when that backend fails.
type PageOnlyDraft = {
  value: string;
  predecessor?: string | null;
  cleanupOnly?: boolean;
  cleanupValue?: string;
};
const pageOnlyDrafts = new Map<string, PageOnlyDraft>();
function pageOnlyRecord(key: string, value: string): PageOnlyDraft {
  const previous = pageOnlyDrafts.get(key);
  // A successor edit or version-only retry cannot acquire an unrelated physical
  // copy as its cleanup target. Only a successful session write resets lineage.
  if (previous)
    return previous.value === value ? previous : { ...previous, value, cleanupOnly: false };
  try {
    return { value, predecessor: sessionStorage.getItem(key) };
  } catch {
    return { value }; // No claim about a stored predecessor when the read is unavailable.
  }
}
function pageCopyMatches(stored: string | null, value: string, copy?: PageOnlyDraft) {
  return (
    stored === null ||
    stored === value ||
    (copy?.predecessor !== undefined && stored === copy.predecessor) ||
    (copy?.cleanupValue !== undefined && stored === copy.cleanupValue)
  );
}
function keepPageCopy(key: string, copy: PageOnlyDraft | null) {
  if (copy) pageOnlyDrafts.set(key, copy);
  else pageOnlyDrafts.delete(key);
  syncUnloadWarning();
  notify();
}
type PageCopyWrite = 'stored' | 'different-copy' | 'storage-unavailable' | 'superseded';
function storePageCopy(key: string, previous: string, value: string): PageCopyWrite {
  const copy = pageOnlyDrafts.get(key);
  if (copy && !copy.cleanupOnly && copy.value !== previous) return 'superseded';
  let stored: string | null | undefined;
  let result: PageCopyWrite = 'storage-unavailable';
  try {
    stored = sessionStorage.getItem(key);
    if (pageCopyMatches(stored, previous, copy)) {
      sessionStorage.setItem(key, value);
      keepPageCopy(key, null);
      return 'stored';
    }
    result = 'different-copy';
  } catch {
    // Failure must preserve the owned successor without claiming an unrelated slot.
  }
  const retained = copy
    ? { ...copy, value, cleanupOnly: false }
    : {
        value,
        ...(stored === previous || stored === null ? { predecessor: stored } : {}),
      };
  keepPageCopy(key, retained);
  return result;
}
type PageCopyCleanup = 'cleared' | 'different-copy' | 'storage-unavailable';
function removeConfirmedPageCopy(key: string, value: string): PageCopyCleanup {
  const copy = pageOnlyDrafts.get(key),
    shadow = copy?.value === value;
  if (copy && !shadow) return 'different-copy';
  try {
    const stored = sessionStorage.getItem(key);
    if (!pageCopyMatches(stored, value, shadow ? copy : undefined)) return 'different-copy';
    if (stored !== null) sessionStorage.removeItem(key);
  } catch {
    return 'storage-unavailable';
  }
  if (shadow) {
    pageOnlyDrafts.delete(key);
    syncUnloadWarning();
    notify();
  }
  return 'cleared';
}
function retryPageCleanup(key: string): PageCopyCleanup | undefined {
  const copy = pageOnlyDrafts.get(key);
  if (!copy?.cleanupOnly) return;
  const result = removeConfirmedPageCopy(key, copy.value);
  // A different physical value proves the canceled copy is absent from this slot.
  // Retire only the cleanup marker; the unrelated stored draft remains untouched.
  if (result === 'different-copy' && pageOnlyDrafts.get(key) === copy) keepPageCopy(key, null);
  return result;
}
function cancelPageCopy(key: string, value: string, baseline: string): PageCopyCleanup {
  const copy = pageOnlyDrafts.get(key);
  if (copy?.cleanupOnly) return retryPageCleanup(key) ?? 'cleared';
  const result = removeConfirmedPageCopy(key, value);
  if (result === 'storage-unavailable')
    keepPageCopy(key, {
      ...copy,
      value: baseline,
      cleanupOnly: true,
      cleanupValue: copy?.cleanupValue ?? value,
    });
  return result;
}
let unloadWarningAttached = false;
function warnMemoryOnly(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = 'Keep this tab open to preserve unsaved work.';
}
function syncUnloadWarning() {
  if (typeof window === 'undefined') return;
  const needed = memoryOnly.size > 0 || pageOnlyDrafts.size > 0;
  if (needed === unloadWarningAttached) return;
  if (needed) window.addEventListener('beforeunload', warnMemoryOnly);
  else window.removeEventListener('beforeunload', warnMemoryOnly);
  unloadWarningAttached = needed;
}
const writerCounters = new Map<string, number>();
const listeners = new Set<() => void>();
const byKey = new Map<string, Map<string, RecoveryDraft>>();
const viewCache = new Map<string, RecoveryDraft[]>();
let indexed = false,
  revision = 0,
  notifying = false;
const clockOf = (item: RecoveryDraft): DraftClock => item.clock ?? { ['legacy-' + item.writer]: 1 };
const notify = () => {
  revision++;
  viewCache.clear();
  if (notifying) return;
  notifying = true;
  queueMicrotask(() => {
    notifying = false;
    for (const listener of listeners) listener();
  });
};
export function draftBelongsTo(key: string, owner: DraftOwner) {
  if (!owner.id || !owner.workspace_id) return false;
  const parts = key.split(':').map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return '';
    }
  });
  return parts[0] === 'ticket-draft'
    ? parts[1] === owner.id && parts[2] === owner.workspace_id
    : ['ticket-new', 'plan-draft', 'input-draft'].includes(parts[0]) &&
        parts[1] === owner.workspace_id &&
        parts[2] === owner.id;
}
function validClock(clock: unknown) {
  return (
    clock === undefined ||
    (typeof clock === 'object' &&
      clock !== null &&
      !Array.isArray(clock) &&
      Object.entries(clock).every(
        ([key, value]) =>
          /^[a-zA-Z0-9_-]+$/.test(key) &&
          !['__proto__', 'constructor', 'prototype'].includes(key) &&
          Number.isSafeInteger(value) &&
          Number(value) > 0,
      ))
  );
}
function valid(value: unknown): value is RecoveryDraft {
  if (!value || typeof value !== 'object') return false;
  const item = value as RecoveryDraft;
  return (
    typeof item.key === 'string' &&
    typeof item.writer === 'string' &&
    typeof item.path === 'string' &&
    [item.valueVersion, item.acknowledgedVersion].every(
      (id) => id === undefined || (typeof id === 'string' && id.length > 0 && id.length <= 128),
    ) &&
    Number.isFinite(item.updatedAt) &&
    Math.abs(item.updatedAt) <= 8640000000000000 &&
    validClock(item.clock) &&
    validClock(item.acknowledgedClock) &&
    (item.value === null || typeof item.value === 'string')
  );
}
function physical(key: string, page = writer) {
  return prefix + encodeURIComponent(key) + ':' + page;
}
function receiptMarker(item: RecoveryDraft) {
  const clock = clockOf(item);
  return JSON.stringify([
    item.key,
    item.writer,
    Object.keys(clock)
      .sort()
      .map((page) => [page, clock[page]]),
  ]);
}
function discardReceipt(item: RecoveryDraft | undefined) {
  if (item?.value === null) discardedReceipts.add(receiptMarker(item));
}
function receiptWasDiscarded(item: RecoveryDraft) {
  return item.value === null && discardedReceipts.has(receiptMarker(item));
}
function indexRecord(item: RecoveryDraft) {
  if (receiptWasDiscarded(item)) return;
  let copies = byKey.get(item.key);
  if (!copies) {
    copies = new Map();
    byKey.set(item.key, copies);
  }
  const previous = copies.get(item.writer);
  if (previous && followsClock(clockOf(previous), clockOf(item))) return;
  copies.set(item.writer, item);
  viewCache.clear();
}
function ensureIndex() {
  if (indexed) return;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      try {
        const item: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (valid(item) && key === physical(item.key, item.writer)) indexRecord(item);
      } catch {
        /* Retain unreadable originals; do not replace or delete them. */
      }
    }
    indexed = true;
  } catch {
    /* Retry when persistent storage becomes available. */
  }
}
function copies(key: string) {
  ensureIndex();
  return [...(byKey.get(key)?.values() ?? [])];
}
function causalTips(items: RecoveryDraft[]) {
  const drafts = items.filter((item) => item.value !== null);
  const submittedClocks = items
    .filter(
      (item) => item.value === null && receiptIdentity(item) !== null && item.acknowledgedClock,
    )
    .map((item) => item.acknowledgedClock!);
  return drafts.filter(
    (item) =>
      !drafts.some((other) => followsClock(clockOf(other), clockOf(item))) &&
      !submittedClocks.some((clock) => followsClock(clock, clockOf(item))),
  );
}

function outstandingCopies(items: RecoveryDraft[]) {
  const acknowledgements = new Map<string, RecoveryDraft[]>();
  for (const item of items) {
    const identity = receiptIdentity(item);
    if (item.value === null && identity !== null) {
      const matches = acknowledgements.get(identity) ?? [];
      matches.push(item);
      acknowledgements.set(identity, matches);
    }
  }
  return causalTips(items).filter((item) => {
    const identity = copyIdentity(item);
    return (
      identity !== null &&
      !(acknowledgements.get(identity) ?? []).some(
        (ack) =>
          // New IDs name an exact copy, including unchanged mirrors adopted by another tab.
          // Old body-only receipts still require their causal ordering check.
          item.valueVersion !== undefined || followsClock(clockOf(ack), clockOf(item)),
      )
    );
  });
}
function outstanding(key: string) {
  return outstandingCopies(copies(key));
}
function reconcileMirror(selected: RecoveryDraft, items: RecoveryDraft[]) {
  // Resolve surviving branch tips before receipts. Never reopen a mirrored ancestor.
  const survivors = outstandingCopies([...items, selected]);
  const related = survivors.filter(
    (item) =>
      followsClock(clockOf(item), clockOf(selected)) ||
      (sameClock(clockOf(item), clockOf(selected)) &&
        copyIdentity(item) === copyIdentity(selected)),
  );
  // Related and fallback choices must share this mirror-inclusive reconciled set.
  const candidates = related.length ? related : survivors;
  return (
    candidates.sort((a, b) => b.updatedAt - a.updatedAt || a.writer.localeCompare(b.writer))[0] ??
    null
  );
}
function legacyMirror(key: string, raw: string) {
  const observed = copies(key).find((item) => item.value === raw);
  const anchor: RecoveryDraft = observed
    ? { ...observed, writer: writer + '-legacy', clock: clockOf(observed) }
    : {
        key,
        value: raw,
        writer: writer + '-legacy',
        clock: advanceClock({}, writer),
        updatedAt: 0,
        path: typeof location === 'undefined' ? '/drafts' : location.pathname + location.search,
      };
  // Keep the old raw mirror's causal identity when a storage-full upgrade cannot retag it.
  // It is persisted with the next durable edit before any creation request can be sent.
  legacyAnchors.set(key, anchor);
  indexRecord(anchor);
  return reconcileMirror(anchor, copies(key));
}
function rememberMirrorReceipt(mirror: RecoveryDraft, available: RecoveryDraft[]) {
  if (mirror.value === null) return;
  const matching = available.filter(
    (receipt) =>
      receipt.value === null &&
      acknowledgesCopy(receipt, mirror) &&
      (mirror.valueVersion !== undefined || followsClock(clockOf(receipt), clockOf(mirror))),
  );
  if (!matching.length || matching.some((receipt) => receipt.acknowledgedClock)) return;
  // An old receipt lacks submitted ancestry. Append our own immutable receipt before
  // replacing the only mirror that can prove it; never rewrite another writer's record.
  const proof = nextRecord(mirror.key, null, mirror, false);
  legacyAnchors.set(mirror.key, proof);
  indexRecord(proof);
  // Even an empty recovery or a list-only read may hold the last ancestry copy.
  storageOutcome(proof, true, false, storeMigrationAnchor(mirror.key));
  notify();
}
function readMirror(key: string, raw: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* Legacy text. */
  }
  if (!valid(parsed) || parsed.key !== key) return legacyMirror(key, raw);
  if (receiptWasDiscarded(parsed)) return reconcileMirror(parsed, copies(key));
  const available = copies(key);
  rememberMirrorReceipt(parsed, available);
  indexRecord(parsed); // Keep the mirror's causal evidence for recovery-list queries too.
  if (isHistoryReceipt(parsed)) {
    persistHistoryReceipt(parsed);
    refreshRecoveryOutcome(key);
    notify();
  }
  return reconcileMirror(parsed, copies(key));
}
function load(key: string): string | null {
  if (memory.has(key)) return memory.get(key)?.value ?? null;
  let selected: RecoveryDraft | null = null;
  let hadMirror = false;
  try {
    const raw = sessionStorage.getItem(key);
    if (raw !== null) {
      hadMirror = true;
      selected = readMirror(key, raw);
    }
  } catch {
    /* Fresh-tab recovery remains available from the durable index. */
  }
  if (!hadMirror)
    selected =
      outstanding(key).sort(
        (a, b) => b.updatedAt - a.updatedAt || a.writer.localeCompare(b.writer),
      )[0] ?? null;

  if (selected) {
    // Bind this page's tab mirror before editing; a later failed mirror write can
    // still be reconciled against this page's durable writer, not another tab.
    selected = { ...selected, writer, clock: clockOf(selected) };
    try {
      if (canReplaceMirror(key)) sessionStorage.setItem(key, JSON.stringify(selected));
    } catch {
      /* Edits report failures. */
    }
    indexRecord(selected);
  }
  memory.set(key, selected);
  if (selected?.value != null) {
    const { session, durable } = storedCoverage(selected, false);
    storageOutcome(selected, true, session, durable);
  }
  return selected?.value ?? null;
}
function updatesCurrent(current: RecoveryDraft | null | undefined, submitted?: RecoveryDraft) {
  return (
    submitted === undefined ||
    Boolean(
      current &&
      copyIdentity(current) === copyIdentity(submitted) &&
      (submitted.valueVersion !== undefined || sameClock(clockOf(current), clockOf(submitted))),
    )
  );
}
function valueFields(
  value: string | null,
  old: RecoveryDraft | null | undefined,
  freshRevision: boolean,
) {
  if (value === null)
    return old?.value != null ? { ...receiptFor(old), acknowledgedClock: { ...clockOf(old) } } : {};
  return {
    valueVersion:
      !freshRevision && old?.value === value && old.valueVersion
        ? old.valueVersion
        : crypto.randomUUID(),
  };
}
function recordPath(value: string | null, old: RecoveryDraft | null | undefined) {
  if (old && (value === null || value === old.value)) return old.path;
  return typeof location === 'undefined' ? '/drafts' : location.pathname + location.search;
}
function nextRecord(
  key: string,
  value: string | null,
  old: RecoveryDraft | null | undefined,
  freshRevision: boolean,
): RecoveryDraft {
  const recordWriter = value === null ? writer + '-ack-' + crypto.randomUUID() : writer;
  const observed = old ? clockOf(old) : {};
  // Receipt keys are immutable, but share the page's causal actor so clocks stay bounded.
  const base = {
    ...observed,
    [writer]: Math.max(observed[writer] ?? 0, writerCounters.get(key) ?? 0),
  };
  const nextClock = advanceClock(base, writer);
  writerCounters.set(key, nextClock[writer]);
  return {
    key,
    value,
    writer: recordWriter,
    clock: nextClock,
    ...valueFields(value, old, freshRevision),
    updatedAt: Math.max(Date.now(), (old?.updatedAt ?? 0) + 1),
    path: recordPath(value, old),
  };
}
function storeMigrationAnchor(key: string) {
  const anchor = legacyAnchors.get(key);
  if (!anchor) return true;
  try {
    if (localStorage.getItem(physical(key, anchor.writer)) === null)
      localStorage.setItem(physical(key, anchor.writer), JSON.stringify(anchor));
    return migrationAnchorStored(key);
  } catch {
    return false;
  }
}
function isHistoryReceipt(item: RecoveryDraft) {
  return item.value === null && Boolean(item.acknowledgedClock) && receiptIdentity(item) !== null;
}
function historyReceiptStored(item: RecoveryDraft) {
  try {
    const saved = parsedRecord(localStorage.getItem(physical(item.key, item.writer)));
    return (
      saved?.key === item.key &&
      saved.writer === item.writer &&
      saved.value === null &&
      receiptIdentity(saved) === receiptIdentity(item) &&
      Boolean(
        saved.acknowledgedClock &&
        item.acknowledgedClock &&
        sameClock(saved.acknowledgedClock, item.acknowledgedClock),
      )
    );
  } catch {
    return false;
  }
}
function pendingHistory(key: string) {
  return [...(byKey.get(key)?.values() ?? [])].filter(
    (item) => isHistoryReceipt(item) && !historyReceiptStored(item),
  );
}
function persistHistoryReceipt(item: RecoveryDraft) {
  try {
    const slot = physical(item.key, item.writer);
    // Receipt slots are immutable. Restore only an absent exact receipt, never replace one.
    if (localStorage.getItem(slot) === null) localStorage.setItem(slot, JSON.stringify(item));
    return historyReceiptStored(item);
  } catch {
    return false;
  }
}
function canReplaceMirror(key: string, beingWritten?: RecoveryDraft) {
  const anchor = legacyAnchors.get(key);
  if (anchor?.value === null && !storeMigrationAnchor(key)) return false;
  return pendingHistory(key).every(
    (item) => item.writer === beingWritten?.writer || persistHistoryReceipt(item),
  );
}
function refreshRecoveryOutcome(key: string) {
  const pending = pendingHistory(key);
  if (pending.length) {
    storageOutcome(pending[0], false, false, false);
    return;
  }
  const current = memory.get(key);
  if (current?.value != null) {
    const { session, durable } = storedCoverage(current, false);
    storageOutcome(current, true, session, durable);
  } else {
    memoryOnly.delete(key);
    problems.delete(key);
    syncUnloadWarning();
  }
}
function retryRecoveryHistory(owner: DraftOwner) {
  ensureIndex();
  visitStorage(
    () => sessionStorage,
    (store, key) => {
      if (!draftBelongsTo(key, owner)) return;
      const item = parsedRecord(store.getItem(key));
      if (item?.key === key && isHistoryReceipt(item)) indexRecord(item);
    },
  );
  for (const key of byKey.keys()) {
    if (!draftBelongsTo(key, owner)) continue;
    if (pendingHistory(key).length) canReplaceMirror(key);
    refreshRecoveryOutcome(key);
  }
  notify();
}
function persistRecord(item: RecoveryDraft, updateCurrent: boolean) {
  const serialized = JSON.stringify(item);
  if (!canReplaceMirror(item.key, item)) return { session: false, durable: false };
  let session = false,
    durable = false;
  try {
    if (updateCurrent) {
      // Retain receipt metadata if durable storage cannot accept it; no submitted body
      // is needed for a revision-aware receipt, and reload still sees its ancestry.
      sessionStorage.setItem(item.key, serialized);
      session = true;
    }
  } catch {}
  try {
    if (storeMigrationAnchor(item.key)) {
      localStorage.setItem(physical(item.key, item.writer), serialized);
      durable = true;
    }
  } catch {}
  return { session, durable };
}
function storageOutcome(
  item: RecoveryDraft,
  updateCurrent: boolean,
  session: boolean,
  durable: boolean,
) {
  if (pendingHistory(item.key).length) {
    memoryOnly.add(item.key);
    problems.set(
      item.key,
      'Could not confirm that your recovery history is saved. Keep this tab open and retry saving so an older draft does not reappear.',
    );
    syncUnloadWarning();
    return;
  }
  if (updateCurrent) {
    if (item.value === null || session || durable) memoryOnly.delete(item.key);
    else memoryOnly.add(item.key);
    syncUnloadWarning();
  }
  if (durable) problems.delete(item.key);
  else
    problems.set(
      item.key,
      session
        ? 'Only a tab-session copy is available. Export before closing the tab.'
        : 'Storage is unavailable. Keep this page open and export your drafts now.',
    );
}
function write(
  key: string,
  value: string | null,
  submitted?: RecoveryDraft,
  freshRevision = false,
) {
  load(key);
  const current = memory.get(key),
    old = submitted ?? current;
  const updateCurrent = updatesCurrent(current, submitted);
  const item = nextRecord(key, value, old, freshRevision);
  if (updateCurrent) memory.set(key, item);
  indexRecord(item);
  const { session, durable } = persistRecord(item, updateCurrent);
  storageOutcome(item, updateCurrent, session, durable);
  notify();
  if (!session && !durable) throw new Error('Draft remains only in page memory');
}
function visitStorage(getStore: () => Storage, visit: (store: Storage, key: string) => void) {
  let store: Storage, names: (string | null)[];
  try {
    store = getStore();
    names = Array.from({ length: store.length }, (_, i) => store.key(i));
  } catch {
    return false;
  }
  let complete = true;
  for (const name of names) {
    if (name === null) continue;
    try {
      visit(store, name);
    } catch {
      complete = false;
    }
  }
  return complete;
}
function parsedRecord(raw: string | null) {
  try {
    const item: unknown = JSON.parse(raw ?? 'null');
    return valid(item) ? item : null;
  } catch {
    return null;
  }
}
function coversRevision(saved: RecoveryDraft | null, item: RecoveryDraft, allowReceipt = true) {
  if (!saved || saved.key !== item.key) return false;
  if (saved.value === null)
    return (
      allowReceipt &&
      acknowledgesCopy(saved, item) &&
      (item.valueVersion !== undefined || followsClock(clockOf(saved), clockOf(item)))
    );
  return (
    copyIdentity(saved) === copyIdentity(item) &&
    (item.valueVersion !== undefined || sameClock(clockOf(saved), clockOf(item)))
  );
}
function migrationAnchorStored(key: string) {
  const anchor = legacyAnchors.get(key);
  if (!anchor) return true;
  try {
    const saved = parsedRecord(localStorage.getItem(physical(key, anchor.writer)));
    if (anchor.value === null)
      return (
        saved?.key === key &&
        saved.writer === anchor.writer &&
        saved.value === null &&
        receiptIdentity(saved) === receiptIdentity(anchor) &&
        Boolean(
          saved.acknowledgedClock &&
          anchor.acknowledgedClock &&
          sameClock(saved.acknowledgedClock, anchor.acknowledgedClock),
        )
      );
    return coversRevision(saved, anchor, false);
  } catch {
    return false;
  }
}
function storedCoverage(item: RecoveryDraft, allowReceipt = true) {
  if (pendingHistory(item.key).length) return { session: false, durable: false };
  let session = false,
    durable = false;
  try {
    session = coversRevision(parsedRecord(sessionStorage.getItem(item.key)), item, allowReceipt);
  } catch {}
  visitStorage(
    () => localStorage,
    (store, name) => {
      if (!name.startsWith(prefix)) return;
      const saved = parsedRecord(store.getItem(name));
      if (
        saved &&
        name === physical(saved.key, saved.writer) &&
        coversRevision(saved, item, allowReceipt)
      )
        durable = true;
    },
  );
  return { session, durable: durable && (session || migrationAnchorStored(item.key)) };
}
function removeStoredCopy(
  store: Storage,
  name: string,
  owner: DraftOwner,
  durable: boolean,
  receiptsOnly: boolean,
) {
  if (durable ? !name.startsWith(prefix) : !draftBelongsTo(name, owner)) return;
  const parsed = parsedRecord(store.getItem(name));
  const item = durable || parsed?.key === name ? parsed : null;
  if (
    durable &&
    (!item || name !== physical(item.key, item.writer) || !draftBelongsTo(item.key, owner))
  )
    return;
  if ((item?.value === null) !== receiptsOnly) return;
  if (receiptsOnly && item) discardReceipt(item);
  store.removeItem(name);
  if (store.getItem(name) !== null) throw new Error('Stored draft removal was not confirmed');
}
function removeStoredPhase(owner: DraftOwner, receiptsOnly: boolean) {
  const durable = visitStorage(
    () => localStorage,
    (store, name) => removeStoredCopy(store, name, owner, true, receiptsOnly),
  );
  const session = visitStorage(
    () => sessionStorage,
    (store, name) => removeStoredCopy(store, name, owner, false, receiptsOnly),
  );
  return session && durable;
}
function removeStoredCopies(owner: DraftOwner) {
  // A receipt may suppress a body in either store. Keep every physical receipt
  // until all covered local and current-tab bodies have been confirmed removed.
  const bodiesRemoved = removeStoredPhase(owner, false);
  const receiptsRemoved = bodiesRemoved && removeStoredPhase(owner, true);
  return { bodiesRemoved, receiptsRemoved };
}
function scanStoredDrafts(owner: DraftOwner) {
  const copies = new Map<string, RecoveryDraft[]>(),
    rawMirrors = new Map<string, string>();
  const add = (item: RecoveryDraft) => {
    if (!draftBelongsTo(item.key, owner)) return;
    const rows = copies.get(item.key) ?? [];
    rows.push(item);
    copies.set(item.key, rows);
  };
  const sessionComplete = visitStorage(
    () => sessionStorage,
    (store, key) => {
      if (!draftBelongsTo(key, owner)) return;
      const raw = store.getItem(key),
        item = parsedRecord(raw);
      if (item?.key === key) add(item);
      else if (raw !== null) rawMirrors.set(key, raw);
    },
  );
  const durableComplete = visitStorage(
    () => localStorage,
    (store, name) => {
      if (!name.startsWith(prefix)) return;
      const item = parsedRecord(store.getItem(name));
      if (item && name === physical(item.key, item.writer)) add(item);
    },
  );
  return { copies, rawMirrors, complete: sessionComplete && durableComplete };
}
function savedDraftKind(key: string) {
  let parts: string[];
  try {
    parts = key.split(':').map(decodeURIComponent);
  } catch {
    return 'drafts';
  }
  if (parts[0] === 'input-draft') {
    if (parts[3]?.startsWith('knowledge:documents:')) return 'document drafts';
    if (parts[3]?.startsWith('knowledge:initiatives:')) return 'initiative drafts';
    return 'comments';
  }
  return (
    (
      {
        'ticket-draft': 'task edits',
        'ticket-new': 'new tasks',
        'plan-draft': 'planning drafts',
      } as Record<string, string>
    )[parts[0]] ?? 'drafts'
  );
}
function savedDraftInventory(owner: DraftOwner) {
  const kinds = new Set<string>();
  const { copies, rawMirrors, complete } = scanStoredDrafts(owner);
  for (const key of new Set([...copies.keys(), ...rawMirrors.keys()])) {
    const rows = copies.get(key) ?? [],
      raw = rawMirrors.get(key);
    const untrackedMirror = raw !== undefined && !rows.some((row) => row.value === raw);
    if (untrackedMirror || outstandingCopies(rows).length) kinds.add(savedDraftKind(key));
  }
  return { kinds: [...kinds].sort(), complete };
}
function cleanupReceiptState(
  key: string,
  current: RecoveryDraft | null | undefined,
  bodiesRemoved: boolean,
) {
  const copies = byKey.get(key)?.values() ?? [];
  if (!bodiesRemoved) return [...copies].filter((item) => item.value === null);
  for (const item of copies) discardReceipt(item);
  discardReceipt(current ?? undefined);
  discardReceipt(legacyAnchors.get(key));
  return [];
}
function forgetLocalCopy(key: string, preserveMemoryOnly: boolean, bodiesRemoved: boolean) {
  const current = memory.get(key);
  const receipts = cleanupReceiptState(key, current, bodiesRemoved);
  if (preserveMemoryOnly && memoryOnly.has(key) && (current?.value != null || !bodiesRemoved)) {
    byKey.delete(key);
    if (current) indexRecord(current);
    for (const receipt of receipts) indexRecord(receipt);
    if (bodiesRemoved || legacyAnchors.get(key)?.value !== null) legacyAnchors.delete(key);
    return;
  }
  memory.delete(key);
  legacyAnchors.delete(key);
  byKey.delete(key);
  writerCounters.delete(key);
  problems.delete(key);
  memoryOnly.delete(key);
  for (const receipt of receipts) indexRecord(receipt);
  if (receipts.length) refreshRecoveryOutcome(key);
}
export const draftPersistence = {
  hasMemoryOnly: () => memoryOnly.size > 0 || pageOnlyDrafts.size > 0,
  removeConfirmedPageCopy,
  storePageCopy,
  cancelPageCopy,
  retryPageCleanup,
  isPageCleanup: (key: string) => pageOnlyDrafts.get(key)?.cleanupOnly === true,
  getPageOnlyDraft: (key: string) => pageOnlyDrafts.get(key)?.value,
  getPageOnlyPredecessor: (key: string, value: string) => {
    const copy = pageOnlyDrafts.get(key);
    return copy?.value === value ? copy.predecessor : undefined;
  },
  setPageOnlyDraft: (key: string, value: string | null) => {
    if (value === null) pageOnlyDrafts.delete(key);
    else pageOnlyDrafts.set(key, pageOnlyRecord(key, value));
    syncUnloadWarning();
    notify();
  },
  hasPendingRecoveryHistory: (owner: DraftOwner) =>
    [...byKey.keys()].some((key) => draftBelongsTo(key, owner) && pendingHistory(key).length > 0),
  retryRecoveryHistory,
  savedDraftKinds: (owner: DraftOwner) => savedDraftInventory(owner).kinds,
  savedDraftInventory,
  warning: (key: string) => problems.get(key),
  isStored: (key: string, value: string) => {
    const item = memory.get(key);
    if (!item || item.value !== value) return false;
    const coverage = storedCoverage(item, false);
    return coverage.session || coverage.durable;
  },
  getItem: load,
  capture: (key: string): RecoveryDraft | null => {
    load(key);
    const item = memory.get(key);
    return item?.value != null ? { ...item, clock: { ...clockOf(item) } } : null;
  },
  acknowledge: (submitted: RecoveryDraft) => {
    if (!valid(submitted) || submitted.value === null) throw new Error('Invalid submitted draft');
    write(submitted.key, null, submitted);
  },
  setItem: (key: string, value: string) => write(key, value),
  removeItem: (key: string) => {
    if (load(key) !== null) write(key, null);
  },
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: () => revision,
  list: (owner: DraftOwner) => {
    ensureIndex();
    const scope = JSON.stringify([owner.workspace_id, owner.id]);
    const cached = viewCache.get(scope);
    if (cached) return cached;
    visitStorage(
      () => sessionStorage,
      (store, key) => {
        if (!draftBelongsTo(key, owner)) return;
        const raw = store.getItem(key);
        if (raw !== null) readMirror(key, raw);
      },
    );
    const result: RecoveryDraft[] = [];
    for (const key of byKey.keys()) {
      if (!draftBelongsTo(key, owner)) continue;
      const values = new Set<string>();
      for (const item of outstanding(key))
        if (item.value !== null && !values.has(item.value)) {
          values.add(item.value);
          result.push(item);
        }
    }
    result.sort((a, b) => b.updatedAt - a.updatedAt || a.writer.localeCompare(b.writer));
    viewCache.set(scope, result);
    return result;
  },
  warnings: (owner: DraftOwner) => [...problems].filter(([key]) => draftBelongsTo(key, owner)),
  hasLocalCopies: (owner: DraftOwner) => {
    ensureIndex();
    return [...byKey.keys()].some((key) => draftBelongsTo(key, owner));
  },
  removeLocalCopies: (owner: DraftOwner, preserveMemoryOnly = false) => {
    // Explicit recovery deletion or confirmed logout of this exact mapped actor; never autosave.
    const cleanup = removeStoredCopies(owner);
    const complete = cleanup.bodiesRemoved && cleanup.receiptsRemoved;
    if (!complete) indexed = false; // A later same-document login must reread surviving disk copies.
    for (const key of new Set([...memory.keys(), ...byKey.keys()]))
      if (draftBelongsTo(key, owner))
        forgetLocalCopy(key, preserveMemoryOnly, cleanup.bodiesRemoved);
    if (!preserveMemoryOnly)
      for (const key of pageOnlyDrafts.keys())
        if (draftBelongsTo(key, owner)) pageOnlyDrafts.delete(key);
    syncUnloadWarning();
    notify();
    if (!complete) throw new Error('Some saved browser drafts could not be removed.');
  },
  migrate: (owner: DraftOwner) => {
    try {
      const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i));
      for (const key of keys)
        if (key && draftBelongsTo(key, owner)) {
          const wasLoaded = memory.has(key);
          const value = load(key);
          if (value !== null && !wasLoaded) write(key, value);
        }
    } catch {
      /* Preserve originals when a recovery copy cannot be written. */
    }
  },
  restore: (item: RecoveryDraft, owner: DraftOwner) => {
    if (!draftBelongsTo(item.key, owner) || item.value === null)
      throw new Error('Draft is outside this account');
    const previous = load(item.key),
      previousCopy = memory.get(item.key);
    if (previous !== null && previous !== item.value && previousCopy) {
      const backupWriter = crypto.randomUUID();
      const backup = {
        ...previousCopy,
        writer: backupWriter,
        clock: advanceClock(clockOf(previousCopy), backupWriter),
      };
      localStorage.setItem(physical(backup.key, backup.writer), JSON.stringify(backup));
      indexRecord(backup);
    }
    // Restoring is an explicit fork of the selected copy, not a merge with unrelated text.
    memory.set(item.key, item);
    write(item.key, item.value, undefined, true);
  },
};
function removeIndexedSlot(slot: string) {
  const affected = new Set<string>();
  for (const [key, entries] of byKey)
    for (const page of entries.keys()) {
      if (physical(key, page) !== slot) continue;
      entries.delete(page);
      affected.add(key);
    }
  return affected;
}
function reindexActive(keys: Iterable<string>) {
  for (const key of keys) {
    const item = memory.get(key);
    if (item) indexRecord(item);
  }
}
function refreshIndexedSlot(slot: string) {
  let raw: string | null;
  try {
    raw = localStorage.getItem(slot);
  } catch {
    return; // An inaccessible store is not evidence that its known copy was removed.
  }
  const item = parsedRecord(raw);
  if (raw !== null && (!item || slot !== physical(item.key, item.writer))) return;
  const affected = removeIndexedSlot(slot);
  if (item) {
    indexRecord(item);
    affected.add(item.key);
  }
  reindexActive(affected);
}
function refreshStoredCoverage() {
  for (const item of memory.values()) {
    if (!item || item.value === null) continue;
    const { session, durable } = storedCoverage(item);
    storageOutcome(item, true, session, durable);
  }
  for (const key of byKey.keys()) if (memory.get(key)?.value == null) refreshRecoveryOutcome(key);
}
function receiveStorageChange(event: StorageEvent) {
  if (event.key !== null && !event.key.startsWith(prefix)) return;
  if (event.key === null) {
    indexed = false;
    byKey.clear();
    reindexActive(memory.keys());
  } else refreshIndexedSlot(event.key); // Queued events may describe an older physical value.
  // RAM is never evidence of a saved copy; inspect both physical stores independently.
  refreshStoredCoverage();
  notify();
}
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    try {
      if (event.storageArea !== localStorage) return;
    } catch {
      return;
    }
    receiveStorageChange(event);
  });

// The document-owned warning is attached only while an unsaved copy has no storage.
// Authentication teardown cannot remove it, and it exposes no draft contents.
