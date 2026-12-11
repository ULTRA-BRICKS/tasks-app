import { json, clientSource, body } from '../http.mjs';
import { requestPasswordReset, resetPassword } from '../modules/identity/password-reset.mjs';
import {
  assertGlideClient,
  logoutGlide,
  loginGlide,
  glideSessionToken,
  matchesGlideLogoutProof,
} from '../modules/identity/glide-session.mjs';
import { emailConfiguration } from '../modules/email/service.mjs';
import { AppError, assert } from '../core/errors.mjs';
import { sha256 } from '../core/crypto.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import * as identity from '../modules/identity/service.mjs';

async function authOptions({ env, glideAuth }) {
  return json({
    passwordReset: !glideAuth && emailConfiguration(env).configured,
    invitations: !glideAuth && emailConfiguration(env).configured,
    sharedSignIn: Boolean(glideAuth),
    ...(glideAuth
      ? {
          sharedReturnUrl: glideAuth.returnUrl,
          recoveryUrl: new URL('/reset_password', glideAuth.returnUrl).href,
        }
      : {}),
    ...(glideAuth?.conlocaUrl ? { conlocaSignInUrl: glideAuth.conlocaUrl } : {}),
  });
}
async function forgotPassword({ request, db, env, dispatchMail, glideAuth }) {
  assert(!glideAuth, 409, 'SHARED_SIGNIN_ENABLED', 'Manage your password through Chat or Conloca.');
  const input = await body(request, schemas.ForgotPassword);
  const response = json(
    await requestPasswordReset(db, env, input, clientSource(request, env)),
    202,
  );
  dispatchMail();
  return response;
}
async function resetPasswordRoute({ request, db, env, production, dispatchMail, glideAuth }) {
  assert(!glideAuth, 409, 'SHARED_SIGNIN_ENABLED', 'Manage your password through Chat or Conloca.');
  const input = await body(request, schemas.ResetPassword);
  const response = json(await resetPassword(db, env, input, clientSource(request, env)), 200, {
    'set-cookie':
      'tickets_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' +
      (production ? '; Secure' : ''),
  });
  dispatchMail();
  return response;
}
async function login({ request, db, env, production, glideAuth, glideFetch }) {
  if (glideAuth) {
    assertGlideClient(request);
    const input = await body(request, schemas.GlideLogin);
    const result = await loginGlide(db, glideAuth, input, glideFetch);
    const response = json({ user: result.user, sharedReturnUrl: glideAuth.returnUrl });
    for (const value of result.cookies) response.headers.append('set-cookie', value);
    response.headers.append(
      'set-cookie',
      'tickets_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
    );
    return response;
  }
  const input = await body(request, schemas.Login);
  const result = await identity.login(db, input, clientSource(request, env));
  return json({ user: result.user }, 200, {
    'set-cookie': `tickets_session=${result.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${production ? '; Secure' : ''}`,
  });
}
async function acceptInvite({ request, db, glideAuth }) {
  assert(
    !glideAuth,
    409,
    'SHARED_SIGNIN_ENABLED',
    'Ask your workspace owner to add your Glide account to Tasks. Local password invitations are not used.',
  );
  const input = await body(request, schemas.AcceptInvite);
  const allowed = await db.transaction(async (tx) => {
    await tx.lock('auth-rate-limit');
    return identity.rateLimit(tx, 'invite:' + sha256(input.token), 10);
  });
  assert(allowed, 429, 'RATE_LIMITED', 'Too many invitation attempts');
  return json(await identity.acceptInvite(db, input), 201);
}
async function logout({ run, production, request, glideAuth, glideFetch, signingKey }) {
  if (glideAuth) {
    const input = await body(request, schemas.GlideLogout, { allowEmpty: true });
    assert(
      !request.headers.has('authorization'),
      401,
      'UNAUTHENTICATED',
      'Use the shared browser session to sign out.',
    );
    try {
      await run(true, () => undefined);
    } catch (error) {
      const expired = error instanceof AppError && error.status === 401;
      const denied =
        error instanceof AppError &&
        error.code === 'GLIDE_NOT_A_MEMBER' &&
        !request.headers.get('x-tickets-actor');
      if (!expired && !denied) throw error;
      if (denied)
        assert(
          matchesGlideLogoutProof(input.logout_proof, glideSessionToken(request), signingKey),
          409,
          'ACCOUNT_CHANGED',
          'Review the current Glide account before signing out.',
        );
    }
    const cookies = await logoutGlide(request, glideAuth, glideFetch);
    const response = json({ ok: true });
    for (const value of cookies) response.headers.append('set-cookie', value);
    return response;
  }
  await run(false, (tx, actor) => tx.exec('DELETE FROM sessions WHERE hash=?', [actor.token_hash]));
  return json({ ok: true }, 200, {
    'set-cookie':
      'tickets_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' +
      (production ? '; Secure' : ''),
  });
}
// The CLI device-login routes are registered by name (`METHOD path`) in cliAuthRoutes().
const cliKey = ({ method, path }) => method + ' ' + path;
const hasCliRoute = (context) => context.cliRoutes.has(cliKey(context));
const cliRoute = ({ request, run, credentials, cliRoutes, ...context }) =>
  cliRoutes.get(cliKey(context))(request, { run, credentials });

export const authRoutes = [
  { method: 'GET', path: '/api/auth/options', handle: authOptions },
  { method: 'POST', path: '/api/auth/forgot-password', handle: forgotPassword },
  { method: 'POST', path: '/api/auth/reset-password', handle: resetPasswordRoute },
  { method: 'POST', path: '/api/auth/login', handle: login },
  { method: 'POST', path: '/api/auth/accept-invite', handle: acceptInvite },
  { method: 'POST', path: '/api/auth/logout', handle: logout },
  { match: hasCliRoute, handle: cliRoute },
];
