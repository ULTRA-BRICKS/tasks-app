# HYP-1711 — final concurrency and bounded-read corrections

Worktree: `/home/ultra/work/tasks-app-HYP-1711-20261016`.
Branch: `fix/HYP-1711-comment-identity-20261016`.
HEAD: `646f09718cb47b055cc14688e761fe9a957aa236`.

Sole writer; exactly the three supplied source-review corrections. Read AGENTS,
session safety, checkpoint, and comment identity repair contract. No recreation,
pool abstraction, dependencies, schema/index migrations, external review, tracker,
Telegram, commit, push, shared hooks, or production access. Existing staged index
is preserved; all corrections and this report are unstaged. Only the supplied
synthetic PostgreSQL connection file was used; its URL is not included here.

## Corrections

1. PostgreSQL operator apply explicitly selects READ COMMITTED before statements,
   then takes the workspace transaction advisory lock before membership. Direct
   reconciliation apply checks actual `SHOW transaction_isolation`, rejects
   REPEATABLE READ / SERIALIZABLE with
   `UNSUPPORTED_RECONCILIATION_ISOLATION`, and acquires the workspace lock before
   module/evidence reads. The lock lasts through CAS deletion, audit, receipt and
   commit. Preview retains the existing read-only REPEATABLE READ transaction.
   Documentation explains why a lock SELECT under higher isolation can itself
   establish a stale snapshot before waiting.

   Caller inspection: bind.mjs `bindLinearSources` and append.mjs
   `appendLinearRecords` lock the actor workspace for apply; app.mjs routes these
   through `run(false, ...)`. service.mjs `applyImport` locks the workspace before
   `checkExisting` and native/source-map writes. linear-live/store.mjs
   `assertJobFence` takes the same lock; engine.mjs and export.mjs invoke that fence
   before their transactional writes. `createNativeSource` uses append apply for
   comments. The PostgreSQL adapter implements the shared lock as
   `pg_advisory_xact_lock(hashtext(workspace))`; ordinary write transactions use
   BEGIN (normal READ COMMITTED), while read-only transactions use REPEATABLE READ.
   No existing writer or adapter was changed. Direct callers remain responsible
   for resolving actor authorization under the workspace lock.

2. Four exact-key batches replace per-candidate comment, issue mapping, source
   person and native author reads. Input bounds are respectively 100, 50, 50 and
   100 IDs. All are workspace-scoped; source mappings also constrain organization.
   Existing selected/reverse mapping batches and conflict detection remain.
   Maps preserve null evidence, field shapes and sorted candidate order. No
   source-record, receipt, snapshot/hash or archive/reference logic was removed.
   The actual fifty-candidate regression counts every `one`/`all` read: 12 total
   preview reads, including four history reads, instead of 258. It still applies
   all 50 pairs and compares archived reference rows against actual SQL matches.

3. History preflight aggregates bytes over a derived, workspace-scoped SELECT
   with LIMIT 100001, rather than aggregating all workspace rows. Count >100000
   or bytes >8000000 refuses before history fetch. Existing complete-fetch count
   consistency, per-candidate row/byte caps, reverse-binding cap, and stale-plan
   checks remain. Identifiers come only from the existing fixed table/column lists.

## Adversarial evidence

- Two actual PostgreSQL connections: a READ COMMITTED holder takes the workspace
  lock; operator apply starts on another connection; the holder observes an
  ungranted advisory lock in `pg_locks` before changing anything. No arbitrary
  sleep. The holder then commits a real `bindLinearSources` competing binding to
  the legacy row. Before the fix, apply succeeded; after the fix it refuses with
  PLAN_CHANGED. Comments, mappings, import receipts and activity exactly match
  the holder's committed snapshot, including the preserved legacy comment.
- The same interleaving downgrades owner membership to member (revokes admin).
  Before the fix apply succeeded; after it refuses FORBIDDEN. Downgrade avoids
  deleting a membership referenced by fixture issues.
- Direct apply after an established REPEATABLE READ or SERIALIZABLE snapshot
  refuses; both cases previously succeeded.
- Both history tables get 100001 extra rows using one recursive CTE insert per
  table, on SQLite and PostgreSQL. Preview and apply refuse; only one preflight
  query touches the over-budget table, its SQL bounds rows before aggregation,
  and comments/mappings/receipts stay unchanged. Final assertions also inspect
  returned count >100000 and show outbox bytes <8000000, isolating the row cap.
- Existing reference conservation, stale hashes, rollback, timestamp precision,
  privacy, native-job and replay tests remain in the focused suite.

