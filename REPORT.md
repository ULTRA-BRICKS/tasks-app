# HYP-1711 source candidate

Worktree: `/home/ultra/work/tasks-app-HYP-1711-20261016`
Branch: `fix/HYP-1711-comment-identity-20261016`
Base/HEAD: `646f09718cb47b055cc14688e761fe9a957aa236` (uncommitted candidate).

## Scope and evidence

The operator supplied evidence of provenance-linked duplicate rows in production. No production connection or inspection was performed by this worker. The linked issue page was inaccessible via the read-only web tool; the detailed supplied requirements and current repository import contracts were used.

Inspected current `linear-import/service.mjs`, `append.mjs`, `bind.mjs`, source-map storage, and live `context`, `domain`, `engine`, `webhook`, `store`, and comment export code. Current import and append use deterministic workspace/source IDs and source-map guards. Bind refuses rebinding an already mapped source identity. Webhooks deduplicate deliveries; reconciliation uses source mappings. Source removals intentionally retain content and record lifecycle state.

Observed defect reproduced with synthetic local data: an imported source-mapped comment and an unbound legacy row whose local UUID equals the original source UUID can coexist as separate active comments. Existing source identity guards do not retrospectively reconcile these two rows. The history of how production acquired those rows is not established. Continued duplicate creation by current sync is not established and is not claimed.

## Changes

- `packages/server/modules/linear-import/reconcile-comments.mjs`: explicit transaction-scoped domain operation, default dry-run, at most 50 specified source UUIDs. A pair requires a valid immutable source-record hash and binding, distinct canonical target, legacy UUID equal to source UUID, same workspace/issue with proven issue binding, proven source author, matching creation time and exact content. Bodies alone never select candidates.
- Canonical identity is the existing source-map target, never whichever row has the lower UUID or matching body. A legacy native author without source attribution requires matching source-person email and actual workspace membership. Unknown/null attribution, mismatched content/time/issue, conflicting mappings, cross-workspace legacy IDs and active native export jobs are preserved and reported.
- Preview returns pair IDs, ambiguity reasons, a deterministic evidence hash, and current/projected workspace comment counts without bodies. Apply requires that exact hash, a local SQLite transaction, and admin permission. Archive budget is 1,000 matching activity rows and 1,000 matching outbox rows per pair, with a 2 MB per-pair serialization bound; larger cases are reported rather than repaired.
- Apply writes a completed `linear_imports` receipt containing exact legacy and canonical snapshots (including authorship, timestamps, version), original mapping/payload, and matching historical activity/outbox references, then removes only the proven legacy active row. Existing import records, canonical content/version/mapping, original audit events and outbox history remain unchanged. A new audit event records old ID → canonical ID and receipt ID. Deletion and audit insertion roll back together. Replaying a completed plan returns its original receipt with `unchanged: true`.
- `scripts/reconcile-linear-comments.mjs`: local existing SQLite file only; no environment database URL, credential flow, migrations or production connection. Reads actual membership. Preview opens the file read-only. Explicit `--apply-plan` opens a write transaction. Unknown/duplicate flags fail closed.
- Two test files exercise real synthetic database/import/HTTP/webhook/CLI paths. No private issue content or supplied production UUIDs were copied into fixtures.

## Operator commands (LOCAL database only)

Preview (read-only; substitute local synthetic/rehearsal IDs):

```sh
bun scripts/reconcile-linear-comments.mjs \
  --sqlite /absolute/path/to/local.sqlite \
  --workspace WORKSPACE_UUID --actor ADMIN_USER_UUID \
  --source SOURCE_ORGANIZATION_UUID \
  --comment SOURCE_COMMENT_UUID
```

Repeat `--comment UUID` for up to 50 explicitly selected source comments. Review `pairs`, `ambiguous`, `before_count`, `after_count` and `plan_hash`. There is no automatic scan/merge or body-based matching.

Repair invocation is the same command with `--apply-plan EXACT_PREVIEW_HASH`. This is an explicit local write. A stale hash refuses repair. The completed receipt is stored in `linear_imports.result` under the returned `id`; `archived[].legacy.id` resolves historical legacy IDs to the preserved snapshot and canonical ID. Preview after repair reports no further pair; retrying the original apply returns the completed receipt.

## Verification log

All output logs are in this checkout's `evidence/` directory (log files are intentionally gitignored by the repository). Commands used the normal guarded `bun` executable; no guard was disabled. Sandbox permission was used for that wrapper's existing cache writes.

