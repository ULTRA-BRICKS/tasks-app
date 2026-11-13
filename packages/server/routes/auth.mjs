import { json, redirect, cookie, clientSource, body } from '../http.mjs';
import { requestPasswordReset, resetPassword } from '../modules/identity/password-reset.mjs';
import {
  STATE_COOKIE,
  completeSlackSignin,
  slackSigninConfigured,
  startSlackSignin,
} from '../modules/identity/slack-signin.mjs';
import { emailConfiguration } from '../modules/email/service.mjs';
import { AppError, assert } from '../core/errors.mjs';
import { sha256 } from '../core/crypto.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import * as identity from '../modules/identity/service.mjs';

async function authOptions({ env }) {
  return json({
    passwordReset: emailConfiguration(env).configured,
    slackSignIn: slackSigninConfigured(env),
  });
}
async function slackSignInStart({ env, production, signingKey, origin }) {
  // No limiter: starting writes nothing and a limiter bucket would be a lock-out lever.
  const started = startSlackSignin({ env, origin, signingKey });
  return redirect(started.location, {
    'set-cookie': `${STATE_COOKIE}=${started.cookieValue}; HttpOnly; SameSite=Lax; Path=/api/auth/slack; Max-Age=600${production ? '; Secure' : ''}`,
  });
}
async function slackSignInCallback({
  request,
  url,
  db,
  env,
  logger,
  production,
  signingKey,
  origin,
  slackFetch,
}) {
  const clearState = `${STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/auth/slack; Max-Age=0${production ? '; Secure' : ''}`;
  try {
    const session = await completeSlackSignin({
      db,
      env,
      origin,
      signingKey,
      query: url.searchParams,
      cookieValue: cookie(request, STATE_COOKIE),
      fetcher: slackFetch,
    });
    return redirect(origin + '/', {
      'set-cookie': [
        `tickets_session=${session.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${production ? '; Secure' : ''}`,
        clearState,
      ],
    });
  } catch (error) {
    // A browser navigation must always land back in the app, never on a JSON error page.
    if (!(error instanceof AppError)) logger.error?.({ code: error.code ?? 'SLACK_SIGNIN_FAILED' });
    const code = error instanceof AppError ? error.code.toLowerCase() : 'failed';
    return redirect(origin + '/?slack_signin=' + encodeURIComponent(code), {
      'set-cookie': clearState,
    });
  }
}
async function forgotPassword({ request, db, env, dispatchMail }) {
  const input = await body(request, schemas.ForgotPassword);
  const response = json(
    await requestPasswordReset(db, env, input, clientSource(request, env)),
    202,
  );
  dispatchMail();
  return response;
}
async function resetPasswordRoute({ request, db, env, production, dispatchMail }) {
  const input = await body(request, schemas.ResetPassword);
  const response = json(await resetPassword(db, env, input, clientSource(request, env)), 200, {
    'set-cookie':
      'tickets_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' +
      (production ? '; Secure' : ''),
  });
  dispatchMail();
  return response;
}
async function login({ request, db, env, production }) {
  const input = await body(request, schemas.Login);
  const result = await identity.login(db, input, clientSource(request, env));
  return json({ user: result.user }, 200, {
    'set-cookie': `tickets_session=${result.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${production ? '; Secure' : ''}`,
  });
}
async function acceptInvite({ request, db }) {
  const input = await body(request, schemas.AcceptInvite);
  const allowed = await db.transaction(async (tx) => {
    await tx.lock('auth-rate-limit');
    return identity.rateLimit(tx, 'invite:' + sha256(input.token), 10);
  });
  assert(allowed, 429, 'RATE_LIMITED', 'Too many invitation attempts');
  return json(await identity.acceptInvite(db, input), 201);
}
async function logout({ run, production }) {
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
  { method: 'GET', path: '/api/auth/slack/start', handle: slackSignInStart },
  { method: 'GET', path: '/api/auth/slack/callback', handle: slackSignInCallback },
  { method: 'POST', path: '/api/auth/forgot-password', handle: forgotPassword },
  { method: 'POST', path: '/api/auth/reset-password', handle: resetPasswordRoute },
  { method: 'POST', path: '/api/auth/login', handle: login },
  { method: 'POST', path: '/api/auth/accept-invite', handle: acceptInvite },
  { method: 'POST', path: '/api/auth/logout', handle: logout },
  { match: hasCliRoute, handle: cliRoute },
];