## Test runs

All runs use ordinary PATH-resolved guarded `bun`, one test command at a time,
with outer `timeout 180`; PostgreSQL retains the project's existing test timeout
of 30000 ms. No test cap, skip policy, or timeout was increased.

| Run | Result | Evidence under `logs/final-concurrency/` |
| --- | --- | --- |
| SQLite red, reconciliation + operator transaction contract | 40 pass / 4 expected fail, exit 1 | `red-sqlite.log` |
| First PostgreSQL attempt inside sandbox | connection refused; no acceptance evidence | `red-postgres.log` |
| Authorized loopback PostgreSQL red | 8 fail, including 2 fixture errors subsequently corrected | `red-postgres-network.log` |
| PostgreSQL red with corrected fixtures | 4 expected fail: two race outcomes and two unbounded query shapes | `red-postgres-fixtures.log` |
| SQLite focused green, three reconciliation files | 47 pass / 0 fail, 732 assertions, exit 0 | `green-sqlite.log` |
| Actual PostgreSQL focused green | 40 pass / 1 existing SQLite-only skip / 0 fail, 776 assertions, exit 0 | `green-postgres.log` |

Final SQLite verification including the isolated row-cap assertions: 47 pass /
0 fail, 738 assertions, exit 0, 12.74 seconds (`green-sqlite-final-retry.log`).
The first final attempt timed out waiting for the shared Bun guard (exit 124,
empty `green-sqlite-final.log`; no tests executed). The retry used identical
limits and normal guarded Bun. Final actual PostgreSQL verification: 40 pass / 1 existing SQLite-only skip /
0 fail, 782 assertions, exit 0, 23.47 seconds (`green-postgres-final.log`). The coordinator's previous 504 SQLite/unit and
125 PostgreSQL results are context only, not reruns of this source snapshot.

## Source fingerprints

SHA-256 (current worktree files):

```
caa68f5ebd42519db7549213f0eb434e2faee2c1b3b9a361cb029e1c1cf6bf27  docs/COMMENT-IDENTITY-REPAIR.md
6ec2e312407aebfa716f75b86fc1909d80b0bde85ba1766cc70dc5b7716beca5  packages/server/modules/linear-import/reconcile-comments.mjs
e2d05ee021d9825a36539fd284676de3d9984eb6a490d7b84bdf4909f4e3165e  scripts/reconcile-linear-comments.mjs
3f3b2dcaf810c15f096a2066bb4fd2c075850b47f2f0986a56c842092b324d3a  tests/unit/linear-comment-reconciliation.test.mjs
77284b6b36fd7545b225633b103dde371726055527f6491ea13c71ee918941f1  tests/unit/linear-comment-reconciliation-postgres-cli.test.mjs
542cc46956bd7827e484ef8d362202a8a5041ff0d3c9d1536659178b97a5e01b  tests/postgres/comment-reconciliation.test.mjs
```

Staged binary diff SHA-256 before/after:
`e90f04cc6fb348fbf14fdb561c8f8e2bdfa7174e9102e219475126c7c398cd54`.
Byte comparison succeeded. No index write was attempted.


Focused commands (logs redirected as listed above):

```sh
timeout 180 bun test tests/unit/linear-comment-reconciliation.test.mjs tests/unit/linear-comment-reconciliation-postgres-cli.test.mjs tests/unit/linear-comment-reconciliation-cli.test.mjs
TEST_DATABASE_URL="$(cat /home/ultra/work/tasks-read-bugs-evidence-20261016/resume-20261016/postgres-test-url)" timeout 180 bun test --timeout 30000 tests/postgres/comment-reconciliation.test.mjs
```

Changed-file Oxlint with `--deny-warnings`, Oxfmt `--check`, and `git diff --check`
all completed successfully (exit 0). No review was commissioned.

Unstaged six-file source/test/doc patch: `logs/final-concurrency/source.diff`.
SHA-256: `a919af8b9a72a59ae3feaccc52207a6fe40a4b3fcd9a41b465680b766f641938`.
The report and bounded evidence logs are also left untracked for the coordinator.


## Completion and handoff

Completion self-check: all three requested corrections, red-first regressions,
focused SQLite and actual synthetic PostgreSQL verification, caller inspection,
documentation, reference conservation checks and staged-index preservation are
complete. No additional findings or wishlist are being deferred from this scope.
No test process from this work remains active. Full gates and final focused
source review belong to the coordinator; nothing was committed, pushed, deployed,
or represented as production repair.
