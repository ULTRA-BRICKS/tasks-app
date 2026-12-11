# Shared Glide sign-in

Tasks can use the current Chat session as its browser identity. Both password sign-in
and the optional Conloca OAuth entry lead to the same native Chat session. Slack sign-in
routes and controls are retired. Other Slack integrations are independent of authentication.

## Configuration

The glide-infra release configures these values on the Tasks service:

| Variable                   | Meaning                                                                      |
| -------------------------- | ---------------------------------------------------------------------------- |
| `GLIDE_AUTH_URL`           | Native Chat API origin, normally `http://127.0.0.1:8065` on bread.           |
| `GLIDE_AUTH_PUBLIC_URL`    | Public Chat origin, `https://chat.glide.vc`.                                 |
| `GLIDE_AUTH_COOKIE_DOMAIN` | Shared browser cookie domain, `glide.vc`.                                    |
| `GLIDE_AUTH_USER_MAP`      | JSON object mapping immutable Chat user IDs to existing Tasks user IDs.      |
| `GLIDE_AUTH_WORKSPACE_ID`  | Required existing Tasks workspace for the configured members.                |
| `GLIDE_AUTH_CONLOCA_URL`   | Optional configured OAuth entry, `https://chat.glide.vc/glide/auth/conloca`. |

Keep the shared settings absent when using standalone Tasks. An incomplete configuration
fails at startup. The public application and Chat origins must use HTTPS in the configured
domain. An internal HTTP authority must be loopback. Configure the Conloca entry only once
its provider and callback are active; an absent value hides the button.

The mapping is explicit and uses stable IDs. Matching an email address, a display name, or
an imported profile never grants access. Existing Tasks membership and role are checked on
every authenticated request. Provisioning a new team member requires the normal account
and membership process plus an explicit identity binding. Local password invitation creation and acceptance are disabled, with a specific administration message. This flow does not create users,
change roles, or initialize a production database.

## Session behavior

Shared mode accepts the native `MMAUTHTOKEN` browser cookie and validates it against
Chat's current `/api/v4/users/me` endpoint. It ignores the old `tickets_session` cookie.
Remote validation happens before opening the Tasks database transaction. Invalid, revoked,
inactive, or unmapped sessions do not fall back to another authentication method. An
unavailable authority produces a recoverable service error without granting cached access.

Tasks password sign-in delegates to the native login endpoint, including the native MFA
challenge. It returns only `MMAUTHTOKEN`, `MMUSERID`, and `MMCSRF` cookies, preserving native
expiry and adding the shared domain. The authentication cookie is Secure and HttpOnly.
The response body and navigation URLs never contain a session token. Normal native rate
limits and account checks remain in force.

A successful password sign-in also sets a short-lived HttpOnly `GLIDE_AUTH_HANDOFF`
cookie containing the session digest. The Chat continuation validates that binding and
the native session before it clears any legacy Chat cookie. Successful gateway cleanup sets the parent-domain, HttpOnly `GLIDE_AUTH_READY` session cookie to the validated token digest. It never expires this cookie in a logout response. A delayed ready marker for an earlier token can require another safe continuation; it cannot invalidate a newer session.

`GET /api/v1/me` checks readiness after validating the native session and Tasks membership. A missing or different ready digest returns 409 `GLIDE_HANDOFF_REQUIRED`, `error.details.continuation_url`, and a fresh 60-second handoff cookie instead of publishing the actor. This resumes sign-in if the original login response body was interrupted or the page reloaded. The client follows that fixed continuation with its intended relative path.

Shared browser `/api/v1/me` and password login require `X-Tickets-Client: glide-browser-v1`. An older installed shell gets 426 `CLIENT_UPDATE_REQUIRED` before login issues cookies. The existing service-worker notice offers **Reload to update**; closing all Tasks tabs and reopening is the fallback. This compatibility revision is not an authentication credential. Independent bearer clients are unaffected. CI installs the previous real built worker, verifies refusal before cookie issuance, and uses the real update control to load the new built client.

The password request owns its pending form fields and blocks current-user publication until its response supplies the continuation destination. This includes a focus request whose cookie headers arrive before the login response body.

After password sign-in, the browser visits the Chat continuation endpoint to expire legacy
host-scoped Chat cookies, then returns to the original Tasks path. Conloca OAuth uses the
same continuation after its authorization-code callback. The continuation accepts a fixed
application key and a validated relative path, never an arbitrary return origin.

