import { createHash } from 'node:crypto';
import { fixture } from './helpers.mjs';
import { createApp } from '../../packages/server/app.mjs';
import { withLinear } from '../../packages/linear/handler.mjs';
import { withMcp } from '../../packages/mcp/handler.mjs';

export const SUBJECT = 'a'.repeat(26);
export const SESSION = 'b'.repeat(26);
function nativeLoginResponse(native, options) {
  const input = JSON.parse(options.body);
  native.loginInputs.push(input);
  if (
    native.expectedLogin &&
    (input.login_id !== native.expectedLogin.login_id ||
      input.password !== native.expectedLogin.password)
  )
    throw new Error('Unexpected native credential payload');
  if (options.headers['x-requested-with'] !== 'XMLHttpRequest')
    throw new Error('Native browser cookie request header missing');
  if (native.expectedMfaToken && input.token !== native.expectedMfaToken)
    return Response.json({ id: 'api.user.check_user_mfa.bad_code.app_error' }, { status: 401 });
  if (native.loginError) return Response.json({ id: native.loginError }, { status: 401 });
  const response = Response.json(native.user, { headers: { Token: SESSION } });
  for (const [name, value] of [
    ['MMAUTHTOKEN', SESSION],
    ['MMUSERID', SUBJECT],
    ['MMCSRF', 'c'.repeat(26)],
  ])
    response.headers.append(
      'set-cookie',
      `${name}=${value}; Path=/; Max-Age=2592000; Secure${name === 'MMAUTHTOKEN' ? '; HttpOnly' : ''}`,
    );
  return response;
}

export async function sharedFixture() {
  const f = await fixture();
  const env = {
    ...f.env,
    APP_URL: 'https://tasks.glide.vc',
    GLIDE_AUTH_URL: 'http://127.0.0.1:8065',
    GLIDE_AUTH_PUBLIC_URL: 'https://chat.glide.vc',
    GLIDE_AUTH_COOKIE_DOMAIN: 'glide.vc',
    GLIDE_AUTH_USER_MAP: JSON.stringify({ [SUBJECT]: f.init.user_id }),
    GLIDE_AUTH_WORKSPACE_ID: f.init.workspace_id,
  };
  const native = {
    status: 200,
    calls: [],
    loginInputs: [],
    user: { id: SUBJECT, delete_at: 0, email: 'a-different-address@example.test', is_bot: false },
  };
  const glideFetch = async (url, options) => {
    native.calls.push({ url, method: options.method || 'GET' });
    if (options.redirect !== 'error') throw new Error('Redirects must be refused');
    const login = url === env.GLIDE_AUTH_URL + '/api/v4/users/login' && options.method === 'POST';
    const me =
      url === env.GLIDE_AUTH_URL + '/api/v4/users/me' &&
      (!options.method || options.method === 'GET');
    const logout = url === env.GLIDE_AUTH_URL + '/api/v4/users/logout' && options.method === 'POST';
    if (!login && !me && !logout) throw new Error('Unexpected native endpoint or method');
    if (login) return nativeLoginResponse(native, options);
    if (options.headers.authorization !== 'Bearer ' + (native.token || SESSION))
      throw new Error('Unexpected token');
    if (native.status !== 200) return new Response(null, { status: native.status });
    if (me) return Response.json(native.user);
    if (logout) {
      native.status = 401;
      return Response.json({ status: 'OK' });
    }
    throw new Error('Unexpected native endpoint');
  };
  const app = withMcp(
    withLinear(
      createApp({ db: f.db, env, storage: f.storage, logger: { error() {} }, glideFetch }),
      { db: f.db, env, glideFetch },
    ),
    { db: f.db, env, glideFetch },
  );
  async function request(path, { method = 'GET', data, extraHeaders = {} } = {}) {
    const response = await app.fetch(
      new Request(env.APP_URL + path, {
        method,
        headers: {
          cookie:
            'MMAUTHTOKEN=' +
            SESSION +
            '; GLIDE_AUTH_READY=' +
            createHash('sha256').update(SESSION).digest('hex'),
          'x-tickets-client': 'glide-browser-v1',
          origin: env.APP_URL,
          'x-tickets-actor': f.init.user_id + ':' + f.init.workspace_id,
          'x-tickets-csrf': '1',
          'content-type': 'application/json',
          ...extraHeaders,
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }),
    );
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { response, body };
  }
  return { ...f, standaloneRequest: f.request, app, env, native, glideFetch, request };
}
