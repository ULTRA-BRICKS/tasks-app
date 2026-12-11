// HTTP routes of the CLI browser sign-in (see cli-auth.mjs). They live outside createApp's request
// handler, which already carries every other route, and receive its per-request `run` and
// `credentials`. The handler has applied the Origin allow-list and the CSRF header before these run.
import { assert, requirePermission } from '../../core/errors.mjs';
import { schemas } from '../../../contracts/schemas.mjs';
import * as cliAuth from './cli-auth.mjs';
import { completeCredentialDelivery } from './cli-credential-delivery.mjs';
import * as identity from './service.mjs';
import { validateGlideApproval, assertBrowserActor } from './glide-session.mjs';

const NO_STORE = { 'cache-control': 'no-store' };

export function cliAuthRoutes({ db, body, json, signingKey, origin, glideAuth, glideFetch }) {
  // Approving a CLI sign-in mints credentials: only a browser session may do it, with its own
  // committed budget per user (checked after authentication so anonymous traffic stores nothing).
  async function approve(request, run, credentials, fn) {
    const resolved = await credentials();
    const actor = await db.transaction((tx) => identity.authenticate(tx, resolved), {
      readOnly: true,
    });
    requirePermission(actor, 'read');
    assert(actor.auth_type === 'session', 403, 'SESSION_REQUIRED', 'Approve in the browser');
    if (glideAuth) assertBrowserActor(request, actor, { required: true });
    assert(
      await db.transaction(async (tx) => {
        await tx.lock('auth-rate-limit');
        return identity.rateLimit(tx, 'cli-approve:' + actor.id, 30, 900);
      }),
      429,
      'RATE_LIMITED',
      'Too many attempts. Try again in 15 minutes.',
    );
    const nativeSessionToken = resolved.glideSession?.nativeToken;
    return run(false, (tx, current) => fn(tx, current, nativeSessionToken));
  }
  return new Map([
    [
      'POST /api/auth/cli/complete',
      async (request, { run }) => {
        const input = await body(request, schemas.CliComplete);
        return json(
          await run(false, (tx, actor) => completeCredentialDelivery(tx, actor, input)),
          200,
          NO_STORE,
        );
      },
    ],
    [
      'POST /api/auth/cli/device',
      async (request) => {
        const input = await body(request, schemas.CliDeviceStart, { allowEmpty: true });
        return json(
          await db.transaction((tx) =>
            cliAuth.startDeviceRequest(tx, { signingKey, origin, ...input }),
          ),
          200,
          NO_STORE,
        );
      },
    ],
    [
      'POST /api/auth/cli/authorize',
      async (request, { run, credentials }) => {
        const input = await body(request, schemas.CliAuthorize);
        const redirect = await approve(request, run, credentials, (tx, actor, nativeSessionToken) =>
          cliAuth.approveLoopback(tx, actor, input, { origin, signingKey, nativeSessionToken }),
        );
        return json({ redirect }, 200, NO_STORE);
      },
    ],
    [
      'POST /api/auth/cli/device/approve',
      async (request, { run, credentials }) => {
        const input = await body(request, schemas.CliDeviceApprove);
        return json(
          await approve(request, run, credentials, (tx, actor, nativeSessionToken) =>
            cliAuth.approveDevice(tx, actor, input, { signingKey, nativeSessionToken }),
          ),
        );
      },
    ],
    [
      'POST /api/auth/cli/token',
      async (request) => {
        const input = await body(request, schemas.CliToken);
        let sharedSession, validationError;
        try {
          const proof = glideAuth
            ? await db.transaction(
                (tx) => cliAuth.pendingGlideApproval(tx, input, { signingKey }),
                {
                  readOnly: true,
                },
              )
            : undefined;
          sharedSession = proof
            ? await validateGlideApproval(proof, glideAuth, signingKey, glideFetch)
            : undefined;
        } catch (error) {
          // A concurrent successful exchange may already have saved the exact-proof delivery.
          // Recheck it under its existing lock before denying a new mint; no native I/O in the tx.
          validationError = error;
        }
        return json(
          await db.transaction((tx) =>
            cliAuth.exchange(tx, input, {
              signingKey,
              origin,
              sharedSession,
              validationError,
              sharedMode: Boolean(glideAuth),
            }),
          ),
        );
      },
    ],
  ]);
}
