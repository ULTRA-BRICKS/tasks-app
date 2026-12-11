import { rawBody } from '../../packages/server/http.mjs';
import { rejection } from './rejection.mjs';
import { test, expect } from 'bun:test';
import {
  assertCreateResult,
  creationFailureOutcome,
  creationOutcomeMessage,
  resumedCreationOutcome,
  ApiError,
  isCreateValidationError,
  createApiClient,
} from '../../src/shared/api/client';
for (const losesIdentity of [false, true])
  test(`old queued work cannot adopt a new actor${losesIdentity ? ' after 401/403' : ''}`, async () => {
    let finish: ((response: Response) => void) | undefined;
    let sentHeaders: Headers | undefined;
    let calls = 0;
    const client = createApiClient(async (_url, init) => {
      calls++;
      sentHeaders = new Headers(init.headers);
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    client.setBrowserIdentity('first:workspace');
    const pending = client.api('/v1/issues', {
      method: 'POST',
      json: { title: 'Old account action' },
    });
    expect(sentHeaders?.get('x-tickets-actor')).toBe('first:workspace');
    if (losesIdentity) {
      client.setBrowserIdentity(undefined);
      expect(
        await rejection(client.api('/v1/issues/old', { method: 'PATCH', json: {} })),
      ).toMatchObject({ name: 'AbortError' });
    }
    expect(client.setBrowserIdentity('second:workspace')).toBe(false);
    expect(
      await rejection(
        client.api('/v1/issues/old', { method: 'PATCH', json: { title: 'Queued old draft' } }),
      ),
    ).toMatchObject({ name: 'AbortError' });
    expect(
      await rejection(
        client.api('/auth/cli/device/approve', { method: 'POST', json: { user_code: 'OLD-CODE' } }),
      ),
    ).toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1);
    if (!finish) throw new Error('Request did not start');
    finish(Response.json({ id: 'old-result' }));
    expect(await rejection(pending)).toMatchObject({ name: 'AbortError' });
  });
test('a focus read waits for the password body and an explicit continuation retry refreshes the handoff', async () => {
  let identityResponse: ((response: Response) => void) | undefined;
  let loginBody: ReadableStreamDefaultController<Uint8Array> | undefined;
  let started: (() => void) | undefined;
  const identityStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let reads = 0;
  const client = createApiClient(async (path) => {
    if (path === '/api/v1/me') {
      if (++reads > 1)
        return Response.json(
          {
            error: {
              code: 'GLIDE_HANDOFF_REQUIRED',
              message: 'Continue with a fresh handoff',
              details: { continuation_url: 'https://chat.glide.vc/glide/auth/continue' },
            },
          },
          { status: 409 },
        );
      return new Promise<Response>((resolve) => {
        identityResponse = resolve;
        started?.();
      });
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          loginBody = controller;
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  let identityDelivered = false;
  const me = client.api('/v1/me').then(() => {
    identityDelivered = true;
  });
  await identityStarted;
  const login = client.api<{ sharedReturnUrl: string }>('/auth/login', {
    method: 'POST',
    json: { email: 'member', password: 'synthetic' },
  });
  if (!identityResponse || !loginBody) throw new Error('Fixture requests did not start');
  expect(client.resumeSharedSignIn()).toBe(false);
  identityResponse(Response.json({ id: 'new-user', workspace_id: 'workspace' }));
  loginBody.enqueue(
    new TextEncoder().encode(
      JSON.stringify({ sharedReturnUrl: 'https://chat.glide.vc/glide/auth/continue' }),
    ),
  );
  loginBody.close();
  expect((await login).sharedReturnUrl).toBe('https://chat.glide.vc/glide/auth/continue');
  expect(identityDelivered).toBe(false);
  expect(reads).toBe(1);
  expect(client.resumeSharedSignIn()).toBe(true);
  expect(await rejection(me)).toMatchObject({ code: 'GLIDE_HANDOFF_REQUIRED' });
  expect(reads).toBe(2);
});

for (const challenge of ['GLIDE_MFA_REQUIRED', 'GLIDE_MFA_REJECTED'])
  test(`a superseded focus read retries without replacing the ${challenge} form`, async () => {
    let finish: ((response: Response) => void) | undefined;
    let reads = 0;
    const client = createApiClient(async (path) => {
      if (path === '/api/auth/login')
        return Response.json(
          { error: { code: challenge, message: 'Enter a code' } },
          { status: 401 },
        );
      if (++reads === 1)
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return Response.json(
        { error: { code: 'UNAUTHORIZED', message: 'Sign in' } },
        { status: 401 },
      );
    });
    const me = client.api('/v1/me');
    await Promise.resolve();
    expect(await rejection(client.api('/auth/login', { method: 'POST', json: {} }))).toMatchObject({
      code: challenge,
    });
    if (!finish) throw new Error('Identity read not started');
    finish(Response.json({ error: { code: 'UNAUTHORIZED', message: 'Sign in' } }, { status: 401 }));
    expect(await rejection(me)).toMatchObject({ name: 'ApiError', status: 401 });
    expect(reads).toBe(2);
  });

test('membership denial revalidates identity without treating ordinary permission errors as sign-out', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let changes = 0;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      dispatchEvent(event: Event) {
        if (event.type === 'tasks:account-changed') changes++;
        return true;
      },
    },
  });
  try {
    for (const code of ['GLIDE_NOT_A_MEMBER', 'FORBIDDEN']) {
      const before = changes;
      const client = createApiClient(async () =>
        Response.json({ error: { code, message: 'Denied' } }, { status: 403 }),
      );
      client.setBrowserIdentity('actor:workspace');
      expect(await rejection(client.api('/v1/issues', { method: 'POST', json: {} }))).toMatchObject(
        {
          status: 403,
        },
      );
      expect(changes - before).toBe(code === 'GLIDE_NOT_A_MEMBER' ? 1 : 0);
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('a broken identity body freezes old writes and discards an already pending result', async () => {
  let finish: ((response: Response) => void) | undefined;
  let calls = 0;
  const client = createApiClient(async (path) => {
    calls++;
    if (path === '/api/v1/me')
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('Connection closed after headers'));
          },
        }),
      );
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  });
  client.setBrowserIdentity('first:workspace');
  const pending = client.api('/v1/issues/one');
  expect(await rejection(client.api('/v1/me'))).toMatchObject({
    name: 'ApiError',
    code: 'NETWORK_UNAVAILABLE',
    status: 0,
  });
  expect(
    await rejection(
      client.api('/v1/issues/one', { method: 'PATCH', json: { title: 'Old draft' } }),
    ),
  ).toMatchObject({ name: 'AbortError' });
  expect(calls).toBe(2);
  if (!finish) throw new Error('Pending request did not start');
  finish(Response.json({ id: 'old-result' }));
  expect(await rejection(pending)).toMatchObject({ name: 'AbortError' });
  expect(client.setBrowserIdentity('first:workspace')).toBe(true);
});

