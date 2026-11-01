# UB-118 — signed source team moves

Base: `48276f9`. Sole-writer working-tree change; no staging, commits, pushes, tracker/Telegram changes, production calls, credential access, or new reviews. Existing HYP-1711 repair code and migration are untouched.

Root cause: signed-notice normalization required the remote identifier to equal the mapped native key before the engine could run its existing fenced source-team move. A valid source UUID moving teams therefore failed with `SYNC_MIGRATION_NOTICE_INVALID` while the native key still belonged to the previous team.

Changed files:
- `packages/server/modules/linear-live/migration-notice.mjs`: adds an explicit inbound-only move option. Signature/origin/source/organization/target verification and workspace-scoped issue mapping remain mandatory. A differing identifier requires a different destination team mapped in the same workspace/organization, inclusion in configured teams, an integer source number in `(0, 2147483647)`, and the exact canonical team-key/number identifier. The signed code must match the previous native code or authoritative source code. Unrelated mismatches still fail.
- `packages/server/modules/linear-live/engine.mjs`: opts in only for `side === 'source'`; existing native version, job, reference and code-collision fences remain unchanged. Native outbound jobs retain strict equality.
- `packages/server/modules/linear-live/scans.mjs`: applies the same source-only verifier policy. Current sparse scan responses queue the changed identifier; full signed validation occurs when the entity job reads the issue.
- `tests/unit/linear-signed-team-move.test.mjs`: actual signed notices through the real scan, engine, SQLite domain writes and existing notice-refresh job. Verifies UUID/title/body/comment preservation, destination status and canonical key, description-only notice refresh and subsequent convergence. Rejects foreign organization/source/target/workspace, missing workspace mapping, bad signature/header, fractional/zero/overflow numbers, noncanonical identifier, same-team renumbering, unmapped/out-of-scope teams and stale native export with an unexported edit; verifies no issue/source writes on rejection.

Verification (all through normal guarded Bun):
- RED: `bun test tests/unit/linear-signed-team-move.test.mjs` — 15 pass, 1 fail; valid move returned exactly `SYNC_MIGRATION_NOTICE_INVALID`. `/tmp/ub118-red.log`.
- GREEN: `bun test tests/unit/linear-signed-team-move.test.mjs tests/unit/linear-migration-notice.test.mjs tests/unit/linear-notice-backfill.test.mjs tests/unit/linear-runtime-closure.test.mjs` — exit 0, 44 pass, 0 fail, 632 assertions. Includes existing strict mismatched-code and queue-fence regressions. `/tmp/ub118-regression.log`.
- `bun run typecheck` — exit 0 (type-aware Oxlint/type checking with warnings denied). `/tmp/ub118-typecheck.log`.
- Targeted Oxfmt and `git diff --check` — exit 0. Index remains unchanged/empty. No active verification process remains.

Limits: SQLite/local synthetic source only; PostgreSQL counterpart, integration review and release belong to the coordinator. No production SQL/API requests or production acceptance claims. Existing migration-notice module gating is retained: refresh is queued after successful reconciliation when that module is enabled, then performed by its existing fenced worker. Until refresh completes, matching source/native codes with a stale notice remain rejected by ordinary reconciliation; the dedicated refresh job accepts that stale notice. Same-team renumbering and notices stale beyond both the current native and source codes are deliberately not admitted. The first guarded test attempt timed out waiting for the shared lock; a subsequent guarded attempt ran normally, without bypasses.

Requested implementation, failure-first regression, final focused checks and report are complete. Coordinator next: inspect this working-tree diff, run PostgreSQL parity if required, and handle integration/review/release. No fresh review commissioned here.
