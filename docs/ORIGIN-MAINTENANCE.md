# Canonical origin maintenance

This operator repairs retired Tasks references while preserving task identities, rich content, author attribution and deletion state. It complements the source-aware Linear synchronization writer. Deploy the combined application change before running a production migration; an isolated helper patch is not a running release.

## Runtime and identity prerequisites

Use the existing server-operator PostgreSQL environment on the canonical service. The selected workspace must equal `LINEAR_SYNC_WORKSPACE_ID`; `APP_URL` must be `https://tasks.glide.vc`; the configured provider signing key must be present. The named actor must already be an owner or administrator in that exact workspace. The HTTP endpoint independently requires an admin-scoped credential. These tools never issue a token, create a session or elevate a membership.

During backfill both writers must be paused. Record a fresh external proof that the retired deployment is fenced and the canonical worker is paused: `writerCount=0`, `selectedAuthority=bread`. The domain operation also refuses an enabled canonical Linear module or a claimed Linear job. After verified activation, the operational proof changes to `writerCount=1`, `activeWriter=bread`. Do not represent a selected deployment as an already active writer.

Retain a verified canonical backup, the complete original identity authority, source mappings, full Linear Markdown/native document snapshots and the exact deployed source revision. Bind their checksums into the private request and receipts. Read current provider credentials through their existing configured resolver; never place signing keys or tokens in a request file, command argument or log.

## Native current-text repair

`POST /api/v1/sync/linear/origin-maintenance` and the native CLI use the same admin domain function:

```sh
bun scripts/maintain-linear-origin.mjs \
  --postgres-env DATABASE_URL \
  --workspace WORKSPACE_UUID \
  --actor EXISTING_ADMIN_UUID \
  --input /absolute/private/origin-request.json
```

The default is a read-only preview. After reviewing its concrete before/after fields, repeat the command with `--apply-plan EXACT_PREVIEW_HASH`. The hash binds all selected current rows, versions, business metadata, mappings, original authority and runtime proof. The apply path locks the workspace, checks fresh records and mappings, performs exact before-text/version comparisons, and verifies full row readback. It updates only issue descriptions, comment bodies and external-resource URLs. It preserves issue codes, ownership, original creation metadata, archive/deletion flags and every other business field; normal version and updated timestamp fields advance for each changed versioned record.

The request contains:

- `source_workspace_id`: verified Linear organization UUID.
- `authority_sha256` and `runtime_proof_sha256`: checksums of the retained external proofs.
- `records`: up to 500 distinct `{table,id}` selectors; supported tables are `issues`, `comments` and `external_links`.
- `original_identities`: verified original `{organizationId,sourceId,targetId,code}` tuples. The full original HMAC is still checked against each signed notice.
- `asset_receipts`: optional UUIDs of verified original-file restoration receipts.

Canonical targets come from fresh database source mappings. An old issue UUID or code must match independently verified original native identity authority; it is never guessed from a containing task or a coincidental Linear source UUID. The bare application homepage maps directly to the canonical homepage. Project references require a separate original-project authority plan; this native text operator does not infer project identities. Ambiguous or unresolved URLs refuse the entire selected transaction.

A verified leading managed notice in a native issue is removed with its divider only when its source maps to that exact native container. Nested historical notices remain and are retargeted after their own signature verification. Business bytes remain identical except for explicitly resolved URLs. Existing merge baselines are preserved: compare the normal synchronization Markdown semantics before deciding that serialization differences require any further action.

A non-dispatching `linear/origin-maintenance` state receipt records the exact edits and provenance. Ordinary issue/comment mutation events are not called; no Slack or other notification jobs are enqueued. An identical retry checks actual maintained rows and source mappings against the receipt; it never blindly reapplies an uncertain write.

## Restore missing original private files

Standard uploads intentionally reject deleted task owners. The explicit historical-file operator preserves those owners' deletion state:

```sh
bun scripts/restore-linear-origin-assets.mjs \
  --postgres-env DATABASE_URL \
  --workspace WORKSPACE_UUID \
  --actor EXISTING_ADMIN_UUID \
  --input /absolute/private/asset-request.json
```

The asset request contains `source_workspace_id`, `source_native_workspace_id`, the authority/runtime proof checksums, and at most 20 original files. Each file supplies `id`, `sourceIssueId`, `sourceOwnerId`, `sourceOwnerEmail`, `filename`, `mime`, `bytes`, `sha256` and `createdAt`. A separate `local_files` map associates each original UUID with its absolute recovered file path.