- Dependencies: installed Bun 1.4.2 and executable local Oxlint present; no `bun install` process observed in the available process view. No dependency/lockfile changes.
- Initial focused baseline before generation: 0 pass, 4 file-load failures because ignored `packages/generated/server-markdown.mjs` was absent; wrapper also reported its cache as read-only under the sandbox. This was setup failure, not an application regression. The initial log was replaced by the subsequent baseline run; this report preserves the observed result.
- `TMPDIR=/tmp timeout 120 bun run prepare:generated`: exit 0 (`evidence/prepare.log`); generated tracked files have no diff.
- `timeout 180 bun test tests/unit/linear-import.test.mjs tests/unit/linear-append.test.mjs tests/unit/linear-bind.test.mjs tests/unit/linear-live-lifecycle.test.mjs`: exit 0, **29 pass, 0 fail**, 509 expectations (`baseline-focused.log`).
- First reconciliation test against a read-only empty-report scaffold: exit 1, **5 pass, 1 fail**, 81 expectations (`red-reconciliation.log`). The actual assertion expected the source-linked canonical/legacy pair and received `[]`; this proves the missing behavior rather than an import/reference error. Five existing queue tests are loaded through the shared test helper.
- `timeout 600 bun test tests/unit --exclude '**/linear-comment-reconciliation.test.mjs'`: exit 1, **456 pass, 1 skip, 1 fail**, 5,374 expectations (`baseline-unit.log`). Bun still included the new failure-first test despite the exclusion argument. That expected new test was the only failure; do not describe this command as a green baseline.
- Intermediate focused implementation: 6 pass / 0 fail; adversarial expansion: 13 pass / 0 fail; replay expansion: 14 pass / 0 fail (`green-reconciliation.log`, `focused-adversarial.log`, `focused-replay.log`).
- Intermediate lint failed on unused parameters in the temporary scaffold. Intermediate typecheck caught awaited Bun matcher types and a missing sort comparator. Both were corrected; these were worker-introduced failures, not inherited failures.
- `timeout 120 bun run lint`: exit 0 (`lint.log`), FSD boundaries pass (116 source files).
- `timeout 120 bun run typecheck`: exit 0 after corrections (`typecheck-final.log`).

- `timeout 180 bun test tests/unit/linear-comment-reconciliation.test.mjs tests/unit/linear-comment-reconciliation-cli.test.mjs`: exit **124**, with an empty `focused-final.log`: timed out waiting for the machine-wide test lock before executing tests. A read-only `flock -n /tmp/bun-test.lock true` probe returned 1, confirming lock contention. The guard was left intact.
- `timeout 120 bun run typecheck:tsc`: exit 0 (`tsc.log`).
- `timeout 120 bun run lint`: final source exit 0 (`lint-final.log`).
- `timeout 180 bun run build`: exit 0 (`build.log`), including generation, type checking and Vite build. Build emitted the 500 kB chunk-size advisory and Rolldown plugin-timing advisory; these are recorded, not suppressed. No baseline build was run to attribute those warnings.
- `TEST_DATABASE_URL` is unset, confirming the fixture uses local SQLite.

Complete final results are recorded below; earlier interrupted receipts remain preserved. An empty test logfile means the wrapper is waiting for the shared test lock, not a completed test run.

## Boundaries and unsupported cases

No production data/service/config/credential changes, other-worktree edits, tracker mutations, Telegram, commits, pushes, merges, deploys or migrations. No UI collapse or redesign. No schema change. No change to existing migration notices, label recovery, import/bind/append/replay code, `app.mjs` or `tickets/service.mjs`.

Repair supports only local SQLite; PostgreSQL apply fails explicitly. No production repair command or authenticated HTTP repair endpoint is exposed. Production authorization, operational procedure and validation remain with the coordinator.

Exact content matching deliberately refuses comments edited away from the immutable source snapshot, even if their provenance might otherwise suggest a duplicate. Non-UUID legacy identity schemes, missing author evidence and excessive reference archives require separate operator investigation. Historical activity/outbox/import rows are preserved byte-for-byte, and the receipt preserves the removed row's current historical version; the existing schema has no separate comment-version table. Old IDs are resolvable through the receipt rather than a newly introduced public comment-alias API. Pending/processing native comment jobs block repair; inactive outbox history is archived/preserved, and any later manual retry targeting the removed legacy ID needs operator resolution through that receipt. The repair does not rewrite those jobs. This repair does not invent missing past versions, rewrite queued history or automatically resolve ambiguous rows.

## Source checkpoint

Only five new candidate files are present (`REPORT.md`, the reconciliation module, local operator command, and two test files); tracked baseline source remains unchanged. `git diff --check` passed. Focused Oxfmt check on all four source/test files passed (`evidence/format-check.log`). No active browser suite or dev server was started.

Source SHA-256 at review:

```text
5c51462d30c759bbfe60405a7f477dc3b206e4dafe9a5eb63fec1d8a5ed5eceb  packages/server/modules/linear-import/reconcile-comments.mjs
ba57ae2f70d9bf80858106308862fe0c0119fcda77e2d68db61bcf7075c5e46f  scripts/reconcile-linear-comments.mjs
9c82835c5c19ddf80f01f1b853a253cc8f2bc62eab39aeda97301b85039e8ffd  tests/unit/linear-comment-reconciliation-cli.test.mjs
831da49b736e9ac1d0e8ce779a956b93c05425262e759ba2f5fad17711f3dcc9  tests/unit/linear-comment-reconciliation.test.mjs
```

