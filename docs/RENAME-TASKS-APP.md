# Rename to tasks-app — 15 September 2026

This is the historical repository/project rename record. The current canonical origin is
**https://tasks.glide.vc**; current release ordering is in [Operations](OPERATIONS.md).

Canonical repository: https://git.hyperide.ai/ultrabricks/tasks-app .
Working copy during the rename: `/Users/ultra/xp/tasks-app` (moved with `git worktree move`, not recopied).

The repository was renamed in place using Forgejo's normal repository edit. The remote main SHA is identical before and after. The local origin was updated. All staged and uncommitted work was preserved; the staged tree immediately after the move remained `81f708c8a3e0aa8707fbbc5233388066e72d3a3c`.

The existing Vercel project was renamed to `tasks-app` without creating a second project: ID `prj_BicxQsqDlb394HzvMuXZKB883EdY` is unchanged. No database, user account, environment credential or deployed code was changed by these metadata operations.

Source branding now uses package name `tasks-app`, page title `tasks-app`, login label `TASKS`, API title `tasks-app API`, and health service `tasks-app`. The `tasks-app` executable alias points to the existing CLI implementation; `tickets` remains available. The dev-server detector accepts both old and new service names during the transition.

## Compatibility retained at the September rename

At that checkpoint, the live origin remained https://tickets-ultrabricks.vercel.app . This
records the September state; it is not the current canonical address. Renaming a repository
or a Vercel project does not migrate localStorage, sessionStorage or browser cookies between
origins.

Existing `tickets_session`, `x-tickets-csrf`, draft storage keys, database lock namespaces, module IDs, API resource names, TICKETS_* environment variables and the protected `~/.config/tickets-app` credential directory are retained. These are compatibility identifiers, not missed branding replacements. Historical screenshots/logs still describe the names and code actually captured.

## Origin-change prerequisite

Before changing `APP_URL`, disabling predecessor-origin sign-in or writes, or moving users
to the canonical origin, explicitly recover or export their browser-local drafts from each
affected browser profile/device while that data is still available. Verify the recovered
or exported contents and retain the completion receipt before activation. A text export
does not establish that pending upload bytes were preserved; account for those separately.
Do not claim recovery after browser eviction or device loss without an actual backup.

Passwords, session cookies and authentication proofs are not draft data and must not be
transferred between origins. Users reconnect through the canonical origin's normal
authentication flow. The ordered [canonical handover prerequisites](CANONICAL-ORIGIN-OPERATOR.md#1-prepare-the-canonical-service-with-its-worker-stopped)
also require current access and data-preservation evidence.

## Historical release boundary

The repository/project renames were applied. The rename was isolated into its own reviewed
release; unfinished account-mail and draft work was excluded. At this checkpoint, source
branding was not claimed live until promotion was recorded. A local green build does not
mean the live HTML has been republished. Use the current operations runbook and release
receipt for today's gates and runtime identity.
