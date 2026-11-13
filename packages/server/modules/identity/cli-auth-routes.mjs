// HTTP routes of the CLI browser sign-in (see cli-auth.mjs). They live outside createApp's request
// handler, which already carries every other route, and receive its per-request `run` and
// `credentials`. The handler has applied the Origin allow-list and the CSRF header before these run.
import { assert, requirePermission } from '../../core/errors.mjs';
import { schemas } from '../../../contracts/schemas.mjs';
import * as cliAuth from './cli-auth.mjs';
import { completeCredentialDelivery } from './cli-credential-delivery.mjs';
import * as identity from './service.mjs';

const NO_STORE = { 'cache-control': 'no-store' };

export function cliAuthRoutes({ db, body, json, signingKey, origin }) {
  // Approving a CLI sign-in mints credentials: only a browser session may do it, with its own
  // committed budget per user (checked after authentication so anonymous traffic stores nothing).
  async function approve(run, credentials, fn) {
    const actor = await db.transaction((tx) => identity.authenticate(tx, credentials), {
      readOnly: true,
    });
    requirePermission(actor, 'read');
    assert(actor.auth_type === 'session', 403, 'SESSION_REQUIRED', 'Approve in the browser');
    assert(
      await db.transaction(async (tx) => {
        await tx.lock('auth-rate-limit');
        return identity.rateLimit(tx, 'cli-approve:' + actor.id, 30, 900);
      }),
      429,
      'RATE_LIMITED',
      'Too many attempts. Try again in 15 minutes.',
    );
    return run(false, fn);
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
        const redirect = await approve(run, credentials, (tx, actor) =>
          cliAuth.approveLoopback(tx, actor, input, { origin, signingKey }),
        );
        return json({ redirect }, 200, NO_STORE);
      },
    ],
    [
      'POST /api/auth/cli/device/approve',
      async (request, { run, credentials }) => {
        const input = await body(request, schemas.CliDeviceApprove);
        return json(
          await approve(run, credentials, (tx, actor) =>
            cliAuth.approveDevice(tx, actor, input, { signingKey }),
          ),
        );
      },
    ],
    [
      'POST /api/auth/cli/token',
      async (request) => {
        const input = await body(request, schemas.CliToken);
        return json(
          await db.transaction((tx) => cliAuth.exchange(tx, input, { signingKey, origin })),
        );
      },
    ],
  ]);
}
