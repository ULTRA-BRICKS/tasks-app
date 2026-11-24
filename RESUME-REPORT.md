# HYP-1711 bounded PostgreSQL continuation — incomplete verification

Worktree: `/home/ultra/work/tasks-app-HYP-1711-20261016`.
Base/HEAD: `646f09718cb47b055cc14688e761fe9a957aa236`.
No commits, index updates, pushes, other-worktree edits, tracker/Telegram operations, production access, installs, Docker, migrations or deployments were performed. Existing staged contents remain in the index; continuation edits are unstaged. The coordinator privacy correction remains: foreign IDs and absent IDs take the same workspace-scoped path.

This report supersedes REPORT.md's SQLite-only capability statement, but **does not supersede its completed-test evidence with a new green candidate**. The prior 469 pass / 1 skip and 18 focused pass were for the earlier candidate.

## Source changes

- `scripts/reconcile-linear-comments.mjs`: retains `--sqlite /absolute/path` and exported entrypoint compatibility; adds mutually exclusive `--postgres-env VARIABLE_NAME`. Reads only the explicitly selected variable. Rejects missing/invalid variable names, non-PostgreSQL URLs, duplicate/unknown flags, mixed modes and malformed apply hashes before connecting. No implicit DATABASE_URL fallback. Uses `createDatabase({url, production:true})` from `packages/db/index.mjs`, default `transaction(..., {readOnly:true})`; explicit `--apply-plan HASH` requests a write transaction and sets SERIALIZABLE before membership/evidence reads. Membership comes from SQL; the existing domain admin check remains mandatory. Closes the pool in finally; driver errors are replaced with a fixed message without credentials/query contents. No migration/bootstrap/force/HTTP route.
- `packages/server/modules/linear-import/reconcile-comments.mjs`: removes only the SQLite-only apply rejection. Existing source/author/issue evidence, hash binding, advisory lock, receipt replay, historical snapshots/references and atomic deletion/audit behavior remain.
- `tests/unit/linear-comment-reconciliation-postgres-cli.test.mjs`: eight failure-first operator contract cases, including readOnly selection, explicit serializable apply, argument/environment rejection, membership/admin denial, and driver error redaction/closure. Database doubles test orchestration; they are **not relational PostgreSQL proof**.
- `tests/unit/linear-comment-reconciliation-cli.test.mjs`: splits the long on-disk test into preview/stale-plan byte preservation, apply/receipt replay, and executable/argument/membership cases. One fixture setup, independent database snapshots per test; no timeout increase. The first copyFile implementation produced copied files without the memberships table; omitted WAL pages are the suspected cause. Replaced it with SQLite serialize(), which reads a consistent database snapshot including WAL. That correction and the WAL diagnosis are **not runtime verified**.
- `tests/unit/linear-comment-reconciliation.test.mjs`: exports the existing synthetic duplicate setup for reuse; adds PostgreSQL syntax for its deliberate audit-trigger rollback counterexample. Existing privacy and signed replay assertions remain intact.
- `tests/postgres/comment-reconciliation.test.mjs`: requires explicit TEST_DATABASE_URL, reuses the relational/privacy/rollback/signed-replay suite through the existing per-test schema fixture, asserts dialect=postgres, and exercises the real operator connection against that isolated schema. Asserts actual read-only/repeatable-read preview, unchanged relational snapshots, stale hash rollback, serializable apply, exact archived versions, canonical preservation, unchanged historical mappings/outbox/activity/imports and replay receipt. **Not executed: no authorized synthetic PostgreSQL URL was provided.** Test-only fixture schema initialization is separate from the operator, which never initializes a schema.

## Operator procedure

The operator must provide the connection URL securely in an explicitly named environment variable. Do not put credentials in command arguments, paste them into reports, or enable shell tracing.

```sh
bun scripts/reconcile-linear-comments.mjs \
  --postgres-env REPAIR_DATABASE_URL \
  --workspace WORKSPACE_UUID --actor ADMIN_USER_UUID \
  --source SOURCE_ORGANIZATION_UUID --comment SOURCE_COMMENT_UUID
```

Default preview is read-only. Review pairs, ambiguity reasons, counts and plan_hash. Apply with the identical arguments plus `--apply-plan EXACT_PREVIEW_HASH`. On stale evidence or a serialization failure, preview again; there is no automatic retry. If a connection fails after a possible commit, the outcome may be uncertain: retrying the original hash resolves through the completed receipt if it committed. No force option exists. The command checks database membership but assumes the operator is authorized to use the supplied database connection and actor identity; it does not authenticate a user password.

