import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { AppError, assert } from '../../core/errors.mjs';
import { sha256, constantEqual } from '../../core/crypto.mjs';
import { authenticate } from './service.mjs';
import { cookie } from '../../http.mjs';

const COOKIE_NAMES = ['MMAUTHTOKEN', 'MMUSERID', 'MMCSRF'];
const NATIVE_ID = /^[a-z0-9]{26}$/;
const LOCAL_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const GLIDE_CLIENT_VERSION = 'glide-browser-v1';
export function assertGlideClient(request) {
  assert(
    request.headers.get('x-tickets-client') === GLIDE_CLIENT_VERSION,
    426,
    'CLIENT_UPDATE_REQUIRED',
    'Tasks has a sign-in update. Choose Reload to update in the application update notice, or close all Tasks tabs and reopen Tasks. Your saved drafts are kept.',
  );
}
export const glideHandoffCookie = (token, settings) =>
  `GLIDE_AUTH_HANDOFF=${sha256(token)}; Domain=${settings.domain}; Path=/; Max-Age=60; Secure; HttpOnly; SameSite=Lax`;
export function glideSessionReady(request, token) {
  const values = (request.headers.get('cookie') || '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('GLIDE_AUTH_READY='))
    .map((part) => part.slice('GLIDE_AUTH_READY='.length));
  return values.length > 0 && values.every((value) => value === sha256(token));
}

const configError = (message = 'Shared sign-in configuration is invalid') =>
  new AppError(500, 'GLIDE_AUTH_CONFIG', message);
const requireConfig = (condition, message) =>
  assert(condition, 500, 'GLIDE_AUTH_CONFIG', message || 'Shared sign-in configuration is invalid');
function configuredUrl(value, message) {
  try {
    return new URL(value);
  } catch {
    throw configError(message);
  }
}
function bareOrigin(url) {
  return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
}
function internalOrigin(value) {
  const endpoint = configuredUrl(value);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
  requireConfig(
    bareOrigin(endpoint) &&
      (endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && loopback)),
  );
  return endpoint.origin;
}
function sharedOrigin(value, domain, message) {
  const origin = configuredUrl(value, message);
  requireConfig(
    bareOrigin(origin) && origin.protocol === 'https:' && origin.hostname.endsWith('.' + domain),
    message,
  );
  return origin;
}
function configuredMembers(value, workspaceId) {
  let members;
  try {
    members = JSON.parse(value || '{}');
  } catch {
    throw configError();
  }
  requireConfig(members && typeof members === 'object' && !Array.isArray(members));
  const entries = Object.entries(members);
  requireConfig(
    entries.length > 0 &&
      entries.every(
        ([subject, userId]) =>
          NATIVE_ID.test(subject) && typeof userId === 'string' && LOCAL_ID.test(userId),
      ) &&
      new Set(entries.map(([, userId]) => userId)).size === entries.length &&
      typeof workspaceId === 'string' &&
      LOCAL_ID.test(workspaceId),
    'Shared sign-in requires explicit unique account bindings',
  );
  return new Map(entries);
}
function configuredConloca(value, publicOrigin) {
  if (!value) return undefined;
  const message = 'Conloca sign-in configuration is invalid';
  const start = configuredUrl(value, message);
  requireConfig(
    start.origin === publicOrigin.origin &&
      !start.username &&
      !start.password &&
      !start.search &&
      !start.hash &&
      start.pathname === '/glide/auth/conloca',
    message,
  );
  return start.href;
}
/** Explicit operator configuration binds immutable Chat subjects to existing Tasks members. */
export function glideAuthSettings(env) {
  if (!env.GLIDE_AUTH_URL) {
    requireConfig(
      [
        'GLIDE_AUTH_USER_MAP',
        'GLIDE_AUTH_COOKIE_DOMAIN',
        'GLIDE_AUTH_PUBLIC_URL',
        'GLIDE_AUTH_CONLOCA_URL',
        'GLIDE_AUTH_WORKSPACE_ID',
      ].every((key) => !env[key]),
      'Shared sign-in configuration is incomplete',
    );
    return null;
  }
  requireConfig(
    typeof env.AUTH_SECRET === 'string' && env.AUTH_SECRET.length >= 32,
    'Shared sign-in requires the existing AUTH_SECRET',
  );
  const domain = env.GLIDE_AUTH_COOKIE_DOMAIN;
  requireConfig(
    typeof domain === 'string' && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain),
  );
  const endpoint = internalOrigin(env.GLIDE_AUTH_URL);
  sharedOrigin(
    env.APP_URL,
    domain,
    'Shared sign-in requires an HTTPS application in the configured domain',
  );
  const publicOrigin = sharedOrigin(
    env.GLIDE_AUTH_PUBLIC_URL,
    domain,
    'Shared sign-in public origin is invalid',
  );
  return {
    endpoint,
    domain,
    members: configuredMembers(env.GLIDE_AUTH_USER_MAP, env.GLIDE_AUTH_WORKSPACE_ID),
    workspaceId: env.GLIDE_AUTH_WORKSPACE_ID,
    conlocaUrl: configuredConloca(env.GLIDE_AUTH_CONLOCA_URL, publicOrigin),
    returnUrl: publicOrigin.origin + '/glide/auth/continue',
  };
}