Final focused acceptance: the corrected source files passed all 18 focused cases, including the 13 new regressions and five existing queue/helper cases. Whole-project acceptance is recorded separately below.

## Final-suite interruption and CLI correction

`timeout 600 bun test tests/unit` (log: `evidence/final-unit.log`) exited **124**. The wrapper eventually acquired its lock near the deadline, so this is **not** an empty/no-execution run: the bounded log contains **347 passing test lines and 1 failing test line**, with no completed suite summary. The failing new on-disk CLI test reported `SQLITE_MISUSE` while trying to open write mode, where it expected stale-plan rejection `PLAN_CHANGED`. This worker-introduced failure was corrected: Bun SQLite requires an explicit `readwrite: true` when opening an existing database with `create: false`; preview still uses explicit `readonly: true`. The installed `bun-types/sqlite.d.ts` documents these flags. This interruption and failure must not be represented as a passing full test run.

The correction is being checked by `timeout 300 bun test tests/unit/linear-comment-reconciliation.test.mjs tests/unit/linear-comment-reconciliation-cli.test.mjs` (`evidence/focused-corrected.log`) through the unchanged guarded wrapper. Its results and the completed whole-project result are recorded below.

The first corrected focused run completed with **17 pass / 1 fail**, 304 expectations, across two files (`focused-corrected.log`). The CLI open/preview/stale-plan/apply/replay/membership case passed. The additional missing-map counterexample failed with `Non-JSON source value`: absent canonical rows were represented as `undefined` in the evidence object, which the canonical JSON hash deliberately rejects. Corrected to explicit `null`. This is a worker-introduced error, not an inherited failure. Follow-up: `timeout 300 bun test tests/unit/linear-comment-reconciliation.test.mjs tests/unit/linear-comment-reconciliation-cli.test.mjs`, output `evidence/focused-verified.log`.

## Final focused verification

`timeout 300 bun test tests/unit/linear-comment-reconciliation.test.mjs tests/unit/linear-comment-reconciliation-cli.test.mjs`: exit **0**, **18 pass / 0 fail**, **308 expectations**, two files, 3.12 seconds of test execution (`evidence/focused-verified.log`). This includes both real red-before/green-after corrections above. Native repeat IDs remain separate; successful pair repair is `[canonical ID, legacy source UUID] → [canonical ID]`, **2 → 1** active comments; signed create/update/remove replay retains the canonical ID and count **1 → 1**. Source removal retains the body and records its proof/time, matching the existing lifecycle contract.

Final `timeout 120 bun run lint` and `timeout 120 bun run typecheck:tsc` both exited 0 (`lint-verified.log`, `tsc-verified.log`). `timeout 900 bun run check` is the completed generation/lint/typecheck/full-unit/build gate (`check-final.log`); its result is recorded below. The earlier interrupted full-unit attempt is not counted as acceptance.

## Completed project gate and handoff

`timeout 900 bun run check`: **exit 0** (`evidence/check-final.log`). This completed generation → Oxlint/FSD lint → Oxc typecheck → **`bun test tests/unit`** → generation/typecheck/Vite production build. The full unit suite completed with **469 pass, 1 skip, 0 fail**, **5,601 expectations**, **470 tests across 91 files**, **47.86 seconds** of test execution. The single existing skip is `PostgreSQL revocation between refresh read and consume cannot resurrect a connection`; it requires PostgreSQL and is not counted as a pass. This worker ran synthetic SQLite tests, not PostgreSQL verification. The build emitted the 500 kB chunk-size advisory. No warnings or failures were disabled or hidden. Independent `tsc --noEmit` also passed on the final source.

The source candidate is ready for coordinator review, with all requested local checks completed. Earlier real failures, their corrections and lock-related interruptions remain in this report and their bounded logs. No inherited test failure is claimed: the only observed behavioral failures were the explicitly new regressions/worker implementation errors described above, and the final full run has zero failures.

Completion self-check: all HYP-1711 source-candidate requirements were addressed: inspected current guards; synthetic provenance-linked fixtures; real failure-first evidence; read-only default; explicit audited local repair; preserved authorship/source binding/version snapshots/history; conservative ambiguity handling; import and signed webhook replay/update/removal behavior; workspace isolation; focused/full/lint/type/build checks; exact local command and production boundary. No production repair or publication was authorized for this worker or performed. Coordinator follow-ups are operational: review the candidate and determine any separately authorized PostgreSQL/production maintenance procedure. Intentional unsupported cases are listed above; they are not silently merged.
