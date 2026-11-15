# Account email and self-service password recovery

Scope: implementation and acceptance history from September 2026. The current canonical
origin is **https://tasks.glide.vc**; use [Operations](OPERATIONS.md) and fresh release
receipts for current deployment, schema and mail configuration. The dated observations
below are not current live-mail acceptance claims.

## Backend contract

- GET `/api/auth/options` reports whether account email is configured.
- POST `/api/auth/forgot-password` accepts `{email}` and returns the same 202 response for existing, unknown and throttled addresses. It does not create accounts, change passwords or terminate sessions.
- POST `/api/auth/reset-password` accepts a one-use proof and `{password}` (12–256 characters), atomically changes the password and revokes all sessions/personal API tokens. It never grants a membership or logs the user in automatically.
- POST `/api/v1/invitations` still requires an authenticated administrator. When email is configured, the invitation and its encrypted email job are committed together; `email_queued` does not mean delivered.

Reset proofs contain 256 random bits, are stored only as hashes, expire after 30 minutes, and are bound to the account's password fingerprint. Requests have per-source/per-address limits and a minimum response delay. Completion rechecks validity under the same account lock used by login completion, preventing a previously checked old password from creating a session after reset. All outstanding reset proofs are consumed on completion.

## Delivery and privacy

Resend is called only from the backend at `https://api.resend.com/emails`; redirects are refused and each send has an eight-second deadline. A stable job-specific Idempotency-Key accompanies every retry. Pending message bodies are encrypted with AES-GCM under a key derived from AUTH_SECRET, bound to their job ID. They are scrubbed after acceptance, terminal failure or expiry. Provider error bodies are not logged.

The worker leases a job before network I/O and never holds a transaction across Resend. It retries transient failures at most five times and only within the job expiry. Vercel uses waitUntil for prompt delivery; the existing authenticated `/api/internal/jobs` endpoint and `bun run worker` drain durable retry jobs. On the existing Hobby plan, the deployment config schedules an authenticated GET /api/internal/account-email once daily at 00:00 UTC for housekeeping; it is not a timely retry scheduler for 30-minute reset links. The existing CRON_SECRET must remain configured.

Links put their proof in a URL fragment. The UI reads it only into component memory and removes it from browser history. Passwords and account-link proofs never use the draft journal. Reset emails contain a link, not a password; the confirmation email contains no password. Old query-string invitations remain readable for compatibility.

## Historical deployment prerequisites — September 2026

Apply migration 0004 explicitly before routing traffic to the new build. It adds password_reset_tokens and account_email_jobs without changing an existing account or membership. Readiness uses the new exact schema version.

Backend-only configuration: `RESEND_API_KEY`, `MAIL_FROM`, stable `AUTH_SECRET` (at least 32 characters), and canonical HTTPS `APP_URL`. Do not put these keys in VITE_ variables, source control, public reports or browser storage. A sending-only Resend key scoped to the selected verified domain is sufficient. Disable link/open tracking for account links.

Read-only Resend discovery in this session found only `invntrm.ru` verified, with tracking already disabled. No sender address was selected, no API key was created, and no actual email was sent. A connected Resend account alone is not backend environment configuration.

## Validation boundary

Transport/encryption/queue tests use synthetic messages and injected fetch functions, never real recipients. Browser tests cover the login link, mail-unavailable feedback, missing proof, matching-password requirement and absence of credentials from draft storage. Existing whole-application tests are separate from a successful end-to-end password reset.

Three attempted reset-specific fixture test-file writes were rejected by the tool. Those files were not created and their tests are NOT counted. In particular successful consumption, expiry, concurrent replay and old-session revocation need an executed integration regression before release approval. Do not substitute transport tests or a green old suite for that gate.

## Sources

OWASP Forgot Password guidance: https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html
Resend send API and idempotency: https://resend.com/docs/api-reference/emails/send-email and https://resend.com/docs/dashboard/emails/idempotency-keys . Resend keys deduplicate within 24 hours; each job in this implementation expires within 12 hours (reset jobs within 30 minutes).

