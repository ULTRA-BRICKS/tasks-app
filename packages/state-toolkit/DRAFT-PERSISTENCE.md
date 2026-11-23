# Opt-in draft recovery projection (UB-113)

Supported granular entry: `@ultrabricks/state-toolkit-async/draft-persistence`.
The core Runtime is an exact public peer, never bundled into this module.

`createDraftPersistence<O>(runtime, { namespace, owner, owns, ports })` borrows the
caller's existing Runtime. One signal publishes a revision number for an external
store subscription. The factory neither creates nor disposes that Runtime.
There is no application singleton or browser-global access at import time.

The instance binds one owner. Account changes require disposal and a new instance.
`owns(key, owner)` is the caller's explicit allowlist of chosen draft keys and its
account boundary. Every key operation checks the bound owner. Recovery methods
also intersect their supplied owner with the bound owner policy. The caller must
keep the owner and policy stable, and exclude sensitive projections.

Ports provide local storage, session storage, an event subscription, a clock,
globally unique IDs and a presentation path. Storage accessors may throw. The
event adapter must deliver events from its chosen local storage area only;
session/foreign storage events must be filtered by that adapter. IDs must be
globally unique nonempty strings and cannot be `__proto__`, `constructor` or
`prototype`. Each factory allocates its own writer ID; no session-shared writer
ID is read or retained.

## Lifecycle and UI

Hydration reads storage without writing a session mirror. `getItem`, `capture`
and `list` may populate private caches; none persists on a mere read. Call
`connect()` in the host's effect/lifecycle, outside rendering, to start storage
events; its returned teardown disconnects that connection. Multiple calls while
connected share one connection. Dispose the projection before disposing its
Runtime. Cleanup also works if the caller has already disposed the Runtime.
Disposal is idempotent, disconnects owned subscriptions and clears private
caches. Captured events, acknowledgements and connection teardowns become inert.

`subscribe` and `getSnapshot` implement an external revision store. Ordinary
`getSnapshot()` returns the same number until a publication. `setItem` synchronously
updates the UI projection and attempts storage; debounce belongs to the application
writer, not to draft display. Runtime mutation guards run before storage, caches
or lifecycle flags change. An observer error after accepted publication propagates
as the Runtime's committed `NotificationError`; it is not a storage failure or a
rollback of the accepted text.

## Revisions, recovery and limits

Capture immediately before submission and acknowledge that exact immutable
capture only after the application's writer confirms success. A changed draft
gets a fresh revision even in A → B → A; setting identical current text retains
its revision. An acknowledgement names a revision, never its text. An old receipt
cannot clear a newer identical body. Writer/transport outcomes remain owned by
the application even if its component unmounts.

Each writer has its own durable value slot. Receipts have immutable distinct
slots. Causal clocks, exact receipts and recovery lineage come from the Tasks
recovery protocol; no shared last-writer-wins slot or read-before-write CAS is
introduced. Foreign events re-read their durable slot and only update the
recovery index. They never overwrite active tab text or echo writes. Independent
values remain available through `list(owner)` for explicit resolution. Multiple
copies with identical text may remain, because their revision identities differ.

`restore` first durably backs up the current copy with its original revision
identity, then forks the chosen copy to a fresh revision. If the backup fails,
restore leaves current text in place, exposes a warning and throws
`STATE_DRAFT_BACKUP`. Retry storage and explicitly retry the restore. No multi-key
atomicity is claimed: a crash between backup and new write can leave extra copies.

Both storage ports can fail; current input remains in memory. `warnings(owner)`
returns typed metadata without draft bodies. `retry(key)` retries pending
records explicitly. A durable-only copy has an `unreadable` mirror warning;
`session-only` and `memory-only` identify increasingly fragile recovery.
Quota, browser eviction and process crashes can still lose copies not durably
written. Storage calls are synchronous and may affect input latency; no browser
latency or adoption budget has been measured in this isolated unit slice.

An unavailable hydration read reports `unreadable` for the requested or otherwise
attributable opted-in key, rather than treating inaccessible storage as empty.
Explicit retry rechecks that projection, including a cached empty result. It
adopts recovered text only if no local intent has since been accepted; otherwise
the recovered copy appears in `list` for explicit resolution. Reads and recovery
discovery do not echo writes.

Failed imported value writes retry in fresh unique recovery slots, preserving
their exact revision identity. Imported writer IDs may be shared by concurrent
migrations, so retry never writes the old intent back into that shared slot.
This preserves both a durable successor and the failed intent, including after
the successor is acknowledged or has identical text from a later revision.
The existing unknown-format preflight is a preservation check, not a CAS.
Identical current text is a no-op only when there is no pending failed write for
that key; explicit retry remains available for pending writes and failed reads.

