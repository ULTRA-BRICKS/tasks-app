# HYP-1711 final source-review corrections

Scope: exactly the three findings supplied by the coordinator. Sole writer in
`/home/ultra/work/tasks-app-HYP-1711-20261016`. Existing staged changes preserved;
all corrections remain unstaged. No production access, tracker writes, messages,
commits, pushes, hook changes, or credential discovery.

## Baseline and boundaries

Coordinator supplied staged tree `4e4eb64e9fb7564877f03b93c38755f33ee5c6e5` and
prior verification of 487 unit pass / 1 existing skip / 0 fail, 36 focused, and
26 real PostgreSQL tests. Those results are not reruns of these corrections.
`git write-tree` could not obtain an index lock outside the writable worktree;
no retry or workaround was attempted. Staged binary diff saved before editing
and compared byte-for-byte during work. The supplied `E/app-publish-review.md`
and historical macOS continuity pointer are absent; safety, checkpoint, AGENTS,
and comment identity repair documentation were read.

## Verification in progress

- Red command: `timeout 180 bun test tests/unit/linear-comment-reconciliation.test.mjs -t 'final review'`
- Output: `logs/final-app-review/red.log`.
- Normal guarded Bun only, one test process; initially waiting on shared host lock.
- Real PostgreSQL execution is reserved for the coordinator-provided private
  synthetic environment. Existing PostgreSQL acceptance imports the unit suite,
  so additions there execute against the real PostgreSQL adapter as well.

## Final corrections

Only two existing files have unstaged code changes:

1. `packages/server/modules/linear-import/reconcile-comments.mjs`
   - Resolve `issueId ?? issue` before normalizing the string/object reference,
     matching append's accepted reference forms. Immutable payloads, source maps,
     provenance hashes, author checks and authentication remain unchanged.
   - Reject native comment jobs in `failed` and `blocked` as well as `pending`
     and `processing`. The database has no outbox status CHECK enum. Inspection
     of live-sync store/retry found `pending`, `processing`, `failed`, `blocked`,
     `done`, `superseded`. Terminal `done`/`superseded` rows remain archived and
     do not block; historical `completed` also has a regression control.
   - Replace candidate-by-candidate wildcard queries with one size/count
     preflight and one ordered bounded fetch per history table. Both queries
     are scoped to the actor's workspace. UUID substring extraction and Map/Set
     membership distribute each row once per matching candidate. There are no
     candidate OR/LIKE predicates. Sparse-history scan work is independent of
     candidate count (two table passes, plus actual matched-reference output).
   - Refuse the whole operation with `REFERENCE_SCAN_BUDGET_EXCEEDED` above
     100,000 rows or 8,000,000 stored-field bytes per table, before fetching
     history into JS. SQL byte lengths include all existing table columns;
     SQLite uses BLOB length, PostgreSQL uses octet_length. Count consistency
     is checked after fetch. These conservative limits can refuse a large
     workspace even with few matches; no partial scan is accepted.
   - Retain existing 1,000-reference-per-table and 2 MB per-candidate archive
     refusals. Stop retaining references for an over-budget candidate while
     refusing that candidate; never apply it with a truncated archive.
   - Preserve ordered full rows, substring matching (including embedded,
     repeated and case-varied UUIDs), dialect-specific case semantics, and
     SQLite LIKE's raw-NUL termination. PostgreSQL text cannot store raw NUL.
     Plan hashing/evidence structure and transaction locking are unchanged.

2. `tests/unit/linear-comment-reconciliation.test.mjs`
   - Add actual HTTP append fixtures with string issue references, then clone
     the resulting stored canonical rows to model historical duplicates.
   - Exercise real outbox rows for every live-sync state above. Failed/blocked
     preview and refused apply leave both comment rows and the entire outbox
     unchanged; terminal references survive in the receipt unchanged.
   - Fifty appended candidates and 2,100 sparse rows in EACH history table:
     instrument both `one` and `all`, require exactly two queries per table,
     reject LIKE queries, apply all 50 pairs, and compare every archive against
     the database's original LIKE semantics. This includes repeated/embedded
     and uppercase UUIDs. Also test global-size refusal, both per-table
     reference-count refusals, and stale hashing after a reference mutation.
   - SQLite-specific raw-NUL assertion is explicitly skipped under the
     coordinator's TEST_DATABASE_URL, rather than counted as a PostgreSQL pass.