export function glideSessionToken(request) {
  const values = (request.headers.get('cookie') || '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('MMAUTHTOKEN='))
    .map((part) => part.slice('MMAUTHTOKEN='.length));
  if (!values.length) return undefined;
  assert(
    values.every((value) => value === values[0]) && NATIVE_ID.test(values[0]),
    401,
    'GLIDE_SESSION_INVALID',
    'Your shared sign-in has expired. Sign in again.',
  );
  return values[0];
}

export async function glideRequest(settings, path, options = {}, fetcher = fetch) {
  try {
    return await fetcher(settings.endpoint + '/api/v4/users/' + path, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json', ...options.headers },
    });
  } catch {
    throw new AppError(503, 'GLIDE_AUTH_UNAVAILABLE', 'Shared sign-in is unavailable. Try again.');
  }
}

async function sessionIdentity(settings, token, fetcher) {
  const response = await glideRequest(
    settings,
    'me',
    {
      headers: { authorization: 'Bearer ' + token },
    },
    fetcher,
  );
  if (response.status === 401 || response.status === 403) return null;
  assert(response.ok, 503, 'GLIDE_AUTH_UNAVAILABLE', 'Shared sign-in is unavailable. Try again.');
  let user;
  try {
    user = await response.json();
  } catch {
    throw new AppError(503, 'GLIDE_AUTH_UNAVAILABLE', 'Shared sign-in is unavailable. Try again.');
  }
  assert(
    user && NATIVE_ID.test(user.id) && user.delete_at === 0 && user.is_bot !== true,
    401,
    'GLIDE_SESSION_INVALID',
    'Your shared sign-in has expired. Sign in again.',
  );
  const account = { id: user.id, label: user.username || user.email || user.id };
  const userId = settings.members.get(user.id);
  assert(
    userId,
    403,
    'GLIDE_NOT_A_MEMBER',
    'Your Glide account does not have access to this workspace. Ask a workspace owner.',
    { glide_account: account },
  );
  return {
    subject: user.id,
    account,
    userId,
    workspaceId: settings.workspaceId,
    tokenHash: sha256(token),
    nativeToken: token,
  }; // Server-only; never placed on the public actor.
}

/** Resolve remote identity once per request, before opening a database transaction. */
export function requestCredentials(env, fetcher = fetch, { rawApiKey = false } = {}) {
  const settings = glideAuthSettings(env);
  return async (request) => {
    const authorization = request.headers.get('authorization');
    const bearer = authorization?.startsWith('Bearer ')
      ? authorization.slice(7)
      : rawApiKey
        ? authorization
        : undefined;
    // API credentials keep their existing scope and never fall back to a browser identity.
    if (authorization !== null) return { bearer: bearer || '' };
    if (!settings) return { cookie: cookie(request) };
    const token = glideSessionToken(request);
    if (!token) return {};
    const logoutProof = glideLogoutProof(token, env.AUTH_SECRET);
    try {
      const glideSession = await sessionIdentity(settings, token, fetcher);
      return glideSession ? { glideSession: { ...glideSession, logoutProof } } : {};
    } catch (error) {
      if (error instanceof AppError && error.code === 'GLIDE_NOT_A_MEMBER')
        error.details = { ...error.details, glide_logout_proof: logoutProof };
      throw error;
    }
  };
}

