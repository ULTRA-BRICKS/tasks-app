# HYP-1711 indexed streaming correction

Worktree: `/home/ultra/work/tasks-app-HYP-1711-20261016`.
Base HEAD: `646f09718cb47b055cc14688e761fe9a957aa236`.
Sole writer; existing staged source preserved. All corrections are unstaged additions to that source. No tracker/Telegram, commits, pushes, deployment, production connection, production migration, or production data mutation occurred.

## Scope and operator boundary

The coordinator supplied production observations: outbox 36,259 rows / 87,229,242 payload bytes, activity 9,871 rows / 9,572,791 payload bytes. Those exceed the old whole-table byte guard. I did not inspect production.

**Production schema migration 0009_history_workspace_id.sql is required and has NOT been applied.** It creates nonunique `activity(workspace_id,id)` and `outbox(workspace_id,id)` indexes. The existing activity index is `(workspace_id,issue_id,created_at)` and cannot supply this ordering. The normal migration registry now advances to version 9; no old migrations, readiness rules, or repair-command migration behavior changed. Coordinator/operator approval and normal release gates remain required.

## Exact changed source files

- `packages/server/modules/linear-import/reconcile-comments.mjs`: replace whole-table history fetch/byte admission with bounded key counts and streamed fitting-prefix pages.
- `packages/db/migrations/0009_history_workspace_id.sql`: new normal migration, both nonunique indexes.
- `packages/db/index.mjs`: register migration 9.
- `tests/unit/linear-comment-reconciliation.test.mjs`: real-database streaming, resource, archive, migration, admission and plan regressions; existing PostgreSQL fixture imports this file unchanged.
- `tests/unit/regressions.test.mjs`: expected normal schema version advances from 8 to 9.
- `docs/COMMENT-IDENTITY-REPAIR.md`: per-page limits, combined admission limit, explicit unapplied production migration boundary.

No prevention, operator implementation, transaction mode, reverse-map limit, batch identity lookup, source naming, or historical row-writing code changed.

## Resource and query contract

- Admission reads at most 100,001 indexed keys per history table, without loading payloads. The admitted total across both workspace history tables must not exceed 100,000 rows.
- Each page considers at most 1,024 workspace/id keyset candidates. The database computes each candidate's stored-field bytes and a cumulative window sum in ID order. Only the fitting prefix at or below 8,000,000 stored bytes is fetched.
- Candidate/window intermediate rows contain only ID and byte totals. The final fetch uses an ID subquery; subsequent pages apply the cursor to both candidate and final lookups. There is no OFFSET, global cursor, candidate-dependent LIKE query, or interpolated user identifier.
- Initial cursor is null, with separate first-page SQL, so an empty-string ID is visited. The final empty probe confirms completion. Empty pages with expected rows remaining, oversized rows, and excess visitation refuse with `REFERENCE_SCAN_BUDGET_EXCEEDED`.
- Matcher behavior, SQLite ASCII case/raw-NUL semantics, PostgreSQL case-sensitive substring semantics, 1,000-reference-per-table limits, and 2 MB candidate archive limits are retained. Preview snapshot and apply READ COMMITTED/workspace-lock contracts are unchanged.
- Application retention is one fetched page plus the existing bounded candidate archives, not total history size. Tests intercept real `tx.all` results and measure every returned stored field, assert at most 1,024 rows/8,000,000 bytes per page, and compare the complete ordered ID visitation to the database inventory (including empty ID), with no duplicates. They compare complete applied archives against actual SQL LIKE matches.

SQLite observed stored bytes per page, including the final empty probe:

- activity: `[7991701,2097674,127011,46534,0]` (10,262,920 total bytes).
- outbox: `[7997631,1968082,60467,21639,0]` (10,047,819 total bytes).

The fifty-candidate test now uses deterministic IDs with references on the 1,024-row boundary, uppercase on the next page, and SQLite raw NUL on the boundary. It asserts 18 evidence reads: 8 existing identity/module reads, two admission counts, six nonempty history pages and two empty probes. Query count depends on pages, not 50 candidates.

## Indexed retrieval evidence

Tests seed 20,000 real foreign-workspace rows for each table, retain sparse target history, run ANALYZE, and execute EXPLAIN on the exact production page SQL, both first and cursor pages. No planner settings or INDEXED BY are used. Full plans are in the test logs.

