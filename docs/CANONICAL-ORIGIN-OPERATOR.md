# Canonical Linear writer handover

## Scope and release identity

Move Linear synchronization to the existing authoritative Tasks service at
`https://tasks.glide.vc`. Preserve its database, immutable native IDs, permissions,
comments, attachments, independently edited fields and intentional deletions.

This is a single-writer handover. The original writer must be disabled and drained before
any identity-changing notice write or activation of the canonical writer. The two stores
have independent fences; a generation change in one store does not fence the other.
No production database replacement, source-map rewrite by display code, or relaxed
signature validation is part of this procedure.

Record the exact reviewed application commit, parser/generator closure and migration
operator hashes, the infra revision, both workspace identities, source organization,
existing webhook ID, team scope and configuring administrator in the private release
manifest. Receipts contain hashes and identities, never credential values. A source
review or a prepared manifest is not evidence that a live step completed.

## 1. Prepare the canonical service with its worker stopped

Deploy the reviewed application through glide-infra, preserving the current source pin's
authentication changes. Keep `tasks-worker` disabled and select
`TASKS_WORKER_SCOPE=linear`. Confirm the deployed identity and the authenticated source
resolver at `/api/v1/task-references/linear/<organizationId>/<sourceId>`.

The resolver returns the source-mapped `task.id`, current key and title, and a path using
the immutable native UUID. Verify a known case whose original and canonical native IDs
differ. Verify that a wrong organization, missing mapping or inaccessible target does
not resolve by its code.

Capture the canonical issue/comment/attachment counts, complete source mappings and
versions, native-only records, intentional deletions and existing field conflicts before
scheduling synchronization. Use the actual source organization and configured teams.

## 2. Prepare missing source records without replacing native data

Refresh source payloads and the original signed-tuple authority through their normal
authenticated native clients. Join only by source organization and source UUID. Classify
missing mappings, ambiguous mappings, renamed codes and intentionally deleted targets
separately; never resurrect a deleted target to make a link resolve.

For truly missing issues and comments, use the supported
`POST /api/v1/imports/linear/append` preview without `plan_hash`. This endpoint accepts
issues and comments only. Verify that their complete dependency closure is already mapped;
any missing team, status, label or other metadata requires a separately previewed native
import before the append. Inspect each plan and its actual native target identities, then
apply only the unchanged hash-bound plan through a legitimate canonical admin context.
Existing records remain governed by normal conflict handling; do not replay an older full
import over them.

A token with read/write scopes does not acquire admin permission from its user's role.
Resolve missing administrative authorization through normal authentication. Keep provider
and application credential scopes distinct.

## 3. Fence and drain the original writer

Read the original writer's configuration through its own authorized context. Record its
workspace, organization, administrator, exact team IDs, deployment and generation. Use
its native configure operation with the same organization/team scope and `enabled:false`.
Read back the disabled configuration and new generation. The public status response omits
the configuring user ID; verify that authority from the configure result and actual admin
membership, not from a missing status field.

If provider fencing has made the original HTTP service unavailable, use the established
native PostgreSQL operator pattern from `scripts/reconcile-linear-comments.mjs` with the
exact published application revision. Verify the existing administrator membership and
configuration hash, take the normal workspace transaction lock, re-read the configuration
for a compare-and-swap check, then call the unchanged `configureSync` domain operation.
Preserve organization, teams, actor and deployment; disable once and rotate its generation.
Do not mint a session, bypass domain validation or change state/outbox rows. Verify the
result through an independent read-only connection while the provider fence remains held.

Disabling the retired writer does not require deleting historical unresolved receipts.
Check active jobs and connections separately from retained outcome evidence. A disabled
configuration invalidates subsequent job fences, but cannot undo a network request already
sent. Preserve and hash all historical state, including uncertain outcomes; classify those
receipts through read-only source observations before affected identity changes or writer
activation. A fixed delay, stopped scheduler, moved hostname or canonical fence alone is
not proof that the original writer drained.