Signing out revokes the exact native session, clears local Tasks state and returns to sign-in. It does not expire parent-domain cookies in a delayed response: that could erase a newer session established in Chat while revocation was in flight. The retained revoked cookie cannot authenticate; the next native login replaces it. The handoff proof expires after 60 seconds. A failed revoke is visibly retryable and does not claim success. This affects the current browser session, not other devices or already issued CLI credentials.

Access-denied recovery names the native Glide account and requires a separate review action when that account changes. It receives an opaque, five-minute logout proof bound to the exact native session. The logout endpoint verifies that proof before revoking a denied account, so stale recovery controls cannot revoke a newly selected account. Browser logout rejects API bearer credentials.

Returning to a Tasks tab revalidates identity. The document retains its original actor even across an unauthenticated or access-denied response. An account or workspace change freezes JavaScript API calls and mutations in the old document, discards late responses, and reloads the document before accepting the new actor. Deferred old mutations and CLI approvals cannot inherit the new actor. Existing drafts remain keyed to their user and workspace. A temporary authority outage keeps the authenticated component tree and unsent input mounted behind an inert recovery view; protected JavaScript requests stay blocked until the same actor is revalidated. A native modal recovery dialog also makes portaled controls inactive and owns keyboard focus; workspace shortcuts are suspended. Comment drafts use the existing user/workspace/task-scoped persistence and retain their exact-copy acknowledgement when submitted. Cancelling a before-unload handoff or account reload leaves a visible continuation/reload action instead of an indefinite pending state. A failed identity response body is treated as an outage; intentional request cancellation remains an abort. Ordinary attachment resource GETs remain live-authorized and workspace-scoped by the server; browser image/download requests do not carry the JavaScript actor header and are outside the document request freeze.
Shared browser mutations bind `X-Tickets-Actor` to that visible user and workspace, so an old
tab cannot accidentally save as the account selected in another application.

REST, GraphQL, CLI browser approvals, and MCP consent use the same browser identity rules.
Standalone and shared GraphQL retain raw Linear-style API key compatibility as well as Bearer credentials. Bearer API credentials retain their existing origin, scope, expiry, and revocation behavior;
they never fall back to browser cookies. Cross-origin mutation checks remain exact. Adding
another Glide application requires its own compatible authorization integration in addition
to the domain cookie.

## CLI grant boundary

CLI approval validates the current native browser session and immutable Tasks membership. The existing one-time loopback grant (five minutes) or device approval window (at most ten minutes) stores an AES-256-GCM ciphertext of the native token, never plaintext. A purpose-separated HMAC key derives from the existing secret `AUTH_SECRET`, with a fresh random 96-bit nonce for each proof. Authenticated additional data binds the ciphertext to the exact grant hash, approved Tasks user, workspace and native-session hash. The ciphertext is not a CLI credential and never appears in responses or logs.

Exchange proves PKCE or the signed device code before opening the proof, then revalidates the native session outside a database transaction. The consuming transaction first recovers an already-minted exact-proof delivery under its existing lock, even if a concurrent retry prepared its approval before mint and native validation later fails. Native validation is required for new minting. Expired device codes skip native approval preparation but can recover an existing delivery. The signed device deadline is also the persisted approval deadline. The consuming transaction checks the exact session hash and immutable actor, current membership and scopes, expiry and one-time grant consumption. CLI credentials never receive admin scope and still require the existing durable-delivery acknowledgement. Revocation between approval and exchange refuses minting. Shared mode refuses pre-cutover local-session approvals, and standalone mode refuses shared approvals after rollback. If device approval commits after a poll prepared its proof, that poll stays pending and the next poll validates the committed proof. An already-issued credential retains its existing short delivery-recovery window even after the device-code deadline; this replay does not mint another credential. Existing grant sweeps remove expired ciphertext; consumed approvals are deleted immediately. `AUTH_SECRET` rotation makes outstanding proofs fail closed, requiring a fresh login; ordinary process restart uses the same secret and retains the short approval lifetime.

The Glide deployment must disable native Mattermost personal access tokens and its OAuth service-provider mode, and exclude bot accounts. Conloca is an incoming OAuth client sign-in that issues a normal native browser session. Enabling additional native token authorities requires revisiting this browser-session contract.

## Verification