Performance remains a research **NO-GO** for broad adoption: immutable acknowledgement
receipts grow without bound and recovery listing can perform quadratic receipt
comparisons. Identity/causal-clock index fast paths and redundant-text no-ops
remove bounded work but do not resolve those costs. Automatic compaction needs
a separately proven retention protocol; no receipts are opportunistically deleted.

The envelope has an explicit schema and namespace. Durable paths must match the
record's key and writer; session paths must match its key. Unknown/future,
malformed, wrong-path and foreign envelopes are not accepted. Unknown records
are preserved and warned about when attributable to an opted-in key; automatic
writes/retry cannot downgrade an occupied unknown slot. `removeLocalCopies` only
removes accepted records in the requested and bound owner intersection. It never
blindly deletes unknown entries or other writers' unrelated records. There is
no automatic receipt/writer garbage collection.

`migrate(owner)` explicitly promotes accepted namespaced session envelopes.
Promotion forks into this instance's writer slot and preserves the reconciled
copy's revision; it never writes a session copy over another writer's slot.
Legacy application session strings and the previous application-specific
envelopes require an application adapter with an explicit validation policy;
they are not silently treated as text by this schema. Existing Tasks files and
their tests remain untouched. This slice does not claim wire compatibility with
the old application's unversioned schema.

## Proposed integration adapters

For Tasks Knowledge, create one instance alongside the existing application
Runtime/account lifetime. Keep the existing key construction and account type in
the Tasks adapter. Its `owns` policy checks the selected Knowledge draft key
families against that account. Wrap browser storage accessors and filter
`storageArea` in `subscribe`; call `connect` from an effect. Replace the existing
draft storage calls with the factory methods. Capture the sent revision in the
writer and acknowledge the capture on confirmed success. The recovery dialog
uses `list`, `warnings`, `restore` and explicit `removeLocalCopies`. Convert old
text only in an explicit adapter migration, retaining originals until the new
copy is confirmed durable.

For the Boards dialog draft, instantiate with the dialog's existing Runtime and
board/account-scoped owner. Opt in only the chosen dialog fields, retaining key
construction, validation and serialization in Boards. `getItem` seeds its UI
projection; immediate `setItem` keeps entered text available. Capture on submit,
acknowledge on confirmed writer success, and preserve the capture through
cancel/unmount for the writer's outcome processing. Use the application's
operation scope for UI publication authority; this persistence module adds no
second scheduler, writer, undo journal or Runtime. Dispose and reconnect at the
appropriate provider lifetime rather than creating global state.

The coordinator must add package exports, integrate both adapters and verify
browser/React behavior and real two-tab acceptance. Deterministic storage clients
in this slice are unit evidence, not two real browser tabs.

## Synchronous callback boundary

One factory operation owns its synchronous ports and listener delivery. Nested
commands, hydration reads, connection changes and disposal reject before effects;
getSnapshot and warnings remain read-only. Memory and external storage are not a
transaction. An accepted outer write survives a setter that writes then throws.
Both external ports are attempted with the same accepted revision before unknown
programmer errors propagate with original identity. Multiple failures aggregate.
Known browser quota/security exceptions are availability warnings. Other injected
storage failures require an explicit isStorageFailure classifier; no StateError
is implicitly treated as quota. No write is rolled back or promised atomic.

`importCopy` is an explicit validated new-schema conversion boundary used by the
Tasks legacy adapter. Each accepted import uses a fresh physical writer slot,
preserving the input's value version, clock and exact receipt identity. Repeated
imports can retain multiple copies of the same revision; they cannot overwrite a
shared imported writer's successor. Retry also separates foreign pending copies
into fresh slots. This is not atomic cross-tab compare-and-swap. It never decodes
legacy wire data. `hasRecord(key)` includes known
receipts, allowing the adapter to distinguish an acknowledged projection from
one never migrated, even if old-original cleanup failed. Legacy originals are
removed only after the converted value is confirmed durable. Unversioned raw
session copies get a unique migration writer per owner instance.

The Tasks Knowledge adapter and its effect-connected provider live in the
tasks-app repository; this repository contains no consumer of the module, so
its tests are the only evidence recorded here. Production UI
synthetic-browser evidence is separate from the library unit evidence. Boards
adoption remains a separate integration; no broader adoption or cost win is
claimed by this document.

## Revision host boundary

`DraftRevisionHost` is the actual borrowed dependency: a numeric revision cell,
its subscription, and a synchronous phase assertion. Existing Runtime instances
implement it directly. Native comparison adapters may supply a plain revision
owner instead, without a derived-value graph or a second document Runtime. They
must enforce the notification, transaction and disposal boundaries they expose;
a native host does not acquire Runtime's graph/transaction guarantees merely by
satisfying this interface. The persistence owner enforces its own callback
reentry rule and never disposes the borrowed host. Both owners must run the same
recovery tests; historical native builds without recovery remain distinct controls.