`NOTICE_WRITE_OUTCOME_UNKNOWN` retains an unresolved durable write intent; an HTTP status
without an explicit provider rejection does not authorize a repeated mutation.
`NOTICE_PENDING_IDENTITY_CHANGED` means the planned origin or immutable tuple changed.
Neither is an ordinary content mismatch. Do not clear either intent to force a retry.
Resolve it through verified source readback under the recorded identity before preparing
a new operation. No active or unaccounted source write may overlap an identity-changing
operation; retained historical evidence is never cleared merely to force that gate.

Keep the original configuration disabled through the rest of the handover. Do not
activate a second writer as a fallback while canonical checks are incomplete.

## 4. Provision the canonical provider configuration

Use the supported Tasks credential initializer documented by glide-infra to supply
`LINEAR_API_TOKEN`, the existing `LINEAR_WEBHOOK_SECRET` and the canonical
`LINEAR_SYNC_WORKSPACE_ID`. Supply values on protected standard input; preserve
initializer ownership, file modes and refusal to overwrite existing keys.

Verify the Linear credential's organization and the existing webhook identity through
normal provider APIs. The webhook signing key must match the key that verifies the
original notices. Do not substitute a new webhook, rotate the key silently, extract a
runtime secret through an unsupported route, or copy application tokens between origins.
The canonical worker remains stopped while the notices are prepared and migrated.

## 5. Migrate signed identities and ordinary links

Run the separately reviewed migration operator in read-only planning mode first. Pin
its complete parser/transform dependency closure and bind the plan to fresh originals,
canonical source mappings, source organization and the actual drained-writer receipt.

For each Linear notice, verify its old HMAC and original tuple, select the exact canonical
native target from the fresh source mapping, and sign the canonical origin/source route
with that target and verified current source code. The signed `code` is the Linear source
identifier; the current native Tasks key may differ. The rich primary-header input must
include `containingLinearIdentifier` from the fresh containing Linear read, equal to the
verified marker's code. This migration refuses a moved or renamed source instead of changing
its signed code. Any supplied canonical-identity `sourceCode` or compatibility `code` must
also match the marker; `nativeCode` is independent. Use the neutral primary label
"Open task in Tasks-app" so a source code is never presented as the native task key.
Record old and new targets as migration provenance. The server's ordinary source-map and
code-equality verification stays strict.

Use Linear's native rich description representation to preserve image nodes, protected
attributes and business content. Re-read the complete body and modification time
immediately before the description-only write. The provider does not offer an atomic
version precondition, so stop on any observed concurrent edit or uncertain outcome.

For a copied native Tasks header, verify its signature and source authority, then remove
only the managed prefix through the separately reviewed origin-maintenance domain operation.
Its hash-bound preview and compare-and-swap apply preserve business content and intentionally
deleted records without ordinary mutation events or historical notification queueing. Verify
the exact remainder, recorded version changes and unchanged metadata. Do not leave a
differently signed header in the native body and manufacture a business-description conflict
during sync.

Before bulk writes, perform one actual verified operation in each affected store and
record fresh independent source-resolver, writer-fence and content readbacks. Bulk must
check the same pinned artifacts and live fence throughout. Reconcile pending operations
read-only before a retry. Preserve a durable receipt for each accepted mutation.

Resolve ordinary task and project URLs through the original native target or code authority,
then join its exact source organization and UUID to the fresh canonical mapping. A UUID in
an original native URL is not automatically a source UUID. Map attachment links through
verified ownership and restored content; retain resource IDs when updating provider link
records. Keep archived/deleted classifications and business wording. Never replace only
the hostname when the target's native UUID changed.

For an intentionally deleted canonical target, remove only its verified primary Linear
managed header and divider using the rich operator's explicit tombstone mode. Require fresh
mapped deletion proof and the exact containing Linear source identity. Preserve all business
content, images and the native deletion; do not re-sign a primary header that would link to
an inaccessible task. Classify historical business references separately.

## 6. Configure the canonical writer with continuous processing stopped

