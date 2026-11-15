# tasks-app

Modular, keyboard-first issue tracking for a small team. React + Base UI, Bun, Oxc, PostgreSQL, private attachments, a CLI and a schema-checked subset of Linear GraphQL.

**[Open Tasks](https://tasks.glide.vc)** · **[Release verification](docs/RELEASE-2026-09-13.md)** · **[Source: Forgejo](https://git.hyperide.ai/ultrabricks/tasks-app)** · **[Operations](docs/OPERATIONS.md)** · **[Design](DESIGN.md)** · **[GraphQL schema](packages/linear/schema.graphql)**

The current service runs on bread; deployment and synchronization routing are described in [Operations](docs/OPERATIONS.md).

**Historical release status (13 September 2026):** deployed to the existing Vercel project, with production PostgreSQL schema/owner readiness confirmed and anonymous workspace access denied. Local browser and PostgreSQL acceptance pass. Authenticated production browser and live private-Blob acceptance are still explicitly pending; see the [historical release report](docs/RELEASE-2026-09-13.md). Public application access never makes workspace data public.

## Latest review — 13 September 2026

[Current verification and remaining acceptance](docs/RELEASE-2026-09-13.md). The mobile capsule actions, preview/keyboard fixes and responsive title editor were verified in an isolated working copy. No global 90% Linear similarity or newly provisioned production account is claimed.

## The interface

New issues, projects and cycles open directly as document pages. Title, Markdown body and compact properties edit in place. Existing documents save committed edits without a global Save form. New drafts publish only on Create; uncertain creation responses reuse the identical idempotency key and payload.

![Actual issue document](docs/screenshots/release/issue-desktop.png)

<img src="docs/screenshots/release/new-issue-mobile.png" width="393" alt="Page-first issue creation"> <img src="docs/screenshots/release/projects-mobile.png" width="393" alt="Grouped mobile projects and floating navigation">

<details><summary>Lists, board, planning and mobile</summary>

![Issue list](docs/screenshots/parity/issues.png)
![Board](docs/screenshots/parity/board.png)
![New project](docs/screenshots/parity/new-project.png)
![New cycle](docs/screenshots/parity/new-cycle.png)
<img src="docs/screenshots/parity/issue-mobile.png" width="393" alt="Issue document on a narrow mobile viewport">

</details>

These are browser captures of the real React app on synthetic local data. [Current capture settings](docs/screenshots/release/capture.json). [Provenance](docs/screenshots/parity/provenance.json) records viewport, DPR, source revision and hashes.

### Comparison with Linear

The public Linear issue demo is captured at the same 1440×1000 viewport and DPR 1. The audit produces a **50% pixel overlay**, an absolute difference image (4× gain) and DOM measurements, without scaling, warping or shifting screenshots.

![Document-region overlay: Linear and tickets-app](docs/screenshots/parity/document-overlay.png)

[Full overlay](docs/screenshots/parity/issue-detail-overlay.png) · [Difference image](docs/screenshots/parity/document-diff-x4.png)

This is not a claim of 100% parity: font rendering, navigation modules, data, avatars and activity differ. Page-first creation intentionally follows this project's requirement rather than the public demo's modal. The current release implements long press, press–slide–release, peek and mobile navigation, but no screenshot implies complete native-iOS or 50-screen parity.

## Run locally

```sh
git clone https://git.hyperide.ai/ultrabricks/tasks-app.git
cd tasks-app
bun install --frozen-lockfile
bun run setup -- --demo --port 8888
bun run dev
```

Open `http://localhost:5173`. API port **8888** is the single shared default; setup persists explicit overrides in ignored `.env.local`. The launcher and Vite share configuration and fail clearly on collisions or an unavailable backend. Localhost aliases work only in development; production checks exact HTTPS Origin.

Explicit local demo credentials: `demo@example.test` / `local-demo-password`. Repeating setup keeps existing accounts, passwords and data. Do not delete the database to upgrade and never run `--demo` against production. A non-demo owner is initialized explicitly as described in [operations](docs/OPERATIONS.md).

## Modules

| Module                | Implemented behavior                                                                                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity              | Workspaces, teams, owner/admin/member/viewer roles, password sessions, scoped tokens (finite unless explicitly until-revoked), invitations and exact-domain invitation policy.      |
| Tickets               | Identifiers, statuses, labels, assignees, priorities, Markdown, dates, estimates, comments, activity, epics/subissues, blocking/related/duplicate links, archive and soft deletion. |
| Planning              | Projects, leads, health/status, dates, milestones, team cycles and versioned edits. Projects/cycles use shared inline document pages.                                               |
| Views                 | Search, URL filters, list/board modes, ordering, bulk updates and saved views.                                                                                                      |
| Notifications         | Subscriptions and in-app notifications.                                                                                                                                             |
| Attachments           | Authenticated private local, S3/R2 or Vercel Blob storage; size/MIME checks and workspace limits.                                                                                   |
| Provider integrations | Signed GitHub/Slack events, deduplication and durable inbox/outbox. Own provider credentials/installations are required for live delivery.                                          |

Optional modules are gated by the server, not only navigation. This is a modular monolith, not an untrusted plugin runtime. GraphQL and REST share domain services, workspace boundaries, audit history and transactional validation.

In **Settings → Security**, owners/admins can edit `allowed_email_domains`. It is checked both when sending and accepting invites, including older tokens. Domains match exactly, normalize IDNA/case and do not automatically include subdomains. Existing users are not unexpectedly locked out by changing invitation policy.

## Drafts, conflicts and keyboard

Tab-private drafts survive navigation and reload. A delayed save cannot erase newer typing. Remote conflicts retain local text and show explicit server/local choices. Rich Markdown uses Tiptap; unsupported extended constructs remain editable as source rather than being silently dropped. Raw HTML is not executed and external images are not automatically fetched.

Hold the ellipsis affordance or a card’s non-text area to preview it; slide to an action and release to activate. Moving before the hold threshold, canceling a touch pointer, scrolling, hiding the page or Escape cancels appropriately, and only the click that belongs to a hold is consumed. Text retains native selection. The preview is content first (whole description, attachments) with one compact action capsule: Open, Status, Assign, Copy and More; on phones it is a lifted card above the bottom safe area. Desktop also supports ellipsis hover and Space for a quick preview; right-click and Shift+F10 open the same actions as a menu ([task preview](docs/TASK-PREVIEW.md)). Mobile navigation is a safe-area-aware floating dock with a contextual create button.

`J/K` or arrows move through visible issues; Enter opens; `X` selects; `C/V` opens the new issue page; `G` then `I/M/P/C` navigates; `?` opens help. Cmd/Ctrl+K deliberately works inside editors. Ordinary shortcuts do not hijack typing, IME, selection or active popovers. Escape cancels the active edit or returns from issue details.

No full realtime collaboration, offline synchronization or account/password-recovery system is implied.

## API and CLI

`POST /graphql` and `/api/graphql` implement the supported Linear schema subset. The [allowlist](packages/linear/contract.mjs) and pinned upstream schema drive generation; CI checks names, arguments, input/output types and nullability. Unsupported selections fail explicitly. This does not imply every generated query in the full official Linear SDK is supported.

```graphql
query WorkQueue {
  issues(first: 20, filter: { priority: { lte: 2 } }) {
    nodes {
      id
      identifier
      title
      state {
        name
        type
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
```

Use a token issued by this installation, not by Linear. Raw or Bearer authorization is accepted for GraphQL; browser writes additionally require same-origin CSRF protection. Pagination cursors are signed and scoped; depth/complexity limits and parameterized filters protect the service.

The internal REST contract is [docs/openapi.json](docs/openapi.json). It exposes installation-specific features such as modules, conflict versions and workspace policy.

```sh
bun packages/cli/tickets.mjs --help
bun packages/cli/tickets.mjs auth login --url https://your-installation.example
bun packages/cli/tickets.mjs issues list --all --json
bun packages/cli/tickets.mjs issues get TKT-1 --json
bun packages/cli/tickets.mjs issues update TKT-1 --version 1 --priority 2
```

`auth login` signs in through your browser: the CLI listens on `127.0.0.1` (random port), opens `/cli/authorize` with a random `state` and an S256 PKCE challenge, you approve while signed in to the web app, and the CLI exchanges the one-time code for a read/write personal token valid until revoked (never admin; viewers get read only) and stores it in `~/.config/tickets-app/config.json` (mode 0600). Without a usable browser, or with `--device`, it prints a URL and a code that you type on that page on any device instead; that token also remains valid until revoked, while the approval code is single use and expires after at most ten minutes. The device flow is open to social engineering (RFC 8628 section 5.4: anyone can start a code and ask a member to type it), so the page asks you to approve only a sign-in you started yourself. The approval is also bound to the browser session that gave it, so logging out or resetting the password voids it. `--login-timeout SECONDS` bounds the wait (default 300). Piping a token from Settings → API & CLI remains available as `auth login --with-token < token.txt`.

The credential is bound to the origin you typed: the callback issuer and the token response must name exactly that origin, for browser sign-in `--url` must be `https://` (plain `http://` only for localhost) and carry no path (`--with-token` keeps accepting any URL and stores only its origin), and a stored token is refused when `--url` names a different origin. The server side lives in `packages/server/modules/identity/cli-auth.mjs` (routes in `cli-auth-routes.mjs`) and requires schema migration 0010 for explicit nonexpiring tokens and registered pending device requests (one-time approval proofs still share the `mcp_oauth_codes` table under HMAC-keyed row hashes); the server negative cases (expired or replayed code, non-loopback redirect, session-less approval, forged device codes, typos in the code) are in `tests/unit/cli-auth.test.mjs`, and the CLI ones (wrong state, foreign origin or issuer, timeout, hostile requests to the loopback port) in `tests/unit/cli-browser-login.test.mjs`.

A successful exchange is saved atomically before an authenticated completion request makes the credential permanent. Until completion, a device credential expires after 30 days and a loopback credential after 90 days; credentials received by older CLI versions stay finite: their saved configuration has no pending marker, so a newer CLI does not complete them; run `auth login` again to get a credential valid until revoked. The exact exchange response can be recovered for sixty seconds using the same proof and a delivery record encrypted under a key derived from that proof (which the server does not store); the CLI repeats the identical exchange after a network error, a lost response body or a server error (each attempt waits at most 20 seconds so a retry fits in the window), so a lost response does not mint another credential. A failed first save revokes the newly delivered token when the server is reachable, so a credential that was never stored is not made permanent. If completion fails for any reason other than a rejected token, `auth login` and every later command still succeed with a one-line warning; the next CLI command retries it, except after a 403 or 404, which this server will never accept, where the CLI stops retrying and keeps the finite credential. Login, logout and completion change the local file under one lock file (`config.json.lock`), so a completion cannot restore a credential that a concurrent logout removed or a concurrent login replaced. The lock covers only the local write, not the completion request: a command loads the pending credential, asks the server to complete it, and then writes under the lock. If a concurrent logout or replacement login changes the file anywhere between that load and the locked write, the server has already made the token valid until revoked while no local file holds it. Revoke such a token under Settings → API & CLI; logout does not revoke server tokens yet (UB-123). A symlinked `config.json` is written through: the link stays and its target receives the credential, and logout clears the target. A later profile request cannot discard the stored grant. Expired or unregistered device codes are rejected on the approval page. Existing personal tokens keep their original finite expiry. The personal-token API accepts `never_expires: true` instead of `days` when an explicit revocable credential without expiry is wanted; only a browser session or a workspace owner may request it (any other caller gets 403 `NEVER_EXPIRES_FORBIDDEN`). Revocation, password reset, current workspace membership and permission reductions still apply.

Alternatively use `TICKETS_URL` and `TICKETS_TOKEN`. Credentials are not passed in command-line arguments. SDK/CLI writes are not blindly retried.

## Architecture and tokens

FSD layers: `src/app → pages → widgets → features → entities → shared`. TanStack Query owns server state, Zustand owns preferences, and routing/filter state belongs in the URL. Shared document and property primitives serve new and existing objects.

[DESIGN.md](DESIGN.md) provides design context. [DTCG JSON](tokens/tickets.tokens.json) is executable: `bun run tokens:build` generates CSS, TypeScript and reference documentation. Alias/type/cycle checks fail on unsupported values; `tokens:check` detects drift. No font binaries are distributed.

Bun drives scripts/server/tests/CLI; Oxc provides lint/type-aware checks/formatting, with independent `tsc --noEmit` verification.

## Verification

```sh
bun run check
bun run typecheck:tsc
bun run check:secrets
bun run storybook:build
bun run test:ui
bun run test:e2e
bun --bun playwright test --project=webkit
bun run test:visual
```

PostgreSQL acceptance requires an explicit isolated `TEST_DATABASE_URL`; it never falls back to SQLite. Visual baseline generation is an explicit review action, not a passing regression comparison. To audit Linear from an isolated local test server:

```sh
TEST_BASE_URL=http://localhost:5173 bun scripts/reference-audit.mjs
```

The scanner rejects private runtime files even if force-added to Git. Keep `.env*`, credentials, databases, browser sessions and build output out of commits. A secret scan is not a security audit.

## Deployment and remaining acceptance

Deploy the canonical service at `https://tasks.glide.vc` through the reviewed glide-infra source pin on Bread. The [operations runbook](docs/OPERATIONS.md) covers deployment, migrations, owner access, storage and provider installations. A private Blob store needs `STORAGE_DRIVER=blob` and `BLOB_READ_WRITE_TOKEN`; S3/R2 uses its own server-only variables. Defaults are 3 MiB per file and 500 MiB per workspace. No antivirus, full media pipeline or physical-object garbage collector is claimed.

Record fresh authenticated readiness and live acceptance for the actual deployed revision. Provider installation and delivery checks are separate from application health. `bun run worker` processes one integration/account-email batch and accepts only `TASKS_WORKER_SCOPE=all`. The production worker runs continuously and supports `TASKS_WORKER_SCOPE=linear` for Linear scheduling and processing. During the [canonical Linear writer handover](docs/CANONICAL-ORIGIN-OPERATOR.md), keep the production worker disabled until the original writer is fenced, migration is verified and the first reconciliation plan is accepted.

## License

Independent implementation, not a Linear product. Original code is MIT; the pinned upstream schema retains its license under `vendor/linear`. Public reference screenshots are used for comparison, not as application assets. Contributions follow [AGENTS.md](AGENTS.md).
