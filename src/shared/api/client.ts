import { isUuid, type Actor } from '@tickets/contracts';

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
    public nativeEnvelope = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
const createValidationCodes = new Set([
  'VALIDATION_ERROR',
  'INVALID_IDEMPOTENCY_KEY',
  'INVALID_TEAM',
  'INVALID_STATUS',
  'INVALID_PROJECT',
  'INVALID_CYCLE',
  'INVALID_MILESTONE',
  'INVALID_PARENT',
  'SELF_PARENT',
  'HIERARCHY_CYCLE',
  'INVALID_DATES',
  'INVALID_PERSON',
  'INVALID_REFERENCE',
  'NAME_REQUIRED',
  'TEAMS_REQUIRED',
  'IMAGE_PLACEMENT_REQUIRED',
]);
/** Only a recognized native validation envelope definitively rejects this request. */
export function isCreateValidationError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.nativeEnvelope &&
    ((error.status === 400 && error.code === 'INVALID_JSON') ||
      (error.status === 413 && error.code === 'BODY_TOO_LARGE') ||
      (error.status === 422 && createValidationCodes.has(error.code)))
  );
}

/** A successful status is not proof that creation returned a usable native object. */
export function assertCreateResult(value: unknown, nameField: 'title' | 'name'): void {
  const item =
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  if (
    !isUuid(item.id) ||
    !Number.isSafeInteger(item.version) ||
    Number(item.version) < 1 ||
    typeof item[nameField] !== 'string' ||
    !item[nameField].trim()
  )
    throw new ApiError(
      0,
      'INVALID_CREATE_RESPONSE',
      'Creation could not be confirmed. Your draft and retry key are kept; retry creation to recover the result safely.',
    );
}
export const createRetryMessage =
  'Creation may already have succeeded. Retry sends the same request; editing is paused to avoid duplicates.';
export type CreationOutcome = 'idle' | 'sending' | 'not-sent' | 'retry-not-sent' | 'unconfirmed';
export const initialCreationOutcome = (attempt: boolean): CreationOutcome =>
  attempt ? 'unconfirmed' : 'idle';