With the original writer still disabled and drained, configure the canonical service
through `POST /api/v1/sync/linear/configure`, using its legitimate admin context, the
verified source organization, exact team IDs and `nativeExportMode: "mapped-only"`.
Read back its canonical workspace, enabled state, generation, deployed identity and
`configuration.nativeExportMode`. Verify the configuring owner from the configure result
and current membership; status deliberately omits that user ID. Keep `tasks-worker` stopped.

The mapped-only policy applies to mutation queueing, daily scans and execution of older
jobs, and prevents automatic source label creation. New authenticated source records can
still import. It does not authorize unrelated edits to already mapped records. Preserve
this mode on every rebind and verify it after pause/resume. Existing deployments retain
an `all` compatibility default; that default is not suitable for this handover.

Before any future continuous activation, produce a read-only first-pass preview using the
actual source payloads, original import baselines and current native fields. With no prior
entity state, those imports are the merge baselines. Classify proposed inbound and outbound
field writes, source imports, conflicts and intentionally deleted mapped records. Updates
use the existing three-way comparison. Unmapped references remain field conflicts while
other independently reconcilable fields continue. Preserve competing values and current
native data. Independently numbered source/native aliases remain excluded by the ordinary
code-equality fence; this migration neither renumbers them nor seeds a reconciliation baseline.
Continuous activation is a separate authorization boundary; the origin migration uses only
the notice-specific operation below.

Native soft deletion is not a source archive/delete field. A mapped tombstone is not
re-created, and native updates refuse it without an explicit restore. An ordinary outbound
field write can precede that refusal, so do not process a tombstone merely to prove it stays
deleted. Managed-notice creation and description-based notice refresh refuse an observed
deleted target. If deletion races an in-flight notice, preserve the unresolved evidence and
reconcile the obsolete header explicitly. Preserve deletion and ownership semantics.

Update the existing Linear webhook URL to
`https://tasks.glide.vc/api/webhooks/linear`, retaining its ID, event scope and signing key.
It may be staged disabled while the receiver is prepared. Enable delivery only after the
reviewed deployed receiver and exact organization/configuration are verified. Record any
resulting queued webhook work separately; its presence does not authorize a generic tick.

## 7. Prove the live future origin with one notice-only operation

Select one current, accessible, nondeleted mapped issue with a plain-text source description
and unambiguous fresh organization, source UUID and native UUID. Observe source and native
codes separately; equality is not required for this notice-only action. Prefer the existing
migration work item when eligible. Require a complete mapping, no image or protected
rich node, and no unresolved canonical notice intent. The source body must have no managed
notice or already have the exact canonical notice. Origin-only rich-body upgrades use the
reviewed rich operator; do not send them through ordinary Markdown reconciliation.
Before creating a new write intent, the notice domain rejects embedded/reference images,
opaque HTML, known file/media URLs and `uploads.linear.app` references with
`NOTICE_RICH_CONTENT_REQUIRES_OPERATOR`. An already-canonical notice can still be verified
without a source write, and a refusal preserves any older uncertain intent. This guard detects
known representations; it does not prove full native AST or attribute preservation. The fresh
plain-body and protected-content inventory remain required operator preconditions.

Capture the full source body and modification time, protected-content inventory, native
business fields, metadata, version, deletion state and mapping. Keep the continuous worker
stopped. Use the actual production environment and published domain functions through the
established native administrator operator pattern. Require `APP_URL=https://tasks.glide.vc`,
the canonical `LINEAR_SYNC_WORKSPACE_ID`, `LINEAR_QUEUE_DRIVER=postgres`, and a deployment
identity matching the configured generation fence. Do not construct an abbreviated environment
that falls back to the retired queue driver, or mint an application session for the operator.

Through `enqueueSyncJob`, enqueue exactly one operation with a stable release/source key and
this payload, substituting independently verified UUIDs:

```js
{
  kind: 'entity',
  collection: 'issues',
  side: 'source',
  action: 'migration-notice',
  noticeMode: 'explicit',
  sourceId: verifiedSourceUuid,
  targetId: verifiedCanonicalNativeUuid,
}
```

