# Operations

## Current service

Production origin: **https://tasks.glide.vc**.
Source of truth: **https://git.hyperide.ai/ultrabricks/tasks-app**.

The application runs on bread through the NixOS Tasks module in `hyperide/glide-infra`.
That repository declares its source revision, service environment, database and worker.
Use its `specs/tasks.md` and `glide deploy` for deployment. The canonical origin is also
used by current task links, CLI configuration and MCP clients.

The canonical PostgreSQL workspace is authoritative. Its existing issues, comments,
attachments, permissions and source mappings remain in place during a Linear writer
handover. An older deployment is not a replacement database or an authentication fallback.
The [canonical writer handover](CANONICAL-ORIGIN-OPERATOR.md) specifies the ordered
configuration, identity migration and acceptance procedure.

## Application releases

1. Start from the currently pinned application revision. Preserve already released
   authentication, data and routing changes when preparing the next revision.
2. Complete native source review and the established CI gates against the exact commit.
   Heavy suites, coverage, browser suites and adversarial or mutation testing run only
   in established CI or RunPod. A build or an interrupted job is not an acceptance receipt.
3. Change the Tasks source pin through the normal reviewed glide-infra release. Keep the
   worker disabled while a writer handover is being prepared. Deploy with `glide deploy`.
4. Read `/api/health` and `/api/ready` at the canonical origin, verify the deployed source
   identity and generated assets, and perform the authenticated behavior checks for the
   changed feature. Anonymous `/api/v1/me` must remain unauthorized.
5. When Linear is already configured, a new deployment identity requires an authenticated
   configure call with the recorded organization, exact team scope and export policy.
   The stored deployment and generation fence must name the new runtime before previously
   authorized processing resumes. Rebind after a rollback as well. A rebind does not authorize
   a full reconciliation or continuous activation during the canonical-origin handover;
   keep the worker stopped and follow its explicit per-issue acceptance procedure.

Production schema changes use the explicit migration procedure in glide-infra. Requests
and builds never bootstrap, reset or replace the production database. Keep credentials,
private source snapshots and browser state out of the repository and public release logs.

## Linear worker configuration

The native receiver is `https://tasks.glide.vc/api/webhooks/linear`. It verifies the
existing Linear webhook signature and writes to the canonical PostgreSQL inbox.
The PostgreSQL worker consumes the same durable jobs and generation/deployment fences
as the API. No webhook proxy is required after the canonical writer is active.

Configure the existing provider-scoped `LINEAR_API_TOKEN`, `LINEAR_WEBHOOK_SECRET` and
`LINEAR_SYNC_WORKSPACE_ID` through the documented Tasks credential initializer. Keep
application sessions and personal access tokens bound to their own origins. The
webhook secret is also the signing key for existing managed notices; preserve it during
the handover and keep its value out of arguments, logs and receipts.

`TASKS_WORKER_SCOPE` controls which queues the production worker may invoke:

| Value    | Queues                                                                 |
| -------- | ---------------------------------------------------------------------- |
| `all`    | Linear, configured integration delivery and account email; the default |
| `linear` | Linear reconciliation scheduling and job processing only               |

Keep the general worker disabled when deploying the dedicated Slack notification worker.

An unknown value prevents startup before the database is opened. The legacy `bun run worker`
batch processes integrations and account email only; it rejects any scope other than `all`
before opening the database. Use the production worker with `linear` for this handover so
activation does not dispatch existing Slack, GitHub or account email jobs. Other queue
families require their own authorized activation. A first production-worker tick schedules
a full reconciliation when there is no daily receipt; keep it stopped until the first-pass
preview described in the handover runbook is accepted.

The authenticated administrative API provides `/api/v1/sync/linear/configure`,
`/api/v1/sync/linear/status` and `/api/v1/sync/linear/reconcile`. Configure verifies the
source organization and completed import before writing a new generation. Reconcile
queues both source and native scans. Its three-way field comparison preserves independently
changed native fields and records competing edits as conflicts instead of choosing a winner.

Set the persisted configuration field `nativeExportMode` to `mapped-only` for the canonical
handover. Source records can still import, and existing source-mapped records can update in
both directions. New native issues, comments and metadata stay in Tasks; scans and mutation
queueing exclude unmapped native records, and execution also refuses implicit creation from
older jobs. Missing label mappings require explicit reconciliation instead of automatic
source label creation. An unmapped reference becomes a field conflict while independently
reconcilable fields continue; the competing native reference is preserved. A prior uncertain
creation remains blocked with its receipt intact.