SQLite invocation remains the REPORT.md command with `--sqlite /absolute/path/to/existing.sqlite` instead of `--postgres-env`. SQLite preview opens readonly; apply opens readwrite/create:false and BEGIN IMMEDIATE. PostgreSQL preview uses the shared repeatable-read/read-only transaction API; apply uses its transaction API and workspace advisory lock, with SERIALIZABLE isolation. Concurrent serialization failures are deliberately surfaced safely rather than retried against changed evidence.

## Source-supported cause and replay limits

`packages/imports/linear-projection.mjs:37–43,234–245` derives comment primary keys from workspace, organization, collection and source UUID. `linear-import/service.mjs:190–207` compares existing source-map identities/hashes; `append.mjs:172–189,356–357` skips mapped comments. A raw source-UUID row without a source map therefore does not become the canonical imported row and is not retrospectively reconciled by those guards. It can coexist with the derived-ID row. This is the precise identity mismatch the synthetic regression represents; equal text is not enough to establish it.

Read-only `git show 5c50e66:packages/imports/linear-projection.mjs` confirms the initial verified-import implementation already used targetId. Available repository history does **not** establish which historical operation inserted the raw UUID rows in production, or who performed it. No causal blame or production ingestion history is inferred.

The current focused run passed the real SQLite import/append and signed create/update/remove replay case: after repair the canonical ID remains and active count stays one; source removal retains content under the established lifecycle contract. This is evidence for those tested paths on SQLite, not a claim of real PostgreSQL replay acceptance. The new PostgreSQL entry point reuses those exact assertions once an authorized synthetic service is available.

## Commands and observed results

All test commands used `/home/ultra/.local/bin/bun`, the existing guarded wrapper, sequentially. No lock/env bypass was used. Logs are in `resume-evidence/`.

| Command | Exit/result | Evidence |
|---|---|---|
| `timeout 300 bun test tests/unit/linear-comment-reconciliation-postgres-cli.test.mjs` (red) | 1; 1 pass, 7 fail, 3 expectations; rejects unsupported --postgres-env | red-postgres-cli.log |
| Same command after implementation | 0; 8 pass, 0 fail, 17 expectations | green-postgres-cli.log |
| `timeout 300 bun test tests/unit/linear-comment-reconciliation.test.mjs tests/unit/linear-comment-reconciliation-cli.test.mjs tests/unit/linear-comment-reconciliation-postgres-cli.test.mjs` | 1; 25 pass, 3 fail, 305 expectations; split fixture copies lacked memberships table | focused.log |
| `timeout 120 bun run lint` (final) | 0; Oxlint/FSD pass, 116 source files | lint-final.log |
| `timeout 120 bun run typecheck:tsc` (final) | 0 | tsc-final.log |
| `timeout 60 bun x --no-install oxfmt --check` followed by the six source/test paths listed above | 0 | format-check.log |
| `git diff --check` | 0 | command result; no whitespace errors |

The test logs also contain `mktemp: Read-only file system` for `/home/ultra/.cache/bun-test-tmp/run.*`. The wrapper continued and ran tests, but failed its required temporary-directory setup. This was discovered while investigating the focused failures. The current permissions grant writes only to this worktree and /tmp, not that cache. No subsequent runtime test was attempted, and no workaround or permission escalation was used. Even the eight passing contract cases are bounded behavioral evidence, not clean final acceptance.

No final full-suite/build result is claimed. No PostgreSQL connection was attempted. `TEST_DATABASE_URL` was checked only for presence and was unset. A read-only review-agent launch also failed with a thread-store error before any agent work; there is no independent review verdict.

## Exact remaining gates / access boundaries

1. Coordinator must resolve the guarded runner's required cache access through the normal permission mechanism. Do not set BUN_TEST_LOCK_HELD, replace the wrapper, redirect its cache, or run the real binary directly.
2. Run the three-file focused command above on the exact final source, particularly the serialize-based fixture correction. Preserve the 5s test timeout and assertions.
3. With a coordinator-provided synthetic local PostgreSQL URL explicitly installed as TEST_DATABASE_URL, run `timeout 300 bun test tests/postgres/comment-reconciliation.test.mjs` through the same guard. It creates/drops only its own fixture schemas via the existing helper. Never select production credentials/services for this test. Do not count absent service or skips as relational proof.
4. Then run the full guarded unit/check gate, one suite at a time, and independent review. Prior full results are not evidence for these unstaged edits.

No active test/check process remains. The source continuation is **blocked at verification**, not ready for merge/deploy. Source hashes and preserved staged-blob IDs are in `resume-evidence/source-state.json`.

Completion self-check: the source changes and static checks are present, but exact final focused/full tests and real PostgreSQL acceptance remain incomplete. Concrete next actions are the four verification gates above; no unrelated follow-up or publication was attempted.