/** Do not report a successful global sign-out when the authoritative revoke failed. */
export async function logoutGlide(request, settings, fetcher = fetch) {
  const token = glideSessionToken(request);
  if (token) {
    const response = await glideRequest(
      settings,
      'logout',
      {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'x-requested-with': 'XMLHttpRequest' },
      },
      fetcher,
    );
    assert(
      response.ok || response.status === 401,
      503,
      'GLIDE_AUTH_UNAVAILABLE',
      'Could not confirm sign-out for this browser. Try again.',
    );
  }
  return ['tickets_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax'];
}

function sharedLoginCookies(response, settings, token, userId) {
  const source = response.headers.getSetCookie();
  return COOKIE_NAMES.map((name) => {
    const matching = source.filter((line) => line.startsWith(name + '='));
    assert(
      matching.length === 1,
      503,
      'GLIDE_AUTH_UNAVAILABLE',
      'Shared sign-in is unavailable. Try again.',
    );
    const [pair, ...attributes] = matching[0].split(';').map((value) => value.trim());
    const value = pair.slice(name.length + 1);
    assert(
      NATIVE_ID.test(value) &&
        (name !== 'MMAUTHTOKEN' || value === token) &&
        (name !== 'MMUSERID' || value === userId),
      503,
      'GLIDE_AUTH_UNAVAILABLE',
      'Shared sign-in is unavailable. Try again.',
    );
    const lifetime = attributes.filter((attribute) => /^(Max-Age|Expires)=/i.test(attribute));
    return [
      pair,
      'Domain=' + settings.domain,
      'Path=/',
      'Secure',
      'SameSite=Lax',
      ...(name === 'MMAUTHTOKEN' ? ['HttpOnly'] : []),
      ...lifetime,
    ].join('; ');
  });
}

function assertLoginResponse(response, payload, input) {
  if (!response.ok) {
    if (
      [
        'mfa.validate_token.authenticate.app_error',
        'api.user.check_user_mfa.bad_code.app_error',
      ].includes(payload?.id)
    )
      throw new AppError(
        401,
        input.mfa_token ? 'GLIDE_MFA_REJECTED' : 'GLIDE_MFA_REQUIRED',
        input.mfa_token
          ? 'That code was not accepted. Enter a new code from your authenticator.'
          : 'Enter the authentication code from your authenticator.',
      );
    if (
      response.status === 429 ||
      payload?.id === 'api.user.check_user_login_attempts.too_many.app_error'
    )
      throw new AppError(429, 'RATE_LIMITED', 'Too many sign-in attempts. Try again later.');
    if (response.status >= 500)
      throw new AppError(
        503,
        'GLIDE_AUTH_UNAVAILABLE',
        'Shared sign-in is unavailable. Try again.',
      );
    throw new AppError(
      401,
      'INVALID_CREDENTIALS',
      'Invalid account details or account unavailable.',
    );
  }
}

export async function loginGlide(db, settings, input, fetcher = fetch) {
  const response = await glideRequest(
    settings,
    'login',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
      body: JSON.stringify({
        login_id: input.email.trim(),
        password: input.password,
        ...(input.mfa_token ? { token: input.mfa_token } : {}),
      }),
    },
    fetcher,
  );
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new AppError(503, 'GLIDE_AUTH_UNAVAILABLE', 'Shared sign-in is unavailable. Try again.');
  }
  assertLoginResponse(response, payload, input);
  const token = response.headers.get('token');
  assert(
    NATIVE_ID.test(token) && payload && NATIVE_ID.test(payload.id),
    503,
    'GLIDE_AUTH_UNAVAILABLE',
    'Shared sign-in is unavailable. Try again.',
  );
  try {
    const userId = settings.members.get(payload.id);
    assert(
      userId && payload.delete_at === 0 && payload.is_bot !== true,
      403,
      'GLIDE_NOT_A_MEMBER',
      'Your Glide account does not have access to this workspace. Ask a workspace owner.',
    );
    const actor = await db.transaction(
      (tx) =>
        authenticate(tx, {
          glideSession: {
            userId,
            workspaceId: settings.workspaceId,
            tokenHash: sha256(token),
          },
        }),
      { readOnly: true },
    );
    assert(
      actor,
      403,
      'GLIDE_NOT_A_MEMBER',
      'Your Glide account does not have access to this workspace. Ask a workspace owner.',
    );
    const cookies = sharedLoginCookies(response, settings, token, payload.id);
    // Expire historical Tasks-host variants before setting the parent scope.
    for (const name of COOKIE_NAMES)
      cookies.push(
        `${name}=; Path=/; Max-Age=0; Secure; SameSite=Lax${name === 'MMAUTHTOKEN' ? '; HttpOnly' : ''}`,
      );
    cookies.push(glideHandoffCookie(token, settings));
    const { token_hash, ...user } = actor;
    return { user, cookies };
  } catch (error) {
    await glideRequest(
      settings,
      'logout',
      {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'x-requested-with': 'XMLHttpRequest' },
      },
      fetcher,
    ).catch(() => {});
    throw error;
  }
}