Origin used for these September release observations: https://tasks-ultrabricks.vercel.app . Resend sending-only key was created, but the tool denied writing backend environment variables. MAIL_FROM and RESEND_API_KEY are not claimed configured. No real email was sent.

## Follow-up correctness review

Expired pending/sending ciphertext is now removed even when the sender is disabled. Claiming a job rechecks status, payload, expiry and lease; a lost claim does not stop the rest of the bounded batch. Two synthetic regressions cover disabled-sender cleanup and cancellation followed by delivery of the next valid job. Rate-limit counters commit separately from password-reset proof/mail insertion, and the password fingerprint is read again after acquiring the user lock.

Delivery semantics remain explicit: `sent` counts Resend API acceptance, not mailbox delivery. An already in-flight network request cannot be unsent by a concurrent password reset; its proof is invalidated server-side, so a late email cannot reuse that proof. We do not hold a database lock across external delivery. Non-reset jobs expire inside Resend's24-hour idempotency window; failed invitation delivery does not invalidate the administrator's original invitation link.

The reset transaction remains fail-closed if its confirmation cannot be durably queued: no password/session mutation is committed in that case. This deliberate atomic-outbox policy is not a claim that recovery works while mail configuration is missing.

Historical configuration check during the September implementation: RESEND_API_KEY and
MAIL_FROM were absent; the requested ultra@glide.vc account had no membership at that
checkpoint. A forgot-password form does not create an account. No real message was sent.
These observations are not evidence of today's configuration or membership.

At that checkpoint, migration4 had been prepared and verified only on a temporary Neon
branch. It adds two empty tables plus indexes/constraints; production was still version3.
Applying or discarding that prepared migration required confirmation through the migration
tool. The historical context is recorded in account-migration-prepared.json; inspect the
current schema before proposing any migration today.

## Reviewed release evidence — 15 September 2026

Application commit: `1dc8432b8d59f3a04daa4b1e1b0431c0f9e8b9a9`. Normal TASKS-ACCOUNT-ORIGIN review gate passed two completed iterations across security, correctness and performance roles; the final review found no blocking defect. An intermediate OpenCode database-lock failure was not counted as approval. No hook or quota override was used.

Checks recorded on 15 September:165 unit tests and source/type/build checks;92 Chromium/WebKit scenarios;87 isolated PostgreSQL cases, including successful request/mock-delivery/consume/session-revocation/replay/new-password-login and mail-queue cancellation/expiry tests. Secret scan passed. No real emails or production password changes were executed.

Storybook's normal concurrent run had17passed/1failed in the existing capsule-menu Escape interaction; the subsequent explicitly sequential run passed18/18. The untouched test is timing-sensitive under concurrent stories; this is recorded, not described as a fixed application bug or a disabled accessibility rule.

This September receipt established committed/reviewed source, not a completed live
recovery service. At that point production schema was 3, migration4 was prepared on a
temporary Neon branch awaiting confirmation, and production MAIL_FROM and RESEND_API_KEY
were absent. The public `tasks-ultrabricks.vercel.app` domain then served the renamed
main application while those release gates remained open. That address and configuration
describe the historical checkpoint; the current canonical address is `https://tasks.glide.vc`.

## Actual hosting-plan compatibility — 16 September 2026

Vercel rejected the minute cron at deployment because this project uses the Hobby plan. The release now schedules the existing authenticated account-email route once daily at 00:00 UTC. User-triggered account messages continue to dispatch immediately through waitUntil. The daily tick is cleanup/maintenance, not a promise to retry a 30-minute reset link every minute. The explicit worker/API drain remains available; during a provider outage the user may need to request another link once service recovers. No paid-plan upgrade or external scheduler was installed.

For that release, the prepared additive migration had to complete before promotion. Do
not replay the historical migration without checking the current schema. No real reset
request is sent during publication.
