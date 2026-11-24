# HYP-1711 preventive correction — verification in progress

Scope: this isolated worktree only; sole source writer. Existing staged reconciliation and unstaged PostgreSQL/operator changes are preserved. No index updates, commits, pushes, tracker/Telegram, production access, schema changes or migrations performed.

Before editing, read AGENTS.md, REPORT.md, RESUME-REPORT.md and session safety/checkpoint instructions. Observed coordinator marker `/home/ultra/work/tasks-read-bugs-evidence-20261016/resume-20261016/app-full-final.exit` exists with value `0` before any edits.

## Correction

- `packages/server/modules/linear-import/comment-identity.mjs`: shared compact check of previously unmapped source comment UUIDs, at most 100 IDs per query, parameterized and scoped to the actor workspace. No body-based matching or implicit adoption. Typed HTTP 409 `COMMENT_SOURCE_BINDING_REQUIRED`, with explicit binding/reconciliation and no-changes guidance. No colliding ID or body in the response.
- `packages/server/modules/linear-import/service.mjs`: invoke from `checkExisting` after the existing fully mapped replay path, shared by bulk planning and apply.
- `packages/server/modules/linear-import/append.mjs`: invoke immediately after `loadReferences`, only for unmapped comments, shared by planning and apply.
- `tests/unit/linear-comment-prevention.test.mjs`: real HTTP/relational synthetic regressions; bulk and append plan/apply collisions, including insertion after valid planning; foreign-workspace privacy/control and completed mapped replay. Shared fixture supports coordinator-provided TEST_DATABASE_URL with isolated PostgreSQL schemas.
- `PREVENTION-REPORT.md` and `prevention-evidence/`: report and exact command logs.

## Recovery boundary

Read `bind.mjs`: POST `/api/v1/imports/linear/bind` supports explicit comment target selection, workspace lookup, matching content, immutable existing source bindings, and preview/plan-hash apply. It requires a completed source-organization import. Thus it is a supported append recovery path; it is NOT a direct first-import collision recovery shortcut. A blocked first bulk import needs explicit operator reconciliation/planning. No automatic alternate import, merge, deletion, or source adoption was added. Existing already-created duplicate pairs remain the separate manual reconciliation operation.

## Evidence so far

- Initial `timeout 300 bun test tests/unit/linear-comment-prevention.test.mjs`: exit 1, 0 pass / 6 fail, 91 expectations. All four collision tests observed two rows. Two control failures were a test fixture error (foreign issue missing required status), corrected by creating a real foreign status. Runner also reported required cache mktemp permission failure; this is not clean acceptance. Log: `prevention-evidence/red.log`.
- Normal permission escalation allowed the unchanged guarded Bun runner to use its required cache; no guard/lock environment changes or alternate binary.
- Clean red, same command: exit 1, 2 pass / 4 fail, 101 expectations, 5.04 seconds. All four failures: expected one comment, received two. Both foreign-workspace/replay controls passed. Log: `prevention-evidence/red-clean.log`.
- `timeout 120 bun run lint`: exit 0, Oxlint/FSD (116 source files), `prevention-evidence/lint.log`.
- `timeout 120 bun run typecheck:tsc`: exit 0, `prevention-evidence/tsc.log`.
- `git diff --check`: exit 0.
- Green focused run started with normal permission escalation, but its log remains empty while awaiting the global guarded test lock. No green result claimed yet.
- TEST_DATABASE_URL is unset. Requested coordinator execution against the authorized synthetic PostgreSQL service; no connection information discovered or production access attempted. Prior candidate's PostgreSQL results are not prevention acceptance.

Final full suites and release remain with the coordinator. No independent review or full-suite acceptance claimed for this bounded change.

## Expanded controls and final static checks

Added a fresh bulk snapshot replay with an existing canonical mapping plus a raw UUID row, and a real explicit-binding preview/apply followed by append replay. These exercise the mapped paths rather than only the completed-import early return. The focused file now contains eight tests. Added `tests/postgres/comment-prevention.test.mjs` as the explicit PostgreSQL entry point; it fails closed if TEST_DATABASE_URL is absent and reuses the same eight HTTP cases through the isolated-schema fixture.

The first green attempt exited **124**, with an empty `prevention-evidence/green.log`: no test execution or acceptance. A second attempt uses the same unchanged guarded command and writes `prevention-evidence/green-final.log`.

Final `timeout 120 bun run lint` and `timeout 120 bun run typecheck:tsc`: both **exit 0**, logs `lint-final.log` and `tsc-final.log`. `timeout 60 bun x --no-install oxfmt --check` on the five changed source/test paths: **exit 0**, `format-check.log`. `git diff --check`: **exit 0**. Source SHA-256 values saved in `prevention-evidence/source-sha256.txt`. Formatting was limited to the new helper and new unit test.

Coordinator commands, sequentially through the normal guard after lock availability:

```sh
timeout 300 bun test tests/unit/linear-comment-prevention.test.mjs
# With the coordinator's synthetic local TEST_DATABASE_URL securely configured:
timeout 300 bun test tests/postgres/comment-prevention.test.mjs
```

No production connection is appropriate. The PostgreSQL test entry requires the explicit test URL and the existing fixture creates/drops only random synthetic schemas. Full suites and normal review/release remain with the coordinator.

## Final handoff: verification blocked

Second focused green attempt also exited **124** after 300 seconds; `green-final.log` is **0 bytes**. Neither green attempt executed tests. The normal wrapper/lock was preserved; no cache redirect, lock override, direct Bun binary, or guard bypass was used. No active command from this correction remains.

**No green prevention result or real PostgreSQL prevention result is claimed.** Clean red proves all four current-code duplicate paths; final static checks pass. Final runtime acceptance is blocked on the global test lock and coordinator-provided synthetic PostgreSQL execution. The coordinator's earlier 28 SQLite/operator and 18 PostgreSQL results belong to the prior candidate, not this correction.

Completion self-check: the bounded prevention and eight synthetic regressions are implemented, existing candidate preserved, and exact changed paths/red/static/timeout evidence recorded. Required remaining work is SQLite green, real PostgreSQL green, then coordinator full checks/review/release. No unrelated follow-up was introduced. This is not ready to claim fully verified.
