import { dispatchLinearJobs } from './modules/linear-live/dispatch.mjs';
import { cliAuthRoutes } from './modules/identity/cli-auth-routes.mjs';
import { deliverAccountEmails } from './modules/email/service.mjs';
import { applicationOrigin, isAllowedOrigin } from '../config/development.mjs';
import { AppError, assert, missing, requirePermission } from './core/errors.mjs';
import { id, secret } from './core/crypto.mjs';
import * as identity from './modules/identity/service.mjs';
import * as files from './modules/attachments/service.mjs';
import { json, body } from './http.mjs';
import {
  requestCredentials,
  glideAuthSettings,
  assertBrowserActor,
} from './modules/identity/glide-session.mjs';
import { findRoute } from './routes/index.mjs';

const bearerToken = (request) => {
  const header = request.headers.get('authorization');
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
};
// Unsafe browser requests need an allowed origin and the CSRF header; bearer clients, provider
// webhooks and the worker endpoint authenticate by credential instead.
function assertBrowserRequestAllowed({ request, method, path, bearer, browserOrigin, env }) {
  if (
    ['GET', 'HEAD', 'OPTIONS'].includes(method) ||
    path.startsWith('/api/webhooks/') ||
    path === '/api/internal/jobs' ||
    (bearer &&
      ![
        '/api/auth/login',
        '/api/auth/logout',
        '/api/auth/accept-invite',
        '/api/auth/forgot-password',
        '/api/auth/reset-password',
      ].includes(path))
  )
    return;
  assert(
    !browserOrigin || isAllowedOrigin(browserOrigin, env),
    403,
    'ORIGIN_NOT_ALLOWED',
    'Origin is not allowed',
  );
  assert(
    request.headers.get('x-tickets-csrf') === '1',
    403,
    'CSRF_REQUIRED',
    'A same-origin CSRF header is required',
  );
}
const transactionRunner =
  (db, resolveCredentials, request, shared) => async (read, fn, importKey) => {
    const credentials = await resolveCredentials();
    return db.transaction(
      async (tx) => {
        const actor = await identity.authenticate(tx, credentials);
        requirePermission(actor, 'read');
        if (shared && !credentials.bearer && new URL(request.url).pathname !== '/api/v1/me')
          assertBrowserActor(request, actor, {
            required: !['GET', 'HEAD', 'OPTIONS'].includes(request.method),
          });
        if (!read)
          await tx.lock(
            importKey ? actor.workspace_id + ':linear-import:' + importKey : actor.workspace_id,
          );
        return fn(tx, actor);
      },
      { readOnly: read },
    );
  };
const preflightResponse = (browserOrigin, origin) =>
  browserOrigin === origin
    ? new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': origin,
          'access-control-allow-credentials': 'true',
          'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE',
          'access-control-allow-headers':
            'Content-Type,X-Tickets-CSRF,X-Tickets-Actor,X-Tickets-Client,Authorization,Idempotency-Key',
          vary: 'Origin',
        },
      })
    : json({ error: { code: 'ORIGIN_NOT_ALLOWED' } }, 403);
const isUniqueViolation = (error) =>
  ['23505', 'SQLITE_CONSTRAINT_UNIQUE'].includes(error.code) ||
  /UNIQUE constraint failed/.test(error.message);
function errorResponse(error, requestId, logger) {
  if (error instanceof AppError)
    return json(
      {
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
          request_id: requestId,
        },
      },
      error.status,
    );
  if (isUniqueViolation(error))
    return json(
      {
        error: {
          code: 'ALREADY_EXISTS',
          message: 'A record with this identifier already exists',
          request_id: requestId,
        },
      },
      409,
    );
  logger.error?.({ request_id: requestId, code: error.code ?? 'INTERNAL_ERROR' });
  return json(
    {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Request could not be completed',
        request_id: requestId,
      },
    },
    500,
  );
}
function secureHeaders(response, requestId, production) {
  response.headers.set('x-request-id', requestId);
  response.headers.set('cache-control', 'no-store');
  response.headers.set('x-content-type-options', 'nosniff');
  response.headers.set('referrer-policy', 'no-referrer');
  response.headers.set('x-frame-options', 'DENY');
  if (production)
    response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
}
const triggersLinearDispatch = (response, { defer, env, method, path }) =>
  response.ok &&
  defer &&
  env.LINEAR_SYNC_WORKSPACE_ID &&
  (!['GET', 'HEAD', 'OPTIONS'].includes(method) || path === '/api/internal/linear-sync');
export function createApp({
  db,
  env = process.env,
  storage,
  logger = console,
  mailTransport,
  /** Transport for Slack profile reads (docs/SLACK-PROFILES.md); tests inject a fake. */
  slackFetch = fetch,
  glideFetch = fetch,
  slackDeliveryClock = Date.now,
  slackDeliverySleep,
  slackQueueSend,
  defer,
} = {}) {
  assert(db, 500, 'CONFIG', 'Database is required');
  const production = env.NODE_ENV === 'production' || Boolean(env.VERCEL);
  assert(
    !production || env.AUTH_SECRET?.length >= 32,
    500,
    'CONFIG',
    'Production AUTH_SECRET must contain at least 32 characters',
  );
  const signingKey = env.AUTH_SECRET || secret();
  const origin = applicationOrigin(env);
  const glideAuth = glideAuthSettings(env);
  const resolveRequestCredentials = requestCredentials(env, glideFetch);
  const cliRoutes = cliAuthRoutes({ db, body, json, signingKey, origin, glideAuth, glideFetch });
  const store = () => (storage ??= files.createStorage(env));
  const dispatchMail = () => {
    if (defer)
      defer(
        deliverAccountEmails(db, env, { transport: mailTransport, limit: 1 }).catch(() =>
          logger.error?.({ code: 'ACCOUNT_MAIL_WORKER_FAILED' }),
        ),
      );
  };
  // Shared by every route handler; per-request fields are added in handle().
  const services = {
    db,
    env,
    logger,
    production,
    signingKey,
    origin,
    store,
    dispatchMail,
    mailTransport,
    slackFetch,
    glideAuth,
    glideFetch,
    slackDeliveryClock,
    slackDeliverySleep,
    slackQueueSend,
    cliRoutes,
  };
  async function handle(request) {
    const requestId = id(),
      url = new URL(request.url),
      path = url.pathname.replace(/\/$/, '') || '/',
      method = request.method;
    let response;
    try {
      const bearer = bearerToken(request);
      const browserOrigin = request.headers.get('origin');
      assertBrowserRequestAllowed({ request, method, path, bearer, browserOrigin, env });
      let credentialsPromise;
      const credentials = () => (credentialsPromise ??= resolveRequestCredentials(request));
      const context = {
        ...services,
        request,
        url,
        path,
        method,
        bearer,
        browserOrigin,
        credentials,
        run: transactionRunner(db, credentials, request, Boolean(glideAuth)),
      };
      response =
        method === 'OPTIONS' ? preflightResponse(browserOrigin, origin) : await dispatch(context);
      if (!response) throw missing('Endpoint');
    } catch (error) {
      response = errorResponse(error, requestId, logger);
    }
    secureHeaders(response, requestId, production);
    if (triggersLinearDispatch(response, { defer, env, method, path }))
      defer(
        dispatchLinearJobs(db, env).catch(() =>
          logger.error?.({ code: 'LINEAR_DISPATCH_RETRY_REQUIRED' }),
        ),
      );
    return response;
  }
  const dispatch = (context) => findRoute(context)?.handle(context);
  return { fetch: handle };
}
