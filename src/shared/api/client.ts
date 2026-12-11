export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: {
      current?: unknown;
      glide_logout_proof?: string;
      glide_account?: { id: string; label: string };
      continuation_url?: string;
    },
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
const publicPaths = new Set([
  '/v1/me',
  '/auth/options',
  '/auth/login',
  '/auth/logout',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/accept-invite',
]);
const changed = () => new DOMException('Account changed; reload before continuing', 'AbortError');
const reloadRequired = () =>
  new ApiError(
    409,
    'ACCOUNT_RELOAD_REQUIRED',
    'Your Glide account changed. Reload this page to continue with the current account.',
  );
function requestHeaders(init: RequestInit, json: unknown, actor?: string) {
  const headers = new Headers(init.headers);
  headers.set('x-tickets-client', 'glide-browser-v1');
  if (!headers.has('x-tickets-csrf')) headers.set('x-tickets-csrf', '1');
  if (json !== undefined && !headers.has('content-type'))
    headers.set('content-type', 'application/json');
  if (actor) headers.set('x-tickets-actor', actor);
  return headers;
}
function decodeResponse(response: Response, text: string, path: string) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    const hint = response.headers.get('content-type')?.includes('text/html')
      ? 'An HTML page was returned instead of the API.'
      : 'Check the API process and proxy target.';
    throw new ApiError(
      response.status,
      'INVALID_RESPONSE',
      `${path} returned HTTP ${response.status} without valid JSON. ${hint}`,
    );
  }
}
function identityError(path: string, status: number, code?: string) {
  if (code === 'ACCOUNT_CHANGED') return true;
  if (code === 'GLIDE_NOT_A_MEMBER') return path !== '/v1/me';
  return status === 401 && !['/v1/me', '/auth/login'].includes(path);
}
function assertResponse(
  response: Response,
  data: { error?: { code?: string; message?: string; details?: ApiError['details'] } } | null,
  path: string,
) {
  if (response.ok) return;
  if (identityError(path, response.status, data?.error?.code) && typeof window !== 'undefined')
    window.dispatchEvent(new Event('tasks:account-changed'));
  throw new ApiError(
    response.status,
    data?.error?.code ?? 'HTTP_ERROR',
    data?.error?.message ?? 'Request failed',
    data?.error?.details,
  );
}
/** One instance belongs to one document. Its accepted actor can never become another actor. */
export function createApiClient(
  send: (path: string, init: RequestInit) => Promise<Response> = (path, init) => fetch(path, init),
) {
  let pinnedIdentity: string | undefined;
  let activeIdentity: string | undefined;
  let identityEpoch = 0;
  let identityTransition = false;
  let loginPending = false;
  const loginWaiters = new Set<() => void>();
  function setBrowserIdentity(identity: string | undefined) {
    if (identityTransition) return false;
    if (identity && pinnedIdentity && identity !== pinnedIdentity) {
      identityTransition = true;
      identityEpoch += 1;
      return false;
    }
    if (identity) pinnedIdentity ??= identity;
    if (identity !== activeIdentity) {
      activeIdentity = identity;
      identityEpoch += 1;
    }
    return true;
  }
  function finishLogin() {
    loginPending = false;
    for (const finish of loginWaiters) finish();
    loginWaiters.clear();
  }
  function waitForLogin(signal?: AbortSignal | null): Promise<void> {
    if (!loginPending) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        loginWaiters.delete(done);
        signal?.removeEventListener('abort', cancel);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const cancel = () => {
        cleanup();
        reject(changed());
      };
      if (signal?.aborted) {
        reject(changed());
        return;
      }
      loginWaiters.add(done);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
  function assertDocument(path: string) {
    if (identityTransition) throw path === '/v1/me' ? reloadRequired() : changed();
    if (pinnedIdentity && !activeIdentity && !publicPaths.has(path)) throw changed();
  }
  function beginLogin() {
    if (loginPending)
      throw new ApiError(409, 'SIGNIN_PENDING', 'Wait for the current sign-in attempt.');
    loginPending = true;
    identityEpoch += 1;
  }
  async function read(path: string, init: RequestInit, startedEpoch: number, isLogin: boolean) {
    const endpoint = '/api' + path;
    try {
      const response = await send(endpoint, init);
      const text = await response.text();
      return { response, text };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (!isLogin && startedEpoch !== identityEpoch) throw changed();
      if (path === '/v1/me') setBrowserIdentity(undefined);
      throw new ApiError(
        0,
        'NETWORK_UNAVAILABLE',
        `Cannot reach ${endpoint.split(/[?#]/, 1)[0]}. Check the API process and network; your unsaved changes are kept.`,
      );
    }
  }
  async function retrySupersededRead(
    path: string,
    startedEpoch: number,
    isLogin: boolean,
    signal?: AbortSignal | null,
  ) {
    // Cookie headers can precede the continuation body. No focus read may publish a new actor first.
    if (path === '/v1/me') await waitForLogin(signal);
    if (isLogin || startedEpoch === identityEpoch) return false;
    if (path === '/v1/me' && !identityTransition && !signal?.aborted) return true;
    throw changed();
  }
  async function api<T>(path: string, options: RequestInit & { json?: unknown } = {}): Promise<T> {
    assertDocument(path);
    if (path === '/v1/me') await waitForLogin(options.signal);
    const isLogin = path === '/auth/login';
    if (isLogin) beginLogin();
    const { json, ...init } = options;
    const startedEpoch = identityEpoch;
    let keepHandoff = false;
    try {
      const result = await read(
        path,
        {
          ...init,
          credentials: 'same-origin',
          headers: requestHeaders(init, json, path === '/v1/me' ? undefined : activeIdentity),
          body: json !== undefined ? JSON.stringify(json) : init.body,
        },
        startedEpoch,
        isLogin,
      );
      if (await retrySupersededRead(path, startedEpoch, isLogin, init.signal))
        return api<T>(path, options);
      const data = decodeResponse(
        result.response,
        result.text,
        ('/api' + path).split(/[?#]/, 1)[0],
      );
      assertResponse(result.response, data, path);
      keepHandoff = isLogin && typeof data?.sharedReturnUrl === 'string';
      return data as T;
    } finally {
      if (isLogin && !keepHandoff) finishLogin();
    }
  }
  return { api, setBrowserIdentity };
}
const browserClient = createApiClient();
export const api = browserClient.api;
export const setBrowserIdentity = browserClient.setBrowserIdentity;
export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}