Record the returned job UUID and invoke
`reconcileEntityJob(db, actualProductionEnv, job.id, verifiedGeneration)` only for that job.
This explicit mode is available only through the authenticated admin planner or this verified
native administrator operation. Webhook payloads cannot select it. Automatic and untagged legacy
notice jobs require matching fresh source/native codes at execution; unknown modes are rejected.
A refusal preserves any existing uncertain write intent. The planner's `nativeCode` and legacy
`code` preview fields both name the native key, not a verified source signing code.

This action dispatches directly to `applyMigrationNotice`, preserving the normal generation,
lease and durable intent checks. Its private verifier requires the exact organization/source/
native mapping and an unchanged full native fingerprint, including the actual native key,
before writing intent and before completion. The signed code comes from the fresh Linear
identifier; source code/team changes before the write or in its readback stop the operation.
Ordinary field reconciliation retains its separate code-equality fence. This action does not
perform that reconciliation or import a dependency graph. Do not call a generic tick, `startReconciliation`,
`scheduleDailyReconciliation`, or an ordinary entity job. Do not fabricate a daily receipt or
drain neighboring work. If an established wrapper uses `processLinearMessage`, verify that
PostgreSQL dispatch only reports neighboring jobs and does not send them.

Re-read the source, native record, exact mapping, job, notice state and authenticated source
resolver independently. Require the canonical `linear-source-identity-v1` format and verify
the HMAC against the preserved authority, exact organization/source/native UUIDs and current
Linear source code. Require the neutral target label and the receipt's separate `nativeCode`
to match the captured Tasks key. Both notice links must use the canonical source route, with only the record fragment added
to its second link. The authenticated resolver must return the intended native UUID and its
immutable task path; a matching display code is insufficient.

Strip only the verified managed prefix for comparison. Require the source business remainder
and other business fields to match the captured state. Native content, metadata, version and
deletion state must remain unchanged. A notice write may change the source description's
modification time and its own job/lease/state records. Classify unrelated concurrent user
changes explicitly. Inspect other provider queues without deleting or replaying jobs and
confirm that this operation did not enqueue Slack, GitHub, email or native mutation notices.

If the exact canonical header already exists, expect `marked: true`, `canonical: true`,
`written: false` and verified state. Record why a new write was unnecessary. Pair that live
readback with the deployed module hash, actual `APP_URL`, generator behavior and origin and
tombstone regression evidence. Do not remove a correct header, change business data or create
an issue merely to force a write. If a plain-text header is written, require its confirmed
source readback and exact signature/identity. An HTTP response or queued job is insufficient.

A deleted-target, identity, body or ambiguous-write failure stops the operation. Preserve
any intent and reconcile the observed result read-only before retrying. Never clear an
intent to force the acceptance gate. Do not create Linear issues to publish native-only
history or work around a provider quota. A blocked new-source canary is recorded as narrower
live coverage; focused regressions still verify canonical new-source link construction.

## 8. Complete the audit and retire transition settings

Keep the continuous worker stopped. Preserve the separate rich-content canary and its full
protected image/attribute comparisons. Repeat the complete archived-inclusive audit of
Linear descriptions, comments and external link resources, and current Tasks content.
Verify every new managed notice's HMAC, source identity and target. Require zero active
predecessor-origin references, correct project/attachment ownership and no unresolved
migration write outcomes. Retained classified historical outcomes remain preserved.

After the fresh audit, remove the temporary `LINEAR_LEGACY_APP_ORIGIN` setting through normal
deployment and rebind if the runtime identity changes. Repeat the same bounded notice-only
proof and confirm the original writer remains disabled. Retain historical snapshots and
explicit legacy regression fixtures as evidence, separate from current configuration.

## Recovery

If any activation check fails, pause the canonical writer through its native configure
operation and keep both workers fenced while reconciling the recorded outcome. Once
canonical-target notices exist, an unmodified original writer cannot safely consume them.
Rollback must preserve the compatible parser, canonical data and single-writer fence.
Do not re-enable the original writer merely because a prior deployment was healthy.