export const resumedCreationOutcome = (
  outcome: CreationOutcome,
  pending: boolean,
): CreationOutcome => (outcome === 'sending' && !pending ? 'unconfirmed' : outcome);
export function creationFailureOutcome(error: unknown, mayHaveSent: boolean): CreationOutcome {
  if (isCreateValidationError(error)) return 'idle';
  if (error instanceof ApiError && error.code === 'CREATE_STORAGE_UNAVAILABLE')
    return mayHaveSent ? 'retry-not-sent' : 'not-sent';
  return 'unconfirmed';
}
export function creationOutcomeMessage(outcome: CreationOutcome) {
  switch (outcome) {
    case 'sending':
      return 'Creating. Wait for the result before retrying.';
    case 'not-sent':
      return 'This attempt was not sent. Retry creation after browser storage is available.';
    case 'retry-not-sent':
      return 'This retry was not sent. ' + createRetryMessage;
    case 'unconfirmed':
      return createRetryMessage;
    default:
      return '';
  }
}
export const createStorageMessage =
  'Creation is paused until this exact request can be saved in browser storage. Keep this page open and retry creation when storage is available.';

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
    if (path === '/api/v1/me' && response.ok)
      throw new ApiError(
        0,
        'INVALID_IDENTITY_RESPONSE',
        'Could not confirm the signed-in account. Retry to continue; your unsaved changes are kept.',
      );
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
function nativeErrorEnvelope(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const item = error as Record<string, unknown>;
  return (
    typeof item.code === 'string' &&
    item.code.length > 0 &&
    typeof item.message === 'string' &&
    item.message.length > 0 &&
    isUuid(item.request_id)
  );
}
function assertResponse(
  response: Response,
  data: {
    error?: { code?: string; message?: string; details?: ApiError['details']; request_id?: string };
  } | null,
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
    nativeErrorEnvelope(data?.error),
  );
}
function assertActor(value: unknown): asserts value is Actor {
  const actor = value as Partial<Actor> | null;
  if (
    !actor ||
    typeof actor !== 'object' ||
    ![actor.id, actor.workspace_id].every((id) => typeof id === 'string' && id.length > 0) ||
    typeof actor.name !== 'string' ||
    typeof actor.email !== 'string' ||
    typeof actor.role !== 'string' ||
    !['owner', 'admin', 'member', 'viewer'].includes(actor.role) ||
    typeof actor.auth_type !== 'string' ||
    !['session', 'token'].includes(actor.auth_type) ||
    !Array.isArray(actor.scopes) ||
    !actor.scopes.every((scope) => typeof scope === 'string')
  )
    throw new ApiError(
      0,
      'INVALID_IDENTITY_RESPONSE',
      'Could not confirm the signed-in account. Retry to continue; your unsaved changes are kept.',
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
  let handoffReady = false;
  let signedOut = false;
  const loginWaiters = new Set<() => void>();
  function setBrowserIdentity(identity: string | undefined, preserveDraftDocument = false) {
    if (identityTransition) return false;
    if (identity && pinnedIdentity && identity !== pinnedIdentity) {
      activeIdentity = undefined;
      identityTransition = !preserveDraftDocument;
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
    handoffReady = false;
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
    if (path === '/auth/options') return;
    if (path === '/v1/me' && signedOut)
      throw new ApiError(401, 'SIGNED_OUT', 'This page has signed out. Sign in to continue.');
    if (identityTransition) throw path === '/v1/me' ? reloadRequired() : changed();
    if (pinnedIdentity && !activeIdentity && !publicPaths.has(path)) throw changed();
  }
  function beginLogin() {
    if (loginPending)
      throw new ApiError(409, 'SIGNIN_PENDING', 'Wait for the current sign-in attempt.');
    loginPending = true;
    handoffReady = false;
    signedOut = false;
    identityEpoch += 1;
  }
  async function read(path: string, init: RequestInit) {
    try {
      const response = await send('/api' + path, init);
      const text = await response.text();
      return { ok: true as const, response, text };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      return { ok: false as const };
    }
  }
  function retrySupersededRead(
    path: string,
    startedEpoch: number,
    isLogin: boolean,
    signal?: AbortSignal | null,
  ) {
    if (isLogin || path === '/auth/options' || startedEpoch === identityEpoch) return false;
    if (path === '/v1/me' && !identityTransition && !signal?.aborted) return true;
    throw changed();
  }
  function acceptRead(result: Awaited<ReturnType<typeof read>>, path: string) {
    if (!result.ok)
      throw new ApiError(
        0,
        'NETWORK_UNAVAILABLE',
        `Cannot reach ${('/api' + path).split(/[?#]/, 1)[0]}. Check the API process and network; your unsaved changes are kept.`,
      );
    const data = decodeResponse(result.response, result.text, ('/api' + path).split(/[?#]/, 1)[0]);
    assertResponse(result.response, data, path);
    if (path === '/v1/me') assertActor(data);
    return data;
  }
  function identityReadBlocked(path: string) {
    return path === '/v1/me' && loginPending;
  }
  async function api<T>(path: string, options: RequestInit & { json?: unknown } = {}): Promise<T> {
    assertDocument(path);
    while (identityReadBlocked(path)) await waitForLogin(options.signal);
    assertDocument(path);
    const isLogin = path === '/auth/login';
    if (isLogin) beginLogin();
    const { json, ...init } = options;
    const startedEpoch = identityEpoch;
    let keepHandoff = false;
    try {
      const result = await read(path, {
        ...init,
        credentials: 'same-origin',
        headers: requestHeaders(
          init,
          json,
          ['/v1/me', '/auth/options'].includes(path) ? undefined : activeIdentity,
        ),
        body: json !== undefined ? JSON.stringify(json) : init.body,
      });
      // A body or transport failure from an old read follows the same login barrier.
      while (identityReadBlocked(path)) await waitForLogin(init.signal);
      // No await is allowed between this epoch check and response publication.
      if (retrySupersededRead(path, startedEpoch, isLogin, init.signal))
        return api<T>(path, options);
      const data = acceptRead(result, path);
      keepHandoff = isLogin && typeof data?.sharedReturnUrl === 'string';
      handoffReady ||= keepHandoff;
      return data as T;
    } catch (error) {
      if (path === '/v1/me' && error instanceof ApiError) setBrowserIdentity(undefined);
      throw error;
    } finally {
      if (isLogin && !keepHandoff) finishLogin();
    }
  }
  function resumeSharedSignIn() {
    if (!handoffReady) return false;
    finishLogin();
    return true;
  }
  function recheckBrowserSession() {
    if (loginPending && !handoffReady) return false;
    finishLogin();
    signedOut = false;
    return true;
  }
  function completeBrowserLogout() {
    setBrowserIdentity(undefined);
    signedOut = true;
    identityEpoch += 1;
    finishLogin();
  }
  return {
    api,
    setBrowserIdentity,
    resumeSharedSignIn,
    recheckBrowserSession,
    completeBrowserLogout,
  };
}
const browserClient = createApiClient();
export const api = browserClient.api;
export const setBrowserIdentity = browserClient.setBrowserIdentity;
export const resumeSharedSignIn = browserClient.resumeSharedSignIn;
export const completeBrowserLogout = browserClient.completeBrowserLogout;
export const recheckBrowserSession = browserClient.recheckBrowserSession;
export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}