test('intentional identity-read cancellation remains an abort without freezing the document', async () => {
  const client = createApiClient(async (path) => {
    if (path === '/api/v1/me')
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new DOMException('Cancelled', 'AbortError'));
          },
        }),
      );
    return Response.json({ ok: true });
  });
  client.setBrowserIdentity('first:workspace');
  expect(await rejection(client.api('/v1/me'))).toMatchObject({ name: 'AbortError' });
  expect(
    await client.api<{ ok: boolean }>('/v1/issues/one', { method: 'PATCH', json: {} }),
  ).toEqual({
    ok: true,
  });
});

test('a cancelled account reload remains a visible retryable boundary for every identity read', async () => {
  let calls = 0;
  const client = createApiClient(async () => {
    calls++;
    return Response.json({});
  });
  client.setBrowserIdentity('first:workspace');
  expect(client.setBrowserIdentity('second:workspace')).toBe(false);
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await rejection(client.api('/v1/me'))).toMatchObject({
      name: 'ApiError',
      code: 'ACCOUNT_RELOAD_REQUIRED',
    });
  expect(
    await rejection(client.api('/v1/issues/one', { method: 'PATCH', json: {} })),
  ).toMatchObject({
    name: 'AbortError',
  });
  expect(calls).toBe(0);
});

const validActor = {
  id: 'first',
  workspace_id: 'workspace',
  name: 'First',
  email: 'first@example.test',
  role: 'member',
  auth_type: 'session',
  scopes: [],
};
for (const body of [
  '',
  'null',
  '{}',
  '[]',
  '{broken json',
  JSON.stringify({ id: 'first', workspace_id: '' }),
  JSON.stringify({ ...validActor, role: ['member'] }),
  JSON.stringify({ ...validActor, auth_type: ['session'] }),
  JSON.stringify({ ...validActor, role: { toString: null } }),
])
  test(`invalid successful identity response ${JSON.stringify(body)} freezes old writes`, async () => {
    let writes = 0;
    const client = createApiClient(async (path) => {
      if (path === '/api/v1/me')
        return new Response(body, { headers: { 'content-type': 'application/json' } });
      writes++;
      return Response.json({ ok: true });
    });
    client.setBrowserIdentity('first:workspace');
    expect(await rejection(client.api('/v1/me'))).toMatchObject({
      code: 'INVALID_IDENTITY_RESPONSE',
      status: 0,
    });
    expect(
      await rejection(client.api('/v1/issues/one', { method: 'PATCH', json: {} })),
    ).toMatchObject({ name: 'AbortError' });
    expect(writes).toBe(0);
  });

