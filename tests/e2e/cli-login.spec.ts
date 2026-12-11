import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect, type Page } from '@playwright/test';
import { login } from './session-fixture';

// `tasks-app auth login` hands the browser a loopback URL; the browser page must approve it using
// the signed-in session and land on that URL with the one-time code and the original state.
function loopbackListener() {
  const hits: URL[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/callback') hits.push(url); // a browser may also ask for /favicon.ico
    response.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
  });
  return new Promise<{ port: number; hits: URL[]; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        hits,
        close: () => server.close(),
      }),
    ),
  );
}
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const exchange = (page: Page, data: Record<string, string>) =>
  page.request.post('/api/auth/cli/token', {
    headers: { 'x-tickets-csrf': '1' },
    data,
  });

test('authorizing a terminal sign-in returns the code and state to the loopback listener', async ({
  page,
}) => {
  const listener = await loopbackListener();
  try {
    await login(page);
    const { verifier, challenge } = pkce();
    const state = randomBytes(24).toString('base64url');
    const redirectUri = `http://127.0.0.1:${listener.port}/callback`;
    await page.goto(
      '/cli/authorize?' +
        new URLSearchParams({
          redirect_uri: redirectUri,
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          name: 'e2e-laptop',
        }),
    );
    await expect(page.getByRole('heading', { name: 'Sign in tasks-app CLI' })).toBeVisible();
    await expect(page.getByText('e2e-laptop')).toBeVisible();
    await expect(page.getByText(challenge.slice(0, 6))).toBeVisible();
    const appOrigin = new URL(page.url()).origin;
    await page.getByRole('button', { name: 'Authorize' }).click();
    await expect.poll(() => listener.hits.length).toBe(1);
    const hit = listener.hits[0];
    expect(hit.pathname).toBe('/callback');
    expect(hit.searchParams.get('state')).toBe(state);
    expect(hit.searchParams.get('iss')).toBe(appOrigin);
    const token = await exchange(page, {
      grant_type: 'authorization_code',
      code: hit.searchParams.get('code')!,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    expect(token.status()).toBe(200);
    expect((await token.json()).token).toMatch(/^tkt_/);
  } finally {
    listener.close();
  }
});

test('cancelling returns access_denied and never a code', async ({ page }) => {
  const listener = await loopbackListener();
  try {
    await login(page);
    await page.goto(
      '/cli/authorize?' +
        new URLSearchParams({
          redirect_uri: `http://127.0.0.1:${listener.port}/callback`,
          state: randomBytes(24).toString('base64url'),
          code_challenge: pkce().challenge,
          code_challenge_method: 'S256',
        }),
    );
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => listener.hits.length).toBe(1);
    expect(listener.hits[0].searchParams.get('error')).toBe('access_denied');
    expect(listener.hits[0].searchParams.has('code')).toBe(false);
  } finally {
    listener.close();
  }
});

test('a link that does not return to 127.0.0.1 offers no approval', async ({ page }) => {
  await login(page);
  await page.goto(
    '/cli/authorize?' +
      new URLSearchParams({
        redirect_uri: 'https://evil.example/callback',
        state: randomBytes(24).toString('base64url'),
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
      }),
  );
  await expect(page.getByRole('alert')).toContainText('does not point back');
  await expect(page.getByRole('button', { name: 'Authorize' })).toHaveCount(0);
});

test('the device page approves the code a terminal displays, and the terminal then gets a token', async ({
  page,
}) => {
  await login(page);
  const started = await page.request.post('/api/auth/cli/device', {
    headers: { 'x-tickets-csrf': '1' },
  });
  expect(started.status()).toBe(200);
  const device = await started.json();
  await page.goto(`/cli/device?user_code=${device.user_code}`);
  // The link never pre-fills the code: the user has to type what their terminal shows.
  await expect(page.getByLabel('Code shown in your terminal')).toHaveValue('');
  await page.getByLabel('Code shown in your terminal').fill(device.user_code);
  const pending = await exchange(page, {
    grant_type: 'device_code',
    device_code: device.device_code,
  });
  expect((await pending.json()).error.code).toBe('authorization_pending');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Approve only if you started this sign-in yourself')).toBeVisible();
  await expect(page.getByText('auth login --device')).toHaveCount(0); // fallback users ran plain `auth login`
  await expect(page.getByText('valid until')).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Approval recorded. Return to your terminal')).toBeVisible();
  const done = await exchange(page, { grant_type: 'device_code', device_code: device.device_code });
  expect(done.status()).toBe(200);
});

test('signed out, the browser asks for sign-in and then continues to the approval', async ({
  page,
}) => {
  const listener = await loopbackListener();
  try {
    await page.goto(
      '/cli/authorize?' +
        new URLSearchParams({
          redirect_uri: `http://127.0.0.1:${listener.port}/callback`,
          state: randomBytes(24).toString('base64url'),
          code_challenge: pkce().challenge,
          code_challenge_method: 'S256',
        }),
    );
    await page.getByLabel('Email', { exact: true }).fill('demo@example.test');
    await page.getByLabel('Password', { exact: true }).fill('local-demo-password');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in tasks-app CLI' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/cli/authorize');
    expect(listener.hits).toHaveLength(0);
  } finally {
    listener.close();
  }
});