SQLite EXPLAIN QUERY PLAN confirms final payload retrieval via `SEARCH ... USING INDEX ..._workspace_id (workspace_id=? AND id=?)`, and cursor candidate retrieval via `(workspace_id=? AND id>?)`. PostgreSQL EXPLAIN confirms `Index Scan using activity_workspace_id` and `Index Scan using outbox_workspace_id`, with workspace/cursor conditions. The normal migration test recreates version 8's schema state, runs migration 9, verifies idempotent replay, verifies nonunique index definitions, and compares unchanged history snapshots.

An initial join form produced unnecessary SQLite workspace rescans: the focused run took 78.23 seconds. A bounded-ID subquery produced point lookups; final SQLite repair plus migration regressions completed in 12.08 seconds. This query-form correction is supported by actual plans and timings, not raised constants or test timeouts.

## Failures and corrections recorded

- `streaming-evidence/red-sqlite.log`: both >8 MB total-history tests failed on the original code with `REFERENCE_SCAN_BUDGET_EXCEEDED`, before product changes.
- `streaming-evidence/red-index.log`: both actual SQLite index-plan regressions failed before the migration. Outbox scanned its global primary-key index; activity used its workspace/issue/time index plus a sort. Initial test setup mistakes (missing foreign activity parents and invalid JSON outbox reference payload) were corrected before this recorded RED run.
- `streaming-evidence/red-postgres.log`: initial restricted-context attempt failed with loopback `ECONNREFUSED`, so it is NOT PostgreSQL RED proof. Authorized loopback execution subsequently reached the same private synthetic fixture successfully. No alternative database URL was selected or printed.
- Early restricted Bun invocations emitted a guard temporary-directory read-only error. Final verification used the normal guarded Bun with authorized temporary-directory access; no guard bypass was used.
- `streaming-evidence/sqlite-semijoin.log`: 41 pass / 2 fail due to the added test incorrectly expecting `migrate().applied` to be an array instead of its actual boolean. Corrected the test expectation.
- `streaming-evidence/red-schema-version.log`: existing schema regression failed `9 !== 8`; updated its explicit version expectation to 9.
- Initial restricted formatter invocation reached its 60-second shell timeout after editing files. The normal installed formatter completed with authorized subprocess access in under one second, using the same 60-second bound. No timeout was raised to obtain a pass.

## Final verification and handoff

- `timeout 120 bun test tests/unit/linear-comment-reconciliation.test.mjs tests/unit/regressions.test.mjs`: **49 pass, 0 fail**, 881 expectations, 12.08 seconds. `streaming-evidence/sqlite-final.log`.
- With only the authorized private synthetic fixture URL: `timeout 180 bun test --timeout 30000 tests/postgres/comment-reconciliation.test.mjs`: **49 pass, 1 existing SQLite-only skip, 0 fail**, 954 expectations, 41.20 seconds. `streaming-evidence/postgres-final.log`. The 30-second PostgreSQL per-test timeout is the existing repository convention, unchanged. PostgreSQL page-byte arrays were activity `[7991701,2097674,127010,46534,0]`, outbox `[7997631,1968082,60461,21639,0]`.
- `timeout 120 bun run typecheck`: **exit 0**, Oxc type-aware/type-check, deny warnings. `streaming-evidence/types.log`.
- `timeout 120 bun run typecheck:tsc`: **exit 0**. `streaming-evidence/tsc.log`.
- Installed `oxfmt --check` on all five changed JS/document files: **exit 0**. `streaming-evidence/format-check.log`.
- `git diff --check`: **exit 0**.

No new test skips were added. The existing SQLite-only raw-NUL test cannot run on PostgreSQL text and remains its one existing skip. SQLite executes that case.

Coordinator owns final full suites, staged source review, merge/release and explicit operator approval for production schema/data writes. This work does not claim deployed or production repair acceptance.

Staged-diff SHA-256, unchanged at final handoff: `5d3be9f816bedcb18fd15220193db8f9105fcd0a74f990df05fad14603fc8e8f`. No staging command was run. Evidence logs are ignored local artifacts; this report records their essential results for continuity.

Completion self-check: all requested scoped code, migration, operator documentation and focused verification are complete. No active verification processes remain. No additional architecture work or unrelated fixes were introduced; the remaining work is the coordinator-owned full-suite/review/release sequence and operator-approved production migration/repair.