Independently verify the original storage row, uploader identity and source-owner mapping before building this manifest. Uploader resolution uses normalized exact email and an existing workspace membership, never a display-name match. The plan derives the canonical parent from its source mapping and preserves the original attachment UUID and historical creation time. An occupied attachment UUID refuses the entire selected manifest instead of being overwritten.

Preview checks recovered byte count, SHA-256 and MIME without writing. Apply requires the exact preview hash, writes an attachment-specific deterministic private object, verifies its direct byte readback, then rechecks actor membership, parent state and mappings before inserting the attachment and audit receipt. A metadata race or corrupt readback aborts insertion. A safely copied content-addressed object can remain after a failed transaction and is reconciled on a fresh plan; it does not restore the parent or create a visible task.

The operator requires the canonical private Blob adapter and rejects local storage fallback. That adapter returns bytes through the published storage contract. A redirect-only storage adapter fails closed because the operator requires direct readback. A canonical attachment owned by a deleted task remains subject to normal download authorization; this migration does not make it public or resurrect its parent.

## Linear rich-content backfill

The rich helper is a plan/readback tool, not permission to use an undocumented write field:

```sh
bun install --cwd scripts/linear-origin-backfill/ast-tools --frozen-lockfile
bun scripts/linear-origin-backfill/signed-origin-helper/rich-origin.mjs
```

Its stdin JSON carries the current public Markdown, native Yjs state, original authority, fresh canonical mappings and the signing key in memory. It verifies complete signed tuples, retargets them to canonical native UUIDs, and computes the exact expected rich AST. Pin the helper, the strict parser and its full dependency closure from the reviewed deployment. For verification use `action:verify` with the actual native state and expected AST; inspect full semantics and exact image nodes, not just a count.

A primary Linear notice whose exact canonical target is intentionally deleted is removed with its divider instead of being re-signed to a missing task. The distinct `removeLinearPrimary` mode requires the current canonical deletion timestamp, exact containing Linear source UUID, independently verified original tuple, valid HMAC and native AST boundary proof. It removes only the leading plain managed blockquote and horizontal rule; nested notices and every business node remain subject to their own verified transformation. It never restores a deleted task. Ordinary historical references may still identify canonical tombstones; record that disposition rather than claim a live destination.

Use the supported Linear connector's ordinary text patch for banner/link replacements after the corresponding real issue canary succeeds. Preserve fresh updatedAt/body/AST evidence immediately before each write and verify the full native document afterward. Never send the connector's custom `<linear-image>` representation to the public GraphQL Markdown field. Patching an external image source inside that representation can delete the image.

For legacy file nodes, recover and checksum-verify original bytes first. Use supported prepared Linear uploads for valid inline images and verify uploaded byte content. Preserve original non-image files as proper file links. Any image conversion requires an explicit expected-node plan and preservation of all surrounding business content.

Project external links support in-place URL updates. Linear issue attachment/resource URLs are immutable in the public schema: plan an equivalent replacement with allowed metadata, create it once under a deterministic UUID with the public v4 version/variant shape, verify readback, and only then delete the old external link. Do not delete the stored source file, forge the author, or create a comment. The pure `entity-operator.mjs` models these guards and uncertain-response reconciliation, preserves readable grouping and metadata, and requires a fresh destination-resource collection before create. A resource with integration source metadata that cannot be preserved by the public create contract is refused. The API uses URL upsert semantics rather than atomic create-if-absent, so preserve that limitation in the execution receipt and immediately reconcile the returned identity before deleting anything.

The pure entity planner accepts only Linear entities. Native Tasks text updates use the guarded origin-maintenance operation described above, which preserves tombstones and avoids ordinary mutation events.

A transport error or a bare HTTP 429 does not prove a mutation was rejected. Read actual entity state and reconcile against the exact before/intended snapshots. A third state stops the batch; preserve newer content and replan.

## Completion and rollback evidence

Scan all current Linear and canonical Tasks fields, including archived issues, restorable tombstone bodies, comments and external resources. Immutable activity/audit history is retained as history. A final zero claim must name its actual scanned scope and timestamp; per-record reads are not an atomic global snapshot.

Keep private before/after receipts and object checksums. Rollback uses a newly reviewed inverse plan against exact current versions and values; never bulk-write an old database snapshot over newer user changes. Preserve restored original files and the original-to-replacement resource provenance until final readback and synchronization verification are complete.