## Exact verification

All test commands used normal PATH-resolved guarded `bun`; one process at a time.

| Check | Command / evidence | Result |
| --- | --- | --- |
| First red attempt | `timeout 180 bun test tests/unit/linear-comment-reconciliation.test.mjs -t 'final review'`; `logs/final-app-review/red.log` | Exit 124; empty log, shared-lock wait, no tests executed |
| Red retry before product edits | `timeout 600 bun test tests/unit/linear-comment-reconciliation.test.mjs -t 'final review'`; `logs/final-app-review/red-retry.log` | Exit 1; 5 pass / 5 fail / 17 filtered |
| Initial green | `timeout 180 bun test tests/unit/linear-comment-reconciliation.test.mjs`; `logs/final-app-review/green.log` | Exit 0; 27 pass / 0 fail |
| SQLite NUL counterexample before its fix | `timeout 180 bun test tests/unit/linear-comment-reconciliation.test.mjs -t 'NUL termination'`; `logs/final-app-review/red-nul.log` | Exit 1; 1 correct failure / 30 filtered |
| Final green, all regressions | `timeout 180 bun test tests/unit/linear-comment-reconciliation.test.mjs`; `logs/final-app-review/green-final.log` | Exit 0; 31 pass / 0 fail, 612 assertions, 5.45 seconds |
| Format | `node_modules/.bin/oxfmt --write packages/server/modules/linear-import/reconcile-comments.mjs tests/unit/linear-comment-reconciliation.test.mjs`; `logs/final-app-review/format-final.log` | Exit 0 |
| Changed-file lint | `node_modules/.bin/oxlint --deny-warnings packages/server/modules/linear-import/reconcile-comments.mjs tests/unit/linear-comment-reconciliation.test.mjs`; `logs/final-app-review/lint-final.log` | Exit 0, empty clean output |
| Whitespace / staged preservation | `git diff --check`; `cmp /tmp/hyp1711-staged-before.patch /tmp/hyp1711-staged-current.patch` | Exit 0 for both |

The initial five red failures were the expected issue-or-provenance mismatch,
failed/blocked jobs incorrectly yielding a proven pair, 50 activity queries
instead of a bounded batch, and missing oversized-history refusal. The NUL red
showed an extra archived row that SQLite LIKE excluded. No infrastructure error
was relabeled as a red or green test result.

Real PostgreSQL was NOT run here: no private synthetic environment was supplied
and none was searched for. `tests/postgres/comment-reconciliation.test.mjs`
already imports this entire suite against real PostgreSQL fixtures. Coordinator
next check: normal guarded
`bun test --timeout 30000 tests/postgres/comment-reconciliation.test.mjs`
with the coordinator's private synthetic TEST_DATABASE_URL. No production DB,
API or migration access occurred. Full prior unit/focused results were not
repeated or represented as verification of these corrections.

## Final fingerprints and handoff

SHA-256:

- Source `reconcile-comments.mjs`: `2f7b5985b9906f3bbce3497551dc89a6406320ca0338e19e6dc716ed75696e04`
- Test `linear-comment-reconciliation.test.mjs`: `c68e4630f934a075c4d7034cfb80367829799cd9b4828a001cc4e99f977b98c7`
- Staged binary diff, before AND after: `acee0dd722b005b6865d2770f2fa532ea42721087c614bc96a8b9fdd104d8fd9`

No active test process remains. No staged files were edited in the index.
Code corrections and this report remain unstaged; bounded logs remain local
under the existing ignored `logs/` directory (about 13 KB total).

Completion self-check: all three requested source fixes and local SQLite checks
are complete; real PostgreSQL execution is explicitly pending with the
coordinator. No extra feature, architecture, auth, schema or follow-up work was
added. Stop at this handoff; no commit, push, tracker mutation or Telegram send.