export function assertBrowserActor(request, actor, { required = false } = {}) {
  const expected = request.headers.get('x-tickets-actor');
  assert(
    (!required && !expected) || expected === actor.id + ':' + actor.workspace_id,
    409,
    'ACCOUNT_CHANGED',
    'Your signed-in account changed. Refresh before continuing.',
  );
}

// Short-lived CLI approvals can be redeemed after the browser has gone away. Persist only an
// authenticated ciphertext, separated from every other use of AUTH_SECRET; never a native bearer.
const approvalKey = (key) =>
  createHmac('sha256', key).update('tasks-cli-glide-session:v1').digest();
const approvalContext = (binding) =>
  Buffer.from(
    JSON.stringify([
      'tasks-cli-glide-session:v1',
      binding.hash,
      binding.userId,
      binding.workspaceId,
      binding.tokenHash,
    ]),
  );
export function sealGlideApproval(token, signingKey, binding) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', approvalKey(signingKey), iv);
  cipher.setAAD(approvalContext(binding));
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((value) => value.toString('base64url')).join('.');
}
export async function validateGlideApproval(proof, settings, signingKey, fetcher = fetch) {
  assert(settings, 400, 'invalid_grant', 'The approving identity authority is unavailable');
  let token;
  try {
    const [iv, tag, data, extra] = proof.ciphertext.split('.');
    if (extra || !iv || !tag || !data) throw new Error();
    const decipher = createDecipheriv(
      'aes-256-gcm',
      approvalKey(signingKey),
      Buffer.from(iv, 'base64url'),
    );
    decipher.setAAD(approvalContext(proof));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    token = Buffer.concat([
      decipher.update(Buffer.from(data, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    if (!NATIVE_ID.test(token)) throw new Error();
  } catch {
    throw new AppError(400, 'invalid_grant', 'The approving browser session is invalid');
  }
  let identity;
  try {
    identity = await sessionIdentity(settings, token, fetcher);
  } catch (error) {
    if (error instanceof AppError && error.status < 500)
      throw new AppError(
        400,
        'invalid_grant',
        'The approving browser session has ended or lost access',
      );
    throw error;
  }
  assert(
    identity &&
      identity.tokenHash === proof.tokenHash &&
      identity.userId === proof.userId &&
      identity.workspaceId === proof.workspaceId,
    400,
    'invalid_grant',
    'The approving browser session has ended or changed',
  );
  const { nativeToken, ...bound } = identity;
  return { ...bound, approvalHash: proof.hash };
}

/** An access-denied page can revoke only the session that produced that page, for five minutes. */
export function glideLogoutProof(token, signingKey) {
  const payload = Buffer.from(
    JSON.stringify({ hash: sha256(token), exp: Date.now() + 300000 }),
  ).toString('base64url');
  const mac = createHmac('sha256', signingKey)
    .update('glide-denied-logout:v1:' + payload)
    .digest('base64url');
  return payload + '.' + mac;
}
export function matchesGlideLogoutProof(proof, token, signingKey) {
  if (typeof proof !== 'string' || proof.length > 512 || !token) return false;
  const [payload, mac, extra] = proof.split('.');
  if (
    extra ||
    !payload ||
    !mac ||
    !constantEqual(
      createHmac('sha256', signingKey)
        .update('glide-denied-logout:v1:' + payload)
        .digest('base64url'),
      mac,
    )
  )
    return false;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return value.hash === sha256(token) && Number.isFinite(value.exp) && value.exp > Date.now();
  } catch {
    return false;
  }
}