The compatibility default is `all`, which permits native exports. An omitted field preserves
an already configured mode across pause, resume and deployment rebinding. Read back
`configuration.nativeExportMode` and require `mapped-only` before starting the canonical
worker. An active writer must be fenced and drained before changing its export policy.

## Stable source links and signed notices

Managed links use `/tasks/source/linear/<organizationId>/<sourceId>`. The authenticated
resolver looks up that exact source identity in the current workspace and returns the
mapped task UUID. It never falls back to a task with a coincidentally matching code.
Missing, ambiguous, inaccessible and intentionally deleted targets remain unavailable.

A notice signature binds origin, source organization, source UUID, native target UUID
and code. An origin replacement alone invalidates it. The migration operator must verify
the old signature and original tuple, prove the canonical target through the exact source
mapping, then create a new canonical signature. The runtime continues to require that
signed target to equal its active mapping.

For copied notices inside native Tasks descriptions, verify the old managed header and
remove only that header, preserving the business remainder. Linear retains the signed
canonical header. This aligns the native text with the source description normalized by
the sync client and avoids creating a conflict solely from changed notice metadata.

Keep `LINEAR_LEGACY_APP_ORIGIN` limited to the explicitly verified predecessor while
old signed inputs remain. Retire it only after a fresh complete audit of Linear and
canonical Tasks descriptions proves no predecessor-origin managed notices remain.
Historical evidence and explicit compatibility fixtures retain their original values.

## Origin-bound access and drafts