for (const challenge of ['GLIDE_MFA_REQUIRED', 'GLIDE_MFA_REJECTED'])
  test(`a superseded transport failure retries after ${challenge}`, async () => {
    let rejectRead: ((error: Error) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let reads = 0;
    const client = createApiClient(async (path) => {
      if (path === '/api/auth/login')
        return Response.json(
          { error: { code: challenge, message: 'Enter a code' } },
          { status: 401 },
        );
      if (++reads === 1)
        return new Promise<Response>((_resolve, reject) => {
          rejectRead = reject;
          signalStarted?.();
        });
      return Response.json(
        { error: { code: 'UNAUTHORIZED', message: 'Sign in' } },
        { status: 401 },
      );
    });
    const me = client.api('/v1/me');
    await started;
    expect(await rejection(client.api('/auth/login', { method: 'POST', json: {} }))).toMatchObject({
      code: challenge,
    });
    if (!rejectRead) throw new Error('Read did not start');
    rejectRead(new TypeError('Connection closed'));
    expect(await rejection(me)).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
    expect(reads).toBe(2);
  });

test('public sign-in options survive a login epoch change', async () => {
  let finish: ((response: Response) => void) | undefined;
  const client = createApiClient(async (path) => {
    if (path === '/api/auth/options')
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return Response.json(
      { error: { code: 'GLIDE_MFA_REQUIRED', message: 'Enter a code' } },
      { status: 401 },
    );
  });
  const options = client.api('/auth/options');
  expect(await rejection(client.api('/auth/login', { method: 'POST', json: {} }))).toMatchObject({
    code: 'GLIDE_MFA_REQUIRED',
  });
  if (!finish) throw new Error('Options read did not start');
  finish(Response.json({ sharedSignIn: true }));
  expect(await options).toEqual({ sharedSignIn: true });
});

test('confirmed logout freezes queued writes and keeps this document signed out after cancelled navigation', async () => {
  let calls = 0;
  const client = createApiClient(async () => {
    calls++;
    return Response.json({ ok: true });
  });
  client.setBrowserIdentity('first:workspace');
  client.completeBrowserLogout();
  expect(await rejection(client.api('/v1/me'))).toMatchObject({ code: 'SIGNED_OUT', status: 401 });
  expect(
    await rejection(client.api('/v1/issues/one', { method: 'PATCH', json: {} })),
  ).toMatchObject({ name: 'AbortError' });
  expect(calls).toBe(0);
});

test('the final epoch boundary has no asynchronous gap before accepting a response', async () => {
  let frozen = false,
    acceptedAfterFreeze = false;
  const response = Response.json({ ok: true });
  Object.defineProperty(response, 'ok', {
    get() {
      acceptedAfterFreeze ||= frozen;
      return true;
    },
  });
  const client = createApiClient(async () => response);
  client.setBrowserIdentity('first:workspace');
  const pending = client.api('/v1/issues/one');
  // Interleave exactly after the response body settles and before an extra awaited helper returns.
  queueMicrotask(() =>
    queueMicrotask(() =>
      queueMicrotask(() => {
        frozen = true;
        client.setBrowserIdentity(undefined);
      }),
    ),
  );
  await pending.catch((error: unknown) => {
    expect(error).toMatchObject({ name: 'AbortError' });
  });
  expect(frozen).toBe(true);
  expect(acceptedAfterFreeze).toBe(false);
});

test('identity and password requests started in one turn cannot accept an old-cookie response', async () => {
  let reads = 0;
  const client = createApiClient(async (path) => {
    if (path === '/api/auth/login')
      return Response.json({ sharedReturnUrl: 'https://chat.glide.vc/glide/auth/continue' });
    if (++reads === 1) return Response.json(validActor);
    return Response.json(
      { error: { code: 'GLIDE_HANDOFF_REQUIRED', message: 'Fresh continuation required' } },
      { status: 409 },
    );
  });
  const oldRead = rejection(client.api('/v1/me'));
  const login = client.api('/auth/login', { method: 'POST', json: {} });
  await login;
  expect(reads).toBe(1);
  expect(client.resumeSharedSignIn()).toBe(true);
  expect(await oldRead).toMatchObject({ status: 409, code: 'GLIDE_HANDOFF_REQUIRED' });
  expect(reads).toBe(2);
});

test('a memory-only document can recheck its original account without adopting another account', async () => {
  const headers: string[] = [];
  const client = createApiClient(async (_path, init) => {
    headers.push(new Headers(init.headers).get('x-tickets-actor') ?? '');
    return Response.json(validActor);
  });
  expect(client.setBrowserIdentity('first:workspace')).toBe(true);
  client.completeBrowserLogout();
  expect(await rejection(client.api('/v1/me'))).toMatchObject({ code: 'SIGNED_OUT' });
  expect(client.recheckBrowserSession()).toBe(true);
  await client.api('/v1/me');
  expect(client.setBrowserIdentity('second:workspace', true)).toBe(false);
  expect(
    await rejection(client.api('/v1/issues/one', { method: 'PATCH', json: {} })),
  ).toMatchObject({ name: 'AbortError' });
  expect(client.recheckBrowserSession()).toBe(true);
  await client.api('/v1/me');
  expect(client.setBrowserIdentity('first:workspace', true)).toBe(true);
  await client.api('/v1/issues/one', { method: 'PATCH', json: {} });
  expect(headers).toEqual(['', '', 'first:workspace']);
});

test('only recognized complete native creation validation releases a frozen attempt', () => {
  for (const status of [400, 422])
    for (const code of ['INVALID_RESPONSE', 'HTTP_ERROR', 'FORBIDDEN'])
      expect(
        isCreateValidationError(new ApiError(status, code, 'Unconfirmed result', undefined, true)),
      ).toBe(false);
  for (const [status, code] of [
    [400, 'INVALID_JSON'],
    [422, 'VALIDATION_ERROR'],
    [422, 'INVALID_TEAM'],
    [422, 'INVALID_REFERENCE'],
    [413, 'BODY_TOO_LARGE'],
  ] as const) {
    expect(
      isCreateValidationError(new ApiError(status, code, 'Native rejection', undefined, true)),
    ).toBe(true);
    expect(isCreateValidationError(new ApiError(status, code, 'Unconfirmed response'))).toBe(false);
  }
  expect(
    isCreateValidationError(new ApiError(403, 'VALIDATION_ERROR', 'Wrong status', undefined, true)),
  ).toBe(false);
});

test('an incomplete or malformed native rejection envelope cannot release the request', async () => {
  for (const [status, code] of [
    [422, 'INVALID_REFERENCE'],
    [413, 'BODY_TOO_LARGE'],
  ] as const) {
    const complete = { code, message: 'Native validation result', request_id: crypto.randomUUID() };
    for (const error of [
      { code },
      { code, message: complete.message },
      { ...complete, message: '' },
      { ...complete, request_id: 'not-a-request-id' },
      complete,
    ]) {
      const client = createApiClient(async () => Response.json({ error }, { status }));
      const failure = await rejection(client.api('/auth/login', { method: 'POST', json: {} }));
      expect(isCreateValidationError(failure)).toBe(error === complete);
    }
  }
});

test('native create success must identify a usable object before its retry key is acknowledged', () => {
  for (const result of [
    null,
    {},
    [],
    { id: 'not-an-object-id', version: 1, title: 'Task' },
    { id: '12345678-1234-1234-9234-123456789012', version: 1 },
    { id: '12345678-1234-9234-9234-123456789012', version: 1, title: 'Invalid version' },
    { id: '12345678-1234-1234-1234-123456789012', version: 1, title: 'Invalid variant' },
  ]) {
    expect(() => assertCreateResult(result, 'title')).toThrow('Creation could not be confirmed');
  }
  expect(() =>
    assertCreateResult(
      { id: '12345678-1234-1234-9234-123456789012', version: 1, title: 'Created task' },
      'title',
    ),
  ).not.toThrow();
});

test('the native body reader emits the exact oversized-create envelope', async () => {
  const failure = await rejection(
    rawBody(
      new Request('http://localhost/synthetic', { method: 'POST', body: '界'.repeat(350000) }),
    ),
  );
  expect(failure).toMatchObject({ status: 413, code: 'BODY_TOO_LARGE' });
});

test('creation recovery distinguishes a blocked first send from an unresolved earlier send', () => {
  const storage = new ApiError(
    0,
    'CREATE_STORAGE_UNAVAILABLE',
    'Display wording is not a state discriminator',
  );
  expect(creationFailureOutcome(storage, false)).toBe('not-sent');
  expect(creationFailureOutcome(storage, true)).toBe('retry-not-sent');
  expect(creationOutcomeMessage('retry-not-sent')).toContain('Creation may already have succeeded');
  expect(creationOutcomeMessage('sending')).not.toContain('Retry sends');
  expect(resumedCreationOutcome('sending', false)).toBe('unconfirmed');
  expect(resumedCreationOutcome('sending', true)).toBe('sending');
});