The focused unit tests exercise live-session validation, native MFA, immutable membership
mapping, scoped API tokens, revocation, authority outages, and account-transition races.
The native source CI runs the browser layout and interaction fixtures at phone and desktop
sizes and retains their screenshots with source provenance. Its baseline job runs the same
visual fixture against the exact previously deployed application revision.

Synthetic browser fixtures establish the interface states. Production acceptance additionally
requires a real sign-in in each entry point, cross-application navigation, logout, and native
source identity checks. A configured URL or a green synthetic test alone is not OAuth or
production acceptance.

## Adding a Glide member

Use this explicit operator path for a requested new teammate. Do not turn shared mode off, reuse Slack synchronization, infer identity from matching email, or hand out a random local password.

1. Verify the person's immutable native Chat user ID through the normal Chat administrator tools. Separately verify their existing Tasks user ID, or choose a new Tasks UUID for a genuinely new user. Review the intended workspace, role and existing `GLIDE_AUTH_USER_MAP`; an existing Tasks user must keep their explicit ID. Native Chat account creation remains an administrator operation.
2. From the authorized Bread root operator session, run the packaged database-only procedure in dry-run mode. It uses the existing `tasks` Unix peer identity and does not need the secrets file:

   ```sh
   runuser -u tasks -- env DATABASE_URL='postgresql:///tasks?host=/run/postgresql' \
     /run/current-system/sw/bin/tasks-glide-member \
     --workspace-id WORKSPACE_ID --tasks-user-id TASKS_USER_ID \
     --chat-user-id NATIVE_CHAT_USER_ID --role member \
     --email PERSON_EMAIL --name PERSON_NAME
   ```

   For an existing Tasks ID, email/name are optional and are never changed. The report states `existing`, `add-membership` or `create-member` and proposes an immutable map entry. It performs no writes by default. Email collision with another ID is refused; it never links that ID automatically. Existing memberships and roles remain unchanged.

3. After reviewing the exact IDs and dry-run result for the authorized teammate, repeat the same command with `--apply`. A new user receives an undisclosed random password hash solely to satisfy the existing database schema; no usable local onboarding credential is issued. Shared mode still accepts only native Glide sessions.
4. Add the reported `proposedBinding` to the existing declarative identity map in glide-infra, preserving every existing binding. Use the normal reviewed PR, CI and deployment procedure. A database row alone does not grant shared sign-in. Verify the person's current `/me` identity and workspace through their normal login after deployment.

The source entry point is `bun scripts/glide-member.mjs --help`; the native package supplies `tasks-glide-member`. There is no public provisioning HTTP endpoint. This release does not execute the procedure for any production account.

### Recovery after an interrupted browser action

After password acceptance, Tasks keeps an explicit **Finish shared Glide sign-in** action until the browser completes the Chat continuation. A retry reads the current native session again and obtains a fresh handoff; it does not submit the password again. Sign-in capabilities are independent of the account epoch, and a failed background capability refresh preserves the entered credentials and MFA code while submission is paused.

A confirmed logout immediately deactivates the current document actor and removes private queries, including when a before-unload warning cancels navigation. The browser cookie is still governed by native revocation, so a delayed logout response cannot erase a later session. Reload or an explicit sign-in begins a new account check.

Comment submissions use the persisted exact draft revision as their idempotency key. If a response is lost, retrying that same revision after reload retrieves its original committed result. Editing produces a new revision. A comment with no working browser-storage copy retains a document-level before-unload warning even if authentication removes the editor; signed-out pages never display its text.

The Slack member importer can still map and synchronize existing members in shared mode, but it refuses to create new password-only accounts. Use the explicit Glide membership procedure above for new access.

### Recovering a tab whose draft storage failed

When an unsaved task or comment exists only in the current document, Tasks keeps that tab open after confirmed sign-out. The signed-out view contains no draft text. Choose **Sign in in another tab**, complete the normal shared sign-in there, and choose **Check this tab’s session** in the original tab. Only the original immutable user/workspace identity can reopen its draft. A different account leaves writes blocked and asks for the original account; it never adopts the old draft.

The Slack member importer now defaults to mapping existing members even when invoked from a DB-only environment with no shared-auth settings. New Glide memberships use the explicit account-ID procedure above. Standalone installations must deliberately pass `--standalone-accounts` to create local password accounts; that flag is rejected when shared Glide sign-in is configured.
