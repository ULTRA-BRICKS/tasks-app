import { test, expect } from 'bun:test';
import { createApiClient } from '../../src/shared/api/client';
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
      await expect(
        client.api('/v1/issues/old', { method: 'PATCH', json: {} }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    }
    expect(client.setBrowserIdentity('second:workspace')).toBe(false);
    await expect(
      client.api('/v1/issues/old', { method: 'PATCH', json: { title: 'Queued old draft' } }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      client.api('/auth/cli/device/approve', { method: 'POST', json: { user_code: 'OLD-CODE' } }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1);
    if (!finish) throw new Error('Request did not start');
    finish(Response.json({ id: 'old-result' }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
test('a focus identity response cannot overtake password-cookie headers and the handoff body', async () => {
  let identityResponse: ((response: Response) => void) | undefined;
  let loginBody: ReadableStreamDefaultController<Uint8Array> | undefined;
  const client = createApiClient(async (path) => {
    if (path === '/api/v1/me')
      return new Promise<Response>((resolve) => {
        identityResponse = resolve;
      });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          loginBody = controller;
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  const controller = new AbortController();
  let identityDelivered = false;
  const me = client.api('/v1/me', { signal: controller.signal }).then(() => {
    identityDelivered = true;
  });
  await Promise.resolve();
  const login = client.api<{ sharedReturnUrl: string }>('/auth/login', {
    method: 'POST',
    json: { email: 'member', password: 'synthetic' },
  });
  if (!identityResponse || !loginBody) throw new Error('Fixture requests did not start');
  identityResponse(Response.json({ id: 'new-user', workspace_id: 'workspace' }));
  loginBody.enqueue(
    new TextEncoder().encode(
      JSON.stringify({ sharedReturnUrl: 'https://chat.glide.vc/glide/auth/continue' }),
    ),
  );
  loginBody.close();
  expect((await login).sharedReturnUrl).toBe('https://chat.glide.vc/glide/auth/continue');
  expect(identityDelivered).toBe(false);
  controller.abort();
  await expect(me).rejects.toMatchObject({ name: 'AbortError' });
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
    await expect(client.api('/auth/login', { method: 'POST', json: {} })).rejects.toMatchObject({
      code: challenge,
    });
    if (!finish) throw new Error('Identity read not started');
    finish(Response.json({ error: { code: 'UNAUTHORIZED', message: 'Sign in' } }, { status: 401 }));
    await expect(me).rejects.toMatchObject({ name: 'ApiError', status: 401 });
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
      const client = createApiClient(async () =>
        Response.json({ error: { code, message: 'Denied' } }, { status: 403 }),
      );
      client.setBrowserIdentity('actor:workspace');
      await expect(client.api('/v1/issues', { method: 'POST', json: {} })).rejects.toMatchObject({
        status: 403,
      });
    }
    expect(changes).toBe(1);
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
  await expect(client.api('/v1/me')).rejects.toMatchObject({
    name: 'ApiError',
    code: 'NETWORK_UNAVAILABLE',
    status: 0,
  });
  await expect(
    client.api('/v1/issues/one', { method: 'PATCH', json: { title: 'Old draft' } }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls).toBe(2);
  if (!finish) throw new Error('Pending request did not start');
  finish(Response.json({ id: 'old-result' }));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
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
  await expect(client.api('/v1/me')).rejects.toMatchObject({ name: 'AbortError' });
  await expect(client.api('/v1/issues/one', { method: 'PATCH', json: {} })).resolves.toEqual({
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
    await expect(client.api('/v1/me')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'ACCOUNT_RELOAD_REQUIRED',
    });
  await expect(client.api('/v1/issues/one', { method: 'PATCH', json: {} })).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(calls).toBe(0);
});