Application sessions, API credentials and MCP grants are not transferred between origins.
Clients reconnect normally to `https://tasks.glide.vc/api/mcp`. Before retiring access to
an older browser origin, preserve unsent text and attachment bytes for every affected
profile using [draft recovery](RENAME-TASKS-APP.md#origin-change-prerequisite).

The following records describe the September Vercel deployment. They do not establish
current canonical acceptance; the corresponding current checks require fresh receipts.

## Historical Vercel verification record

Local Chromium/WebKit tests perform real browser sign-in, creation, editing, reload, conflict resolution, and gesture interactions against an isolated synthetic test server. PostgreSQL acceptance uses a separate Neon test endpoint, never the production database. Blob SDK unit tests verify private access, immutable keys, and exact-content retry behavior.

The September 2026 production session checked for application availability, schema/owner readiness, anonymous access denial, and deployment state. **An authenticated production browser round-trip and a live private Blob transfer remain unverified**: automation using the saved owner password was blocked by the tool's safety checks. Do not present `/api/ready` or the isolated tests as proof of those two checks. Existing credentials remain in the operator's protected native configuration; they must not be committed or displayed in evidence.

Before treating the deployment as fully accepted, sign in at the canonical origin, create a clearly marked temporary issue, edit and reload it, upload/download an attachment, check anonymous download denial, and remove only that temporary issue/file.

## Historical Vercel storage and capacity

`STORAGE_DRIVER=blob` uses private Vercel Blob. Local disk is rejected in production. Uploads are capped at 3 MiB, validated against their declared type, reserved before upload, and quota-checked. The API authorizes downloads before storage access; it never exposes public object URLs.

At this bounded file size downloads currently buffer content. Uploads still hold a workspace write transaction while the private storage PUT completes. These are documented throughput limitations, not claims of unlimited upload concurrency. Moving upload I/O outside a transaction requires a durable claim/finalize protocol and should not be done as an untested last-minute refactor.

External Slack/GitHub provider round-trips require separately configured provider credentials. Their mock-transport acceptance tests do not imply a live integration is connected. Forgejo is the code host, not a newly implemented ticket-import provider.

The function deadline is 60 seconds and pool acquisition remains capped at 30 seconds. Reducing acquisition to 10 seconds reproduced a concurrent-create failure over the real Neon connection; the release preserves the working burst behavior while reserving half the function budget for execution.

**Saturation limit:** the 30-second acquisition cap is per transaction, not a route-wide deadline or latency guarantee. Routes such as login use multiple transactions and can still exhaust the 60-second function deadline under sustained pool saturation. The last review identified this as a remaining bounded operational limitation; no route-wide budget propagation is claimed. The final review found no remaining architecture/path/hash inconsistencies or introduced performance regressions.

## Slack notifications installation and recovery

Use `plugins/tasks/slack-app-manifest.json` to create a notifications-only Slack app, or apply its minimal notification capability to the existing Tasks app instead of creating a conflicting app. The public manifest requests only bot `chat:write`: no user, history, DM, or profile-reading scopes. When extending the existing Tasks app, preserve its installed scopes and capabilities, including `users:read` for profile sync; the minimal manifest must not replace them. Absent `_metadata` uses Slack manifest v1. The manifest is an installation recipe, not an installation receipt. See [Slack manifest reference](https://docs.slack.dev/reference/app-manifest/) and [Slack app manifests](https://docs.slack.dev/app-manifests/).

Install with authorized workspace consent and invite the bot into the intended channel. Set `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` and the existing `INTEGRATIONS_WORKSPACE_ID` through the provider dashboard's secret configuration. Never send secret values in chat or export them to env files. Preserve existing profile maps and settings. An administrator explicitly saves Slack settings with `notify:true`; this records a channel activation watermark and generation. Enabling a module alone does not activate notifications. Disabling notifications or the module clears activation; changing the configured channel requires saving the settings again. Historical outbox events are suppressed rather than replayed; disable/re-enable starts a new generation even when timestamps tie. The notifications-only manifest does not provision slash commands or profile sync; those independent capabilities retain their existing configuration.

On Vercel, successful REST, GraphQL and MCP HTTP mutations wake the `tasks-slack-notifications` queue after commit. The Bread runtime uses the dedicated worker to poll the PostgreSQL outbox; `LINEAR_QUEUE_DRIVER=postgres` keeps Slack continuation dispatch in PostgreSQL and does not publish Vercel wakes. `api/slack-consumer.mjs` drains the durable outbox with database leases and per-channel pacing. `/api/internal/slack-notifications` is a CRON_SECRET-protected daily recovery drain; the account-email and Linear schedules remain unchanged. Recovery drains up to 20 notifications with one-second pacing, then publishes a delayed continuation for the next job. Each queue callback delivers the oldest due notification and continues the chain; a notification in retry backoff is skipped, so later due notifications may be posted before it. If continuation publication fails after a successful Slack receipt, callback redelivery republishes the continuation without resending that completed message. Queue publication failure leaves durable jobs recoverable for a later wake or scheduled recovery. The manual jobs endpoint and worker remain available. Preview deployments do not publish. HTTP 429 pauses delivery for the full Retry-After floor, including waits beyond one hour, without consuming attempts. Queue wakeups recheck persisted due times before any provider request. Valid Slack channel/timestamp receipts are stored with jobs; ambiguous transport timeouts remain at-least-once delivery and require reconciliation, not an exactly-once claim.

This implementation does not install an app, configure production secrets, activate an account, apply production migrations, deploy, promote or rebind Linear. Those require the existing authorized operator/account boundary.

The integrations API reports notification `armed` (an explicit activation exists), `ready` (matching workspace/channel, enabled module, notify on, bot credential configured and production environment), and `delivery_verified` (a valid receipt from the current activation and destination). Compatibility `active` requires both readiness and that receipt. None of these proves present account connectivity; a channel setting or manifest alone is not an installed bot or a live-message receipt. Old deployment callbacks and publishers cannot claim or publish a different destination's jobs. Team links use the real `/tasks?team_id=...` filter route; task/comment links use `/tasks/<key>` when the snapshot includes a task code, with `/tasks/<id>` as fallback and no fabricated comment anchors.

Queue wake delivery is deployment-specific; see [Vercel Queues](https://vercel.com/docs/queues). Slack guards use the configured workspace and destination rather than changing the independent Linear writer binding. Existing cron schedules, OAuth permissions and Slack person maps are preserved.

### Linear and Tasks messages come in pairs

Every mirrored Linear change (creation, field update, status change, comment) is announced by Tasks exactly once, in addition to Linear's own bot, so each Linear post has a Tasks twin. The synchronization account is the configuring administrator, so a Linear creation or comment names the Linear author (`source_people`) and other Linear changes are attributed to `Linear`; the actor never appears as the administrator. Only Linear changes dated at or after the activation time are announced, so a backlog drained by a restarted worker stays silent. A Tasks-origin change produces one Tasks message and one outbound Linear change; the echo of that change from Linear merges to nothing, writes no activity and queues no job, so there is no second message and no ping-pong (`tests/unit/linear-slack-pairs.test.mjs`). Pairing needs the PostgreSQL worker (`tasks-worker`) running with `LINEAR_SYNC_WORKSPACE_ID`, `LINEAR_API_TOKEN`, `LINEAR_WEBHOOK_SECRET`, `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID`, `INTEGRATIONS_WORKSPACE_ID` and an activation saved with `notify:true`. Links use `APP_URL`, which must be the canonical origin.

An inactive Linear writer is logged by the worker as one JSON line `{"event":"linear-worker-inactive","reason":"..."}` when the reason changes and at most every ten minutes while it persists. Reasons: `SYNC_NOT_CONFIGURED` (no `LINEAR_SYNC_WORKSPACE_ID` or no saved Linear settings), `SYNC_DISABLED`, `SYNC_DEPLOYMENT_CHANGED` (stored writer id differs from this deployment's `TASKS_DEPLOYMENT_ID`) and `SYNC_ACTOR_REVOKED` (the configuring administrator lost owner/admin).

## GitHub issue notifications for multiple repositories

The incoming GitHub webhook endpoint uses one explicitly configured workspace (`INTEGRATIONS_WORKSPACE_ID`), one signature secret (`GITHUB_WEBHOOK_SECRET`), and an exact repository allowlist. Set `GITHUB_REPOSITORIES` to comma-separated `owner/repo` names; the entries are case-insensitive. If absent, the existing `GITHUB_REPOSITORY` value is the only allowed incoming repository. A blank value counts as absent; a malformed list, or no repository at all, fails closed. Edits of GitHub comments are not announced; only new comments are. `GITHUB_REPOSITORY` remains the single target for explicit outbound issue exports; the incoming list does not broaden export targets.

For Slack delivery without importing source issues into Tasks, set `GITHUB_DELIVERY_MODE=notifications` and run `scripts/slack-worker-production.mjs`. Signed `issues` and `issue_comment` deliveries persist their notification-only kind at intake. Both workers honor that stored kind even if the environment later changes. The dedicated worker consumes only those incoming jobs and the Slack outbox; it leaves ordinary GitHub integration jobs, exports, Linear jobs, and incoming Slack commands for their existing workers. Notification-only jobs do not create Tasks issues, comments, external links, or Linear jobs. No `GITHUB_TOKEN` is needed for this mode. Keep the general worker stopped for this rollout before enabling hooks or arming notifications. There is no historical scan or backfill.

The default `GITHUB_DELIVERY_MODE=integration` preserves the normal import, pairing, and explicit export behavior. Its incoming jobs require the general worker. An unrecognized mode refuses new deliveries with `GITHUB_DELIVERY_MODE_INVALID`; the authenticated integration status reports the effective mode and incoming repository list. Do not enable the general worker solely to deliver Slack notifications.

Notification-only mode announces issue creation, title/description edits, closed/reopened status, and new issue comments. Comment edits and PR comments remain silent. Source event timestamps must be after Slack activation. Identical source deliveries deduplicate while their durable records remain present; distinct issue edits at the same timestamp remain separate. Status transitions use the GitHub delivery GUID, which [stays unchanged on redelivery](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks#use-the-x-github-delivery-header), so closed/reopened/closed events within one timestamp remain separate. Cards retain their GitHub issue/comment URLs. Native Tasks cards use the configured canonical `APP_URL`.

Provision each authorized repository's webhook to `https://tasks.glide.vc/api/webhooks/github`, with HTTPS, the configured HMAC secret, and only `issues` and `issue_comment` events. Keep the exact approved repository/event/origin configuration in the deployment source and verify it idempotently through the provider API. Preserve unrelated hooks and excluded repositories. Use the normal credential provisioner for the secret and the authenticated application API for Slack activation.

Configure the Slack module and verify an actual webhook delivery and Slack bot receipt; configuration or mock tests alone are not live delivery evidence. Coordinate the new hooks with removal of the old issue feed to avoid persistent duplicates. The official GitHub Slack app's comments subscription also covers PR comments, so preserve the required PR-comment route when switching it. Disable workflow subscriptions independently. Keep excluded repository settings unchanged.
