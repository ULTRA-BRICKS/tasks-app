import { login } from './session-fixture';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';

// API interception is intentional here; real installed workers have separate upgrade gates.
test.use({ serviceWorkers: 'block' });
const continuationServers = new Set<Server>();
test.afterEach(() => {
  for (const server of continuationServers) {
    server.closeAllConnections();
    server.close();
  }
  continuationServers.clear();
});
type ContinuationEvidence = {
  interruptFirst: boolean;
  responses: { status: number; path: string; returnTo: string }[];
};
async function localContinuation(
  returnTo: string,
  accepted: () => void,
  evidence?: ContinuationEvidence,
) {
  const target = new URL(returnTo);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (
      url.pathname !== '/glide/auth/continue' ||
      url.searchParams.get('app') !== 'tasks' ||
      url.searchParams.get('path') !== target.pathname + target.search + target.hash
    ) {
      response.writeHead(400);
      response.end('Unexpected synthetic continuation');
      return;
    }
    // HTML navigation with 204 retains the original active Document. Only a later valid
    // continuation marks readiness and performs the real redirect.
    const status = evidence?.interruptFirst && evidence.responses.length === 0 ? 204 : 302;
    evidence?.responses.push({ status, path: url.pathname + url.search, returnTo });
    if (status === 204) {
      response.writeHead(204, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    accepted();
    response.writeHead(302, { location: returnTo, 'cache-control': 'no-store' });
    response.end();
  });
  continuationServers.add(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing synthetic continuation address');
  return 'http://127.0.0.1:' + address.port + '/glide/auth/continue';
}
async function servedBuild(page: Page) {
  if (process.env.E2E_BUILT_ASSETS !== '1') return { mode: 'development' };
  const actual = await (await page.request.get('/')).text();
  const expected = await readFile('dist/index.html', 'utf8');
  expect(actual).toBe(expected);
  expect(actual).not.toContain('/@vite/client');
  const scripts = await page
    .locator('script[src]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('src')));
  expect(scripts.some((src) => src?.startsWith('/assets/'))).toBe(true);
  expect(scripts.some((src) => src?.includes('/src/') || src?.includes('/@vite/'))).toBe(false);
  return { mode: 'dist', indexSha256: createHash('sha256').update(actual).digest('hex'), scripts };
}

const phase = process.env.GLIDE_SIGNIN_EVIDENCE_PHASE === 'before' ? 'before' : 'after';
const destination = '/tasks/shared-signin-fixture?view=board';
const options = {
  sharedSignIn: true,
  passwordReset: false,
  slackSignIn: true, // Prove retirement even when an old options payload still advertises Slack.
  sharedReturnUrl: 'https://chat.glide.vc/glide/auth/continue',
  conlocaSignInUrl: 'https://chat.glide.vc/glide/auth/conloca',
  recoveryUrl: 'https://chat.glide.vc/reset_password',
};
const anonymous = (page: Page) =>
  page.route('**/api/v1/me', (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: 'Sign in required' } },
    }),
  );
async function delayIdentityRead(page: Page) {
  let release: (() => void) | undefined, observed: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen = new Promise<void>((resolve) => {
    observed = resolve;
  });
  let first = true;
  await page.route('**/api/v1/me', async (route) => {
    if (first) {
      first = false;
      observed?.();
      await pending;
    }
    await route.fulfill({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: 'Sign in required' } },
    });
  });
  await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
  await seen;
  return () => release?.();
}

async function revalidateOnVisibility(page: Page, path: string) {
  const response = page.waitForResponse(
    (result) => result.request().method() === 'GET' && new URL(result.url()).pathname === path,
  );
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  return response;
}

async function evidence(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`glide-signin-${phase}-${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await info.attach(`Shared sign-in ${phase}: ${name}`, { path, contentType: 'image/png' });
  await writeFile(
    info.outputPath('glide-signin-provenance.json'),
    JSON.stringify(
      {
        phase,
        servedBuild: await servedBuild(page),
        source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        browser: info.project.name,
        test: info.title,
        viewport: page.viewportSize(),
        fixture: 'Synthetic auth responses; no provider credentials or live users',
      },
      null,
      2,
    ),
  );
}
for (const width of [320, 390, 1440]) {
  test(`shared sign-in ${phase} is readable at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await anonymous(page);
    await page.route('**/api/auth/options', (route) => route.fulfill({ json: options }));
    await page.goto(destination);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    if (phase === 'after') {
      const entry = page.getByRole('link', { name: 'Continue with Conloca', exact: true });
      await expect(entry).toBeVisible();
      const href = await entry.getAttribute('href');
      if (!href) throw new Error('Conloca link has no destination');
      const url = new URL(href);
      expect(url.origin + url.pathname).toBe(options.conlocaSignInUrl);
      expect(url.searchParams.get('app')).toBe('tasks');
      expect(url.searchParams.get('path')).toBe(destination);
      await expect(page.getByLabel('Email or username', { exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Continue with Slack' })).toHaveCount(0);
    } else {
      await expect(page.getByRole('link', { name: 'Continue with Slack' })).toBeVisible();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await evidence(page, info, String(width));
    if (phase === 'after') {
      await page.route('https://chat.glide.vc/glide/auth/conloca?**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<h1>Conloca entry fixture</h1>' }),
      );
      await page.getByRole('link', { name: 'Continue with Conloca', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Conloca entry fixture' })).toBeVisible();
      const activated = new URL(page.url());
      expect(activated.origin + activated.pathname).toBe(options.conlocaSignInUrl);
      expect(activated.searchParams.get('app')).toBe('tasks');
      expect(activated.searchParams.get('path')).toBe(destination);
    }
  });
}

test('native MFA retries and credential changes preserve the continuation destination', async ({
  page,
}, info) => {
  test.skip(phase === 'before', 'MFA is part of shared sign-in');
  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 844 });
  await anonymous(page);
  let optionsUnavailable = false;
  await page.route('**/api/auth/options', (route) =>
    optionsUnavailable
      ? route.fulfill({
          status: 503,
          json: { error: { code: 'OPTIONS_UNAVAILABLE', message: 'Try again.' } },
        })
      : route.fulfill({ json: options }),
  );
  await page.route('**/api/auth/login', (route) => {
    const input = route.request().postDataJSON();
    if (input.mfa_token === '123456')
      return route.fulfill({ json: { sharedReturnUrl: options.sharedReturnUrl } });
    return route.fulfill({
      status: 401,
      json: {
        error: {
          code: input.mfa_token ? 'GLIDE_MFA_REJECTED' : 'GLIDE_MFA_REQUIRED',
          message: input.mfa_token
            ? 'That code was not accepted. Enter a new code from your authenticator.'
            : 'Enter the authentication code from your authenticator.',
        },
      },
    });
  });
  await page.route('https://chat.glide.vc/glide/auth/continue?**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<h1>Continuation fixture</h1>' }),
  );
  await page.goto(destination);
  await page.getByLabel('Email or username', { exact: true }).fill('fixture-member');
  await page.getByLabel('Password', { exact: true }).fill('synthetic-only');
  const releaseFirstFocus = await delayIdentityRead(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByLabel('Authentication code', { exact: true })).toBeFocused();
  releaseFirstFocus();
  await expect(page.getByLabel('Email or username', { exact: true })).toHaveValue('fixture-member');
  await evidence(page, info, 'mfa');
  await page.getByLabel('Authentication code', { exact: true }).fill('000000');
  optionsUnavailable = true;
  await page.clock.fastForward(16000);
  await revalidateOnVisibility(page, '/api/auth/options');
  await expect(
    page.getByText('Could not refresh sign-in options.', { exact: false }),
  ).toBeVisible();
  await expect(page.getByLabel('Email or username', { exact: true })).toHaveValue('fixture-member');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('synthetic-only');
  await expect(page.getByLabel('Authentication code', { exact: true })).toHaveValue('000000');
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  optionsUnavailable = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
  const releaseRetryFocus = await delayIdentityRead(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  releaseRetryFocus();
  await expect(
    page.getByText('That code was not accepted. Enter a new code from your authenticator.'),
  ).toBeVisible();
  await expect(page.getByLabel('Authentication code', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Authentication code', { exact: true })).toBeFocused();
  await page.getByLabel('Email or username', { exact: true }).fill('another-fixture-member');
  await expect(page.getByLabel('Authentication code', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Authentication code', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Continuation fixture' })).toBeVisible();
  const continuation = new URL(page.url());
  expect(continuation.origin + continuation.pathname).toBe(options.sharedReturnUrl);
  expect(continuation.searchParams.get('app')).toBe('tasks');
  expect(continuation.searchParams.get('path')).toBe(destination);
});

test('an unmapped Glide account can retry failed sign-out and return to sign-in', async ({
  page,
}, info) => {
  test.skip(phase === 'before', 'Shared access recovery is new');
  await page.setViewportSize({ width: 390, height: 844 });
  let signedOut = false,
    attempts = 0;
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({
      status: signedOut ? 401 : 403,
      json: {
        error: {
          code: signedOut ? 'UNAUTHORIZED' : 'GLIDE_NOT_A_MEMBER',
          message: 'Ask a workspace owner for Tasks access.',
          details: {
            glide_logout_proof: 'synthetic-denied-proof',
            glide_account: { id: 'denied-a', label: 'fixture-member' },
          },
        },
      },
    }),
  );
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: options }));
  await page.route('**/api/auth/logout', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-tickets-csrf']).toBe('1');
    expect(route.request().postDataJSON()).toEqual({ logout_proof: 'synthetic-denied-proof' });
    if (++attempts === 1)
      return route.fulfill({
        status: 503,
        json: {
          error: {
            code: 'GLIDE_AUTH_UNAVAILABLE',
            message: 'Could not confirm sign-out. Try again.',
          },
        },
      });
    signedOut = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(destination);
  await expect(
    page.getByRole('heading', { name: 'This Glide account does not have Tasks access' }),
  ).toBeVisible();
  await evidence(page, info, 'access-denied');
  await page.getByRole('button', { name: 'Sign out fixture-member' }).click();
  await expect(page.getByText('Could not confirm sign-out. Try again.')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out fixture-member' }).click();
  await expect(page.getByRole('link', { name: 'Continue with Conloca' })).toBeVisible();
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(destination);
});

test('a pending password attempt locks credentials and other sign-in routes', async ({ page }) => {
  test.skip(phase === 'before', 'Shared pending sign-in ownership is new');
  await anonymous(page);
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: options }));
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/auth/login', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      email: 'fixture-member',
      password: 'synthetic-only',
    });
    await pending;
    await route.fulfill({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: 'Sign-in failed. Try again.' } },
    });
  });
  await page.goto(destination);
  await page.getByLabel('Email or username', { exact: true }).fill('fixture-member');
  await page.getByLabel('Password', { exact: true }).fill('synthetic-only');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByLabel('Email or username', { exact: true })).toBeDisabled();
  await expect(page.getByLabel('Password', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Signing in…', exact: true })).toBeDisabled();
  await expect(page.locator('a').filter({ hasText: 'Continue with Conloca' })).not.toHaveAttribute(
    'href',
  );
  await expect(page.locator('a').filter({ hasText: 'Forgot Glide password?' })).not.toHaveAttribute(
    'href',
  );
  release?.();
  await expect(page.getByText('Sign-in failed. Try again.')).toBeVisible();
  await expect(page.getByLabel('Email or username', { exact: true })).toBeEnabled();
  await expect(
    page.getByRole('link', { name: 'Continue with Conloca', exact: true }),
  ).toBeVisible();
});

test('password submission waits for the sign-in mode', async ({ page }) => {
  test.skip(phase === 'before', 'Shared options gate is new');
  await anonymous(page);
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/auth/options', async (route) => {
    await ready;
    await route.fulfill({ json: options });
  });
  await page.goto(destination);
  await expect(page.getByText('Loading sign-in options')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
  release?.();
  await expect(page.getByLabel('Email or username', { exact: true })).toBeVisible();
});

test('temporary authority and task failures preserve the comment, portal safety and keyboard recovery', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Shared live-session outage recovery is new');
  await page.clock.install();
  await login(page);
  const requested = page.waitForRequest(
    (request) =>
      request.method() === 'GET' &&
      /\/api\/v1\/issues\/[^/]+$/.test(new URL(request.url()).pathname),
  );
  await page.getByTestId('issue-row').first().click();
  const issuePath = new URL((await requested).url()).pathname;
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  const retainedComment = page.locator('textarea[aria-label="Comment"]');
  const draft = 'An unsent comment kept through a temporary sign-in outage.';
  await expect(comment).toBeVisible();
  await comment.fill(draft);
  const taskUrl = page.url();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog', { name: 'Command menu', exact: true })).toBeVisible();
  let unavailable = true,
    issueFailures = 0;
  const failure = {
    status: 503,
    json: {
      error: {
        code: 'GLIDE_AUTH_UNAVAILABLE',
        message: 'Shared sign-in is unavailable. Try again.',
      },
    },
  };
  await page.route('**/api/v1/me', (route) =>
    unavailable ? route.fulfill(failure) : route.continue(),
  );
  await page.route('**' + issuePath, (route) => {
    if (!unavailable) return route.continue();
    issueFailures++;
    return route.fulfill(failure);
  });
  await page.clock.fastForward(16000);
  await revalidateOnVisibility(page, '/api/v1/me');
  await expect(
    page.getByRole('heading', { name: 'Could not confirm your Glide session' }),
  ).toBeVisible();
  await expect.poll(() => issueFailures).toBeGreaterThan(0);
  await expect(retainedComment).toHaveValue(draft);
  expect(await retainedComment.evaluate((element) => Boolean(element.closest('[inert]')))).toBe(
    true,
  );
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+k');
  expect(page.url()).toBe(taskUrl);
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeFocused();
  unavailable = false;
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { name: 'Could not confirm your Glide session' }),
  ).toHaveCount(0);
  await expect(retainedComment).toHaveValue(draft);
  // A normal same-account document navigation must preserve the scoped comment too.
  await page.reload();
  await expect(comment).toBeVisible();
  await expect(comment).toHaveValue(draft);
  await expect(comment).toBeEditable();
});

test('an interrupted handoff exposes a continuation action and preserves the scoped comment', async ({
  page,
  browserName,
}) => {
  test.skip(phase === 'before', 'Resumable shared handoff is new');
  await login(page);
  await page.getByTestId('issue-row').first().click();
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  await comment.fill('Comment kept through an interrupted shared-session continuation.');
  const destinationUrl = page.url();
  const navigation: ContinuationEvidence = {
    interruptFirst: browserName === 'webkit',
    responses: [],
  };
  test.info().annotations.push({
    type: 'navigation-proof',
    description: navigation.interruptFirst
      ? 'HTTP 204 retains the active document; retry performs HTTP 302'
      : 'Observed native beforeunload Stay, then Leave',
  });
  const marker = await page.evaluate(() => {
    const state = window as unknown as { handoffDocument: string };
    state.handoffDocument = crypto.randomUUID();
    return state.handoffDocument;
  });
  const draftRevision = await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find(
      (name) => name.startsWith('input-draft:') && name.includes(':comment:'),
    )!;
    return {
      key,
      version: (JSON.parse(sessionStorage.getItem(key)!) as { valueVersion: string }).valueVersion,
    };
  });
  let ready = false,
    decisions = 0;
  const continuation = await localContinuation(
    destinationUrl,
    () => {
      ready = true;
    },
    navigation,
  );
  await page.route('**/api/v1/me', (route) =>
    ready
      ? route.continue()
      : route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'GLIDE_HANDOFF_REQUIRED',
              message: 'Finishing shared Glide sign-in.',
              details: { continuation_url: continuation },
            },
          },
        }),
  );

  if (!navigation.interruptFirst) {
    await page.evaluate(() =>
      window.addEventListener('beforeunload', (event) => {
        event.preventDefault();
        event.returnValue = 'Leave?';
      }),
    );
    page.on('dialog', async (dialog) => {
      if (++decisions === 1) await dialog.dismiss();
      else await dialog.accept();
    });
  }
  await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
  if (navigation.interruptFirst)
    await expect.poll(() => navigation.responses.map((row) => row.status)).toEqual([204]);
  else await expect.poll(() => decisions).toBe(1);
  expect(page.url()).toBe(destinationUrl);
  expect(
    await page.evaluate(() => (window as unknown as { handoffDocument: string }).handoffDocument),
  ).toBe(marker);
  await expect(
    page.getByRole('heading', { name: 'Finish shared Glide sign-in', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Continue shared sign-in', exact: true }).click();
  await expect(comment).toBeVisible();
  await expect(comment).toHaveValue(
    'Comment kept through an interrupted shared-session continuation.',
  );
  expect(page.url()).toBe(destinationUrl);
  expect(
    await page.evaluate(
      (key) => (JSON.parse(sessionStorage.getItem(key)!) as { valueVersion: string }).valueVersion,
      draftRevision.key,
    ),
  ).toBe(draftRevision.version);
  if (navigation.interruptFirst)
    expect(navigation.responses.map((row) => row.status)).toEqual([204, 302]);
  else expect(decisions).toBeGreaterThanOrEqual(2);
  expect(navigation.responses.at(-1)?.returnTo).toBe(destinationUrl);
});

test('a different denied account requires a fresh named sign-out decision', async ({ page }) => {
  test.skip(phase === 'before', 'Shared denied-account review is new');
  let account = { id: 'account-a', label: 'fixture-a' },
    unavailable = false;
  await page.route('**/api/v1/me', (route) =>
    unavailable
      ? route.fulfill({
          status: 503,
          json: { error: { code: 'GLIDE_AUTH_UNAVAILABLE', message: 'Try again.' } },
        })
      : route.fulfill({
          status: 403,
          json: {
            error: {
              code: 'GLIDE_NOT_A_MEMBER',
              message: 'Ask a workspace owner.',
              details: { glide_logout_proof: 'proof-' + account.id, glide_account: account },
            },
          },
        }),
  );
  await page.goto(destination);
  await expect(page.getByRole('button', { name: 'Sign out fixture-a', exact: true })).toBeEnabled();
  unavailable = true;
  await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
  await expect(
    page.getByRole('heading', { name: 'Could not confirm your Glide session' }),
  ).toBeVisible();
  account = { id: 'account-b', label: 'fixture-b' };
  unavailable = false;
  await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
  await expect(
    page.getByRole('button', { name: 'Sign out fixture-b', exact: true }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Review current Glide account', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign out fixture-b', exact: true })).toBeEnabled();
});

test('core shared sign-in stays available while Conloca is not configured', async ({
  page,
}, info) => {
  test.skip(phase === 'before', 'Shared core capability gate is new');
  await page.setViewportSize({ width: 320, height: 844 });
  await anonymous(page);
  await page.route('**/api/auth/options', (route) =>
    route.fulfill({
      json: {
        sharedSignIn: true,
        passwordReset: false,
        sharedReturnUrl: options.sharedReturnUrl,
        recoveryUrl: options.recoveryUrl,
      },
    }),
  );
  await page.goto(destination);
  await expect(page.getByLabel('Email or username', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
  await expect(page.getByRole('link', { name: 'Continue with Conloca', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Continue with Slack', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await evidence(page, info, 'core-provider-disabled');
});

async function openFirstTask(page: Page) {
  const requested = page.waitForRequest(
    (request) =>
      request.method() === 'GET' &&
      /\/api\/v1\/issues\/[^/]+$/.test(new URL(request.url()).pathname),
  );
  await page.getByTestId('issue-row').first().click();
  return new URL((await requested).url()).pathname;
}
const outage = {
  status: 503,
  json: {
    error: { code: 'GLIDE_AUTH_UNAVAILABLE', message: 'Shared sign-in is unavailable. Try again.' },
  },
};

test('an interrupted password-success navigation can finish with a fresh handoff without resubmitting credentials', async ({
  page,
  browserName,
}) => {
  test.skip(phase === 'before', 'Password handoff retry is new');
  await login(page);
  let accepted = false,
    ready = false,
    decisions = 0,
    posts = 0,
    proofs = 0;
  const navigation: ContinuationEvidence = {
    interruptFirst: browserName === 'webkit',
    responses: [],
  };
  test.info().annotations.push({
    type: 'navigation-proof',
    description: navigation.interruptFirst
      ? 'HTTP 204 retains the active document; retry performs HTTP 302'
      : 'Observed native beforeunload Stay, then Leave',
  });
  const continuation = await localContinuation(
    new URL(destination, page.url()).href,
    () => {
      ready = true;
    },
    navigation,
  );
  await page.route('**/api/auth/options', (route) =>
    route.fulfill({ json: { ...options, sharedReturnUrl: continuation } }),
  );
  await page.route('**/api/v1/me', (route) => {
    if (ready) return route.continue();
    if (accepted) {
      proofs++;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'GLIDE_HANDOFF_REQUIRED',
            message: 'Finish shared sign-in.',
            details: { continuation_url: continuation },
          },
        },
      });
    }
    return route.fulfill({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: 'Sign in' } },
    });
  });
  await page.route('**/api/auth/login', (route) => {
    posts++;
    accepted = true;
    return route.fulfill({ json: { sharedReturnUrl: continuation } });
  });
  await page.goto(destination);
  const returnTo = page.url();
  const marker = await page.evaluate(() => {
    const state = window as unknown as { handoffDocument: string };
    state.handoffDocument = crypto.randomUUID();
    return state.handoffDocument;
  });

  await page.getByLabel('Email or username', { exact: true }).fill('fixture-member');
  await page.getByLabel('Password', { exact: true }).fill('synthetic-only');
  if (!navigation.interruptFirst) {
    await page.evaluate(() =>
      window.addEventListener('beforeunload', (event) => {
        event.preventDefault();
        event.returnValue = 'Leave?';
      }),
    );
    page.on('dialog', async (dialog) => {
      if (++decisions === 1) await dialog.dismiss();
      else await dialog.accept();
    });
  }
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  if (navigation.interruptFirst)
    await expect.poll(() => navigation.responses.map((row) => row.status)).toEqual([204]);
  else await expect.poll(() => decisions).toBe(1);
  expect(page.url()).toBe(returnTo);
  expect(
    await page.evaluate(() => (window as unknown as { handoffDocument: string }).handoffDocument),
  ).toBe(marker);
  await expect(
    page.getByRole('button', { name: 'Finish shared Glide sign-in', exact: true }),
  ).toBeVisible();
  // Re-read /me to issue a fresh token-bound proof even if the original 60-second proof expired.
  await page.getByRole('button', { name: 'Finish shared Glide sign-in', exact: true }).click();
  await expect.poll(() => proofs).toBeGreaterThan(0);
  await expect.poll(() => ready).toBe(true);
  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toHaveCount(0);
  expect(page.url()).toBe(returnTo);
  expect(posts).toBe(1);
  if (navigation.interruptFirst)
    expect(navigation.responses.map((row) => row.status)).toEqual([204, 302]);
  else expect(decisions).toBeGreaterThanOrEqual(2);
  expect(navigation.responses.at(-1)?.returnTo).toBe(returnTo);
});

test('task-only refresh errors stay visible and a missing task pauses editing without discarding its comment', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Task recovery treatment is new');
  await page.clock.install();
  await login(page);
  const issuePath = await openFirstTask(page);
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  const draft = 'Retained while this task cannot be refreshed.';
  await comment.fill(draft);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const dirtyTitle = 'Unsaved title retained across a missing task';
  await title.fill(dirtyTitle);
  let patches = 0;
  let status = 503,
    holding = false;
  let releaseRead: () => void = () => {};
  const pendingRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await page.route('**' + issuePath, async (route) => {
    if (route.request().method() !== 'GET') {
      patches++;
      return route.continue();
    }
    if (holding) await pendingRead;
    return status
      ? route.fulfill({
          status,
          json: {
            error: {
              code: status === 404 ? 'NOT_FOUND' : 'TASK_READ_FAILED',
              message: 'Task fixture unavailable',
            },
          },
        })
      : route.continue();
  });
  await page.clock.fastForward(16000);
  await revalidateOnVisibility(page, issuePath);
  await expect(page.getByText('Could not refresh this task.', { exact: false })).toBeVisible();
  await expect(comment).toHaveValue(draft);
  status = 404;
  // A background task read finishes while the title is still focused and dirty.
  await page
    .getByRole('button', { name: 'Retry', exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(
    page.getByText('Task unavailable. Your local draft is kept;', { exact: false }),
  ).toBeVisible();
  await expect(comment).toHaveCount(0);
  await expect(title).toHaveAttribute('readonly', '');
  await title.press('Escape');
  await title.evaluate((input: HTMLTextAreaElement) => input.blur());
  await expect(title).toHaveValue(dirtyTitle);
  expect(patches).toBe(0);
  status = 503;
  const failedAgain = page.waitForResponse(
    (response) => new URL(response.url()).pathname === issuePath && response.status() === 503,
  );
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await failedAgain;
  await expect(
    page.getByText('Could not refresh this task; editing is still paused.', { exact: false }),
  ).toBeVisible();
  await expect(title).toHaveAttribute('readonly', '');
  await expect(comment).toHaveCount(0);
  expect(patches).toBe(0);
  holding = true;
  await page.getByRole('button', { name: 'Close task', exact: true }).click();
  expect(await openFirstTask(page)).toBe(issuePath);
  await expect(title).toHaveAttribute('readonly', '');
  await expect(page.getByText('Checking task…', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  status = 0;
  releaseRead();
  await expect(comment).toHaveValue(draft);
  await expect(comment).toBeEditable();
});

test('new-task shortcut cannot persist a creation attempt behind identity recovery', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Shared identity recovery shortcut guard is new');
  await login(page);
  await page.goto('/tasks/new');
  await page
    .getByRole('textbox', { name: 'Title', exact: true })
    .fill('A private draft kept through recovery');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    event.preventDefault();
    window.dispatchEvent(event);
  });
  await expect(page.getByRole('button', { name: 'Retry creation', exact: true })).toHaveCount(0);
  let unavailable = true;
  await page.route('**/api/v1/me', (route) =>
    unavailable ? route.fulfill(outage) : route.continue(),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
  await expect(
    page.getByRole('heading', { name: 'Could not confirm your Glide session' }),
  ).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Enter');
  const attempts = await page.evaluate(() =>
    Object.keys(sessionStorage)
      .filter((key) => key.startsWith('ticket-new:'))
      .map((key) => {
        const stored = JSON.parse(sessionStorage.getItem(key) || '{}') as {
          value?: string;
          attempt?: unknown;
        };
        return typeof stored.value === 'string'
          ? (JSON.parse(stored.value) as { attempt?: unknown })
          : stored;
      })
      .filter((draft) => draft.attempt),
  );
  expect(attempts).toHaveLength(0);
  unavailable = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Create task', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Retry creation', exact: true })).toHaveCount(0);
});

test('an ambiguous comment response reuses the persisted revision key after reload', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Persisted comment delivery is new');
  await login(page);
  const issuePath = await openFirstTask(page);
  const text = 'Idempotent comment delivery ' + crypto.randomUUID();
  const keys: string[] = [],
    ids: string[] = [];
  await page.route('**' + issuePath + '/comments', async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    const body = (await response.json()) as { id: string };
    ids.push(body.id);
    if (keys.length === 1) await route.abort('failed');
    else await route.fulfill({ response });
  });
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  await comment.fill('Old tab mirror, never submitted');
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem.bind(localStorage);
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage)
        throw new DOMException('Synthetic session mirror failure', 'QuotaExceededError');
      set(key, value);
    };
  });
  await page.reload();
  await expect(comment).toHaveValue('Old tab mirror, never submitted');
  await comment.fill(text);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(
    page.getByText('Comment posting was not confirmed.', { exact: false }),
  ).toBeVisible();
  await page.reload();
  await expect(comment).toHaveValue(text);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(comment).toHaveValue('');
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^comment:[a-f0-9-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(ids[1]).toBe(ids[0]);
  const result = await page.request.get(new URL(issuePath, page.url()).href);
  const issue = (await result.json()) as { comments: { body: string }[] };
  expect(issue.comments.filter((item) => item.body === text)).toHaveLength(1);
  await page.reload();
  await expect(comment).toHaveValue('');
});

test('a memory-only comment can sign in in another tab and restore the original account', async ({
  page,
  context,
}) => {
  test.skip(phase === 'before', 'Document-level memory recovery is new');
  await login(page);
  await openFirstTask(page);
  const originalUrl = page.url();
  await page.evaluate(() =>
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      value() {
        throw new DOMException('Synthetic storage failure', 'QuotaExceededError');
      },
    }),
  );
  const text = 'Memory-only comment stays private while sign-in happens in another tab.';
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  await comment.fill(text);
  await expect(
    page.getByText('This comment could not be saved locally.', { exact: false }),
  ).toBeVisible();
  let ready = false,
    posts = 0;
  const continuation = await localContinuation(new URL('/login', originalUrl).href, () => {
    ready = true;
  });
  await context.route('**/api/auth/options', (route) =>
    route.fulfill({ json: { ...options, sharedReturnUrl: continuation } }),
  );
  await context.route('**/api/v1/me', (route) =>
    ready
      ? route.continue()
      : route.fulfill({
          status: 401,
          json: { error: { code: 'UNAUTHORIZED', message: 'Sign in' } },
        }),
  );
  await context.route('**/api/auth/login', (route) => {
    posts++;
    return route.fulfill({ json: { sharedReturnUrl: continuation } });
  });

  await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
  await expect(
    page.getByRole('heading', { name: 'Sign in without leaving your open work' }),
  ).toBeVisible();
  await expect(comment).toHaveCount(0);
  const [signIn] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('link', { name: 'Sign in in another tab', exact: true }).click(),
  ]);
  await expect(signIn.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();
  await signIn.getByLabel('Email or username', { exact: true }).fill('fixture-member');
  await signIn.getByLabel('Password', { exact: true }).fill('synthetic-only');
  await signIn.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect.poll(() => ready).toBe(true);
  await page
    .getByRole('button', { name: 'Check this tab’s session', exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(comment).toHaveValue(text);
  expect(page.url()).toBe(originalUrl);
  expect(posts).toBe(1);
  await signIn.close();
});

test('confirmed logout removes private UI even when document navigation is cancelled', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Local confirmed-logout recovery is new');
  await login(page);
  await page.evaluate(() =>
    window.addEventListener('beforeunload', (event) => {
      event.preventDefault();
      event.returnValue = 'Leave?';
    }),
  );
  let decisions = 0;
  page.on('dialog', async (dialog) => {
    decisions++;
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: /^Sign out/ }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();
  await expect(page.getByTestId('issue-row')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Signing out…', exact: true })).toHaveCount(0);
  expect(decisions).toBe(1);
});

test('an expired Finish sign-in attempt restores credentials without resending the password', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Expired handoff recovery is new');
  await anonymous(page);
  await page.route('**/api/auth/options', (route) => route.fulfill({ json: options }));
  let posts = 0;
  await page.route('**/api/auth/login', (route) => {
    posts++;
    return route.fulfill({ json: { sharedReturnUrl: options.sharedReturnUrl } });
  });
  await page.goto(destination);
  await page.getByLabel('Email or username', { exact: true }).fill('fixture-member');
  await page.getByLabel('Password', { exact: true }).fill('synthetic-only');
  // No-content navigation keeps the actual document and its retry action in every browser.
  // The separate Chromium cancellation cases still exercise an observed beforeunload Stay.
  await page.route('https://chat.glide.vc/glide/auth/continue?**', (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Finish shared Glide sign-in', exact: true }).click();
  await expect(
    page.getByText('Your Glide session ended. Sign in again.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('Email or username', { exact: true })).toHaveValue('fixture-member');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  expect(posts).toBe(1);
});

for (const editor of ['new task', 'inline task'])
  test(`confirmed logout keeps a memory-only ${editor} draft in the original document`, async ({
    page,
  }) => {
    test.skip(phase === 'before', 'Document draft fallback is new');
    await login(page);
    if (editor === 'new task') await page.goto('/tasks/new');
    else await openFirstTask(page);
    const originalUrl = page.url();
    await page.evaluate(() =>
      Object.defineProperty(Storage.prototype, 'setItem', {
        configurable: true,
        value() {
          throw new DOMException('Synthetic storage failure', 'QuotaExceededError');
        },
      }),
    );
    const text = 'Private memory-only title ' + editor;
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill(text);
    await page
      .getByRole('button', { name: /^Sign out/ })
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(
      page.getByRole('heading', { name: 'Sign in without leaving your open work' }),
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveCount(0);
    expect(page.url()).toBe(originalUrl);
    expect(
      await page.evaluate(() => {
        const leaving = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(leaving);
        return leaving.defaultPrevented;
      }),
    ).toBe(true);
  });

test('a missing task disables an already-open link dialog and GitHub export', async ({ page }) => {
  test.skip(phase === 'before', 'Missing-task control lock is new');
  await login(page);
  await page.route('**/api/v1/catalog', async (route) => {
    const response = await route.fetch();
    const catalog = (await response.json()) as { modules: { id: string; enabled: boolean }[] };
    catalog.modules = [
      ...catalog.modules.filter((module) => module.id !== 'github'),
      { id: 'github', enabled: true },
    ];
    await route.fulfill({ json: catalog });
  });
  await page.reload();
  const issuePath = await openFirstTask(page);
  await page.getByRole('button', { name: 'Link task', exact: true }).click();
  await page.getByRole('textbox', { name: 'Target task key', exact: true }).fill('TKT-1');
  await page.getByRole('combobox', { name: 'Relationship type', exact: true }).click();
  await page.getByRole('option', { name: 'This task duplicates', exact: true }).click();
  let lookupSeen = false,
    relationPosts = 0;
  let releaseLookup: () => void = () => {};
  const lookup = new Promise<void>((resolve) => {
    releaseLookup = resolve;
  });
  await page.route('**/api/v1/issues/TKT-1', async (route) => {
    lookupSeen = true;
    await lookup;
    await route.fulfill({ json: { id: 'synthetic-target' } });
  });
  await page.route('**/api/v1/issues/*/relations', (route) => {
    if (route.request().method() === 'POST') relationPosts++;
    return route.abort('failed');
  });
  await page.getByRole('button', { name: 'Link task', exact: true }).last().click();
  await expect.poll(() => lookupSeen).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Link a task', exact: true })).toBeVisible();
  await expect(
    page.getByText('Wait for the result before closing this dialog.', { exact: false }),
  ).toBeVisible();
  await page.route('**' + issuePath, (route) =>
    route.fulfill({
      status: 404,
      json: { error: { code: 'NOT_FOUND', message: 'Task is unavailable' } },
    }),
  );
  await page.clock.install();
  await page.clock.fastForward(16000);
  await revalidateOnVisibility(page, issuePath);
  await expect(page.getByRole('textbox', { name: 'Target task key', exact: true })).toBeDisabled();
  await expect(page.getByRole('status').filter({ hasText: 'Wait for the result' })).toBeVisible();
  await expect(
    page.getByText('Close this dialog and retry the task refresh.', { exact: false }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('combobox', { name: 'Relationship type', exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Link task', exact: true }).last()).toBeDisabled();
  releaseLookup();
  await expect(page.getByRole('status').filter({ hasText: 'Linking is paused' })).toBeVisible();
  await expect(
    page
      .getByRole('dialog', { name: 'Link a task', exact: true })
      .getByText('This task could not be confirmed.', { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Target task key', exact: true })).toHaveValue(
    'TKT-1',
  );
  await expect(
    page.getByRole('combobox', { name: 'Relationship type', exact: true }),
  ).toContainText('This task duplicates');
  expect(relationPosts).toBe(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Export to GitHub', exact: true })).toBeDisabled();
});

for (const useCode of [false, true]) {
  test(`a queued ${useCode ? 'code-origin' : 'UUID-origin'} title PATCH is refused after lookup 404`, async ({
    page,
  }) => {
    test.skip(phase === 'before', 'Queued unavailable-task dispatch protection is new');
    await page.clock.install();
    await login(page);
    const canonicalPath = await openFirstTask(page);
    let issuePath = canonicalPath;
    if (useCode) {
      const response = await page.request.get(canonicalPath);
      const issue = (await response.json()) as { key: string };
      issuePath = '/api/v1/issues/' + issue.key;
      await page.goto('/tasks/' + issue.key);
    }
    let missing = false,
      patches = 0;
    let releasePatch: () => void = () => {},
      releaseRead: () => void = () => {};
    const heldPatch = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    const heldRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    await page.route('**' + canonicalPath, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      patches++;
      const response = await route.fetch();
      if (patches === 1) await heldPatch;
      return route.fulfill({ response });
    });
    await page.route('**' + issuePath, async (route) => {
      if (route.request().method() !== 'GET' || !missing) return route.fallback();
      await heldRead;
      return route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND', message: 'Task unavailable' } },
      });
    });
    const priority = page.getByRole('combobox', { name: 'Priority', exact: true });
    const nextPriority = (await priority.textContent())?.includes('Urgent') ? 'High' : 'Urgent';
    await priority.click();
    await page.getByRole('option', { name: nextPriority, exact: true }).click();
    await expect.poll(() => patches).toBe(1);
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    await title.fill('Queued title kept while task is unavailable');
    missing = true;
    await page.clock.fastForward(16000);
    // Focus revalidation awaits paused mutations in TanStack. Start the held GET before
    // queueing the second mutation, then finish it before that mutation can dispatch.
    const readStarted = page.waitForRequest(
      (request) => request.method() === 'GET' && new URL(request.url()).pathname === issuePath,
    );
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await readStarted;
    await title.press('Enter');
    releaseRead();
    await expect(title).toHaveAttribute('readonly', '');
    releasePatch();
    await expect(
      page.getByText('This task could not be confirmed. Your draft is kept;', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('Task unavailable. Your local draft is kept;', { exact: false }),
    ).toBeVisible();
    expect(patches).toBe(1);
  });
}

test('a code-origin property change is refused after its title flush encounters a failed lookup', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Property flush lookup protection is new');
  await page.clock.install();
  await login(page);
  const canonicalPath = await openFirstTask(page);
  const response = await page.request.get(canonicalPath);
  const issue = (await response.json()) as { key: string };
  const issuePath = '/api/v1/issues/' + issue.key;
  await page.goto('/tasks/' + issue.key);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const draft = 'Stored title flushed before a property change';
  await title.fill(draft);
  await page.reload();
  await expect(title).toHaveValue(draft);
  let patches = 0,
    missing = false;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**' + canonicalPath, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    patches++;
    if (patches === 1)
      expect((route.request().postDataJSON() as { title?: string }).title).toBe(draft);
    const result = await route.fetch();
    if (patches === 1) await held;
    return route.fulfill({ response: result });
  });
  await page.route('**' + issuePath, (route) =>
    missing
      ? route.fulfill({
          status: 404,
          json: { error: { code: 'NOT_FOUND', message: 'Task unavailable' } },
        })
      : route.continue(),
  );
  const priority = page.getByRole('combobox', { name: 'Priority', exact: true });
  const nextPriority = (await priority.textContent())?.includes('Urgent') ? 'High' : 'Urgent';
  await priority.click();
  await page.getByRole('option', { name: nextPriority, exact: true }).click();
  await expect.poll(() => patches).toBe(1);
  missing = true;
  await page.clock.fastForward(16000);
  await revalidateOnVisibility(page, issuePath);
  await expect(priority).toBeDisabled();
  release();
  await expect(
    page.getByText(`Title and description saved. Priority was not changed to ${nextPriority}.`, {
      exact: false,
    }),
  ).toBeVisible();
  expect(patches).toBe(1);
});

test('a clean title ends editing on readonly blur and accepts a later confirmed name', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Read-only edit cleanup is new');
  await page.clock.install();
  await login(page);
  const issuePath = await openFirstTask(page);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.focus();
  let missing = true,
    patches = 0;
  await page.route('**' + issuePath, async (route) => {
    if (route.request().method() === 'PATCH') {
      patches++;
      return route.continue();
    }
    if (missing)
      return route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND', message: 'Task unavailable' } },
      });
    const response = await route.fetch();
    const task = (await response.json()) as { version: number };
    return route.fulfill({
      json: { ...task, title: 'Confirmed remote title after recovery', version: task.version + 1 },
    });
  });
  await page.clock.fastForward(16000);
  await revalidateOnVisibility(page, issuePath);
  await expect(title).toHaveAttribute('readonly', '');
  await title.evaluate((input: HTMLTextAreaElement) => input.blur());
  missing = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(title).toHaveValue('Confirmed remote title after recovery');
  expect(patches).toBe(0);
});

for (const deniedStatus of [401, 403, 400, 422]) {
  test(`a legacy draft keeps one creation key through lost response and denied ${deniedStatus} retry`, async ({
    page,
  }) => {
    test.skip(phase === 'before', 'Legacy mirror reconciliation is new');
    await login(page);
    await page.goto('/tasks/new');
    const text = 'Legacy create delivery ' + crypto.randomUUID();
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    await title.fill(text);
    await page.evaluate(() => {
      const key = Object.keys(sessionStorage).find((name) => name.startsWith('ticket-new:'));
      if (!key) throw new Error('No new-task draft exists');
      const wrapped = JSON.parse(sessionStorage.getItem(key)!) as { value: string };
      sessionStorage.setItem(key, wrapped.value);
      const prefix = 'tickets-recovery-v1:' + encodeURIComponent(key) + ':';
      for (const name of Object.keys(localStorage))
        if (name.startsWith(prefix)) localStorage.removeItem(name);
    });
    await page.addInitScript(() => {
      const set = Storage.prototype.setItem.bind(localStorage);
      let remaining = 1; // The migration anchor fits; the attempt record does not.
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage)
          throw new DOMException('Synthetic legacy retag failure', 'QuotaExceededError');
        if (key.startsWith('tickets-recovery-v1:') && !Reflect.get(window, '__allowLegacyWrites')) {
          if (remaining === 0)
            throw new DOMException('Synthetic attempt quota', 'QuotaExceededError');
          remaining--;
        }
        set(key, value);
      };
    });
    await page.reload();
    await expect(title).toHaveValue(text);
    const keys: string[] = [],
      ids: string[] = [];
    await page.route('**/api/v1/issues', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      if (keys.length === 2 && [400, 422].includes(deniedStatus))
        return route.fulfill({
          status: deniedStatus,
          contentType: 'text/html',
          body: '<html>Unconfirmed upstream result</html>',
        });
      if (keys.length === 2)
        return route.fulfill({
          status: deniedStatus,
          json: {
            error: {
              code: 'FORBIDDEN',
              message: 'Synthetic denied retry before idempotency lookup',
            },
          },
        });
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      ids.push(((await response.json()) as { id: string }).id);
      return keys.length === 1 ? route.abort('failed') : route.fulfill({ response });
    });
    // Positive shortcut: the title leaves modified Enter for the page create action.
    await title.press('ControlOrMeta+Enter');
    await expect(
      page.getByText('Creation is paused until the retry key can be saved;', { exact: false }),
    ).toBeVisible();
    expect(keys).toHaveLength(0);
    await page.evaluate(() => Reflect.set(window, '__allowLegacyWrites', true));
    await page.getByRole('button', { name: 'Retry creation', exact: true }).click();
    await expect.poll(() => keys.length).toBe(1);
    await expect(page.getByRole('button', { name: 'Retry creation', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Retry creation', exact: true }).click();
    await expect(
      page.getByText(
        [400, 422].includes(deniedStatus)
          ? `returned HTTP ${deniedStatus} without valid JSON.`
          : 'Synthetic denied retry before idempotency lookup',
        { exact: false },
      ),
    ).toBeVisible();
    await expect(title).toHaveAttribute('readonly', '');
    await page.reload();
    await page.evaluate(() => Reflect.set(window, '__allowLegacyWrites', true));
    await page.getByRole('button', { name: 'Retry creation', exact: true }).click();
    await expect(page).toHaveURL(/\/tasks\/(?!new)[^/]+$/);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(ids[1]).toBe(ids[0]);
    await page.goto('/tasks/new');
    await page.reload();
    await expect(title).toHaveValue('');
  });
}

test('session-only creation warns about tab lifetime and retains its exact retry after reload', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Session-only delivery evidence is new');
  await page.addInitScript(() => {
    const setSession = Storage.prototype.setItem.bind(sessionStorage),
      setLocal = Storage.prototype.setItem.bind(localStorage);
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key.startsWith('tickets-recovery-v1:'))
        throw new DOMException('Synthetic local quota', 'QuotaExceededError');
      (this === localStorage ? setLocal : setSession)(key, value);
    };
  });
  await login(page);
  await page.goto('/tasks/new');
  await page
    .getByRole('textbox', { name: 'Title', exact: true })
    .fill('Session-only retry fixture');
  await expect(
    page.getByText('Only a tab-session copy is available.', { exact: false }),
  ).toBeVisible();
  const keys: string[] = [],
    ids: string[] = [],
    bodies: string[] = [];
  let submitted: { team_id: string; status_id?: string } | undefined;
  await page.route('**/api/v1/issues', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    keys.push(route.request().headers()['idempotency-key']);
    bodies.push(route.request().postData()!);
    submitted = route.request().postDataJSON() as { team_id: string; status_id?: string };
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    ids.push(((await response.json()) as { id: string }).id);
    return keys.length === 1 ? route.abort('failed') : route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  await expect(
    page.getByText('closing it can lose the only retry key.', { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry creation', exact: true })).toBeEnabled();
  await page.route('**/api/v1/catalog', async (route) => {
    const result = await route.fetch();
    const catalog = (await result.json()) as {
      teams: { id: string }[];
      statuses: { id: string }[];
    };
    catalog.teams = catalog.teams.filter((team) => team.id !== submitted?.team_id);
    catalog.statuses = catalog.statuses.filter((status) => status.id !== submitted?.status_id);
    return route.fulfill({ json: catalog });
  });
  await page.reload();
  await expect(
    page.getByText('Only a tab-session copy is available.', { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Team', exact: true })).toContainText(
    'Submitted team unavailable',
  );
  await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toContainText(
    'Submitted status unavailable',
  );
  await page.getByRole('button', { name: 'Retry creation', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/(?!new)[^/]+$/);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(ids[1]).toBe(ids[0]);
  expect(bodies[1]).toBe(bodies[0]);
});

test('confirmed sign-out reports partial draft cleanup without retaining private UI', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Partial sign-out cleanup feedback is new');
  await login(page);
  await page.goto('/tasks/new');
  await page
    .getByRole('textbox', { name: 'Title', exact: true })
    .fill('Private partial-cleanup task draft');
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).some((key) => key.startsWith('tickets-recovery-v1:')),
    ),
  ).toBe(true);
  let signedOut = false;
  await page.route('**/api/v1/me', (route) =>
    signedOut
      ? route.fulfill({
          status: 401,
          json: { error: { code: 'UNAUTHORIZED', message: 'Fixture session revoked' } },
        })
      : route.continue(),
  );
  await page.route('**/api/auth/logout', (route) => {
    signedOut = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.evaluate(() => {
    const removeSession = Storage.prototype.removeItem.bind(sessionStorage),
      removeLocal = Storage.prototype.removeItem.bind(localStorage);
    Storage.prototype.removeItem = function (key) {
      if (this === localStorage && key.startsWith('tickets-recovery-v1:'))
        throw new DOMException('Synthetic inaccessible removal', 'SecurityError');
      (this === localStorage ? removeLocal : removeSession)(key);
    };
  });
  await page.getByRole('button', { name: /sign out|log out/i }).click();
  const confirmation = page.getByRole('dialog', { name: 'Sign out and remove saved drafts?' });
  await expect(confirmation).toContainText('Other open tabs may retain their own session copies.');
  await confirmation
    .getByRole('button', { name: 'Sign out and remove saved drafts', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();
  await expect(
    page.getByText('Signed out. Some saved drafts could not be removed from this browser.'),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      Object.keys(sessionStorage).some((key) => key.startsWith('ticket-new:')),
    ),
  ).toBe(false);
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).some((key) => key.startsWith('tickets-recovery-v1:')),
    ),
  ).toBe(true);
});

for (const kind of ['documents', 'initiatives'] as const) {
  test(`hidden ${kind} creation settles and same-account recovery enables the same-key retry`, async ({
    page,
  }) => {
    test.skip(phase === 'before', 'Retained Activity completion is new');
    await login(page);
    await page.goto('/' + kind + '/new');
    const noun = kind === 'documents' ? 'document' : 'initiative';
    await page
      .getByRole('textbox', { name: 'Title', exact: true })
      .fill('Retained ' + noun + ' recovery');
    let release: () => void = () => {},
      unavailable = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const keys: string[] = [],
      ids: string[] = [];
    await page.route('**/api/v1/' + kind, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      ids.push(((await response.json()) as { id: string }).id);
      if (keys.length === 1) await held;
      return route.fulfill({ response });
    });
    await page.route('**/api/v1/me', (route) =>
      unavailable ? route.fulfill(outage) : route.continue(),
    );
    await page.getByRole('button', { name: 'Create ' + noun, exact: true }).click();
    await expect.poll(() => ids.length).toBe(1);
    unavailable = true;
    await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
    await expect(
      page.getByRole('heading', { name: 'Could not confirm your Glide session' }),
    ).toBeVisible();
    const settled = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v1/' + kind,
    );
    release();
    await settled;
    unavailable = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    const retry = page.getByRole('button', { name: 'Retry creating ' + noun, exact: true });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(page).toHaveURL(new RegExp('/' + kind + '/[a-f0-9-]{36}$'));
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(ids[1]).toBe(ids[0]);
  });
}

test('recognized native creation validation permits editing the rejected draft', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Native validation classification is new');
  await login(page);
  await page.goto('/tasks/new');
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Native rejected draft');
  await page.route('**/api/v1/issues', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 422,
          json: {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Native validation fixture',
              request_id: crypto.randomUUID(),
            },
          },
        })
      : route.continue(),
  );
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  await expect(page.getByText('Native validation fixture')).toBeVisible();
  await expect(title).toBeEditable();
  await expect(page.getByRole('button', { name: 'Create task', exact: true })).toBeEnabled();
});

const creationSurfaces = [
  { path: 'tasks', api: 'issues', noun: 'task' },
  { path: 'projects', api: 'projects', noun: 'project' },
  { path: 'documents', api: 'documents', noun: 'document' },
  { path: 'initiatives', api: 'initiatives', noun: 'initiative' },
] as const;
async function blockDraftRequestStorage(page: Page, clearExisting = true) {
  await page.evaluate((clear) => {
    const state = window as unknown as { blockedRetryStorage: boolean };
    if (clear)
      for (const store of [sessionStorage, localStorage])
        for (const key of Object.keys(store))
          if (/^(plan-draft:|input-draft:|tickets-recovery-v1:)/.test(key)) store.removeItem(key);
    const setSession = Storage.prototype.setItem.bind(sessionStorage),
      setLocal = Storage.prototype.setItem.bind(localStorage);
    state.blockedRetryStorage = true;
    Storage.prototype.setItem = function (key, value) {
      if (state.blockedRetryStorage && /^(plan-draft:|input-draft:|tickets-recovery-v1:)/.test(key))
        throw new DOMException('Synthetic full draft storage', 'QuotaExceededError');
      return (this === localStorage ? setLocal : setSession)(key, value);
    };
  }, clearExisting);
}
async function restoreDraftRequestStorage(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { blockedRetryStorage: boolean }).blockedRetryStorage = false;
  });
}
const creationOutcomes = [
  ...creationSurfaces.map((surface) => ({ ...surface, failure: 'invalid-success' })),
  { ...creationSurfaces[0], failure: 'incomplete-422' },
  { ...creationSurfaces[0], failure: 'incomplete-413' },
];
for (const surface of creationOutcomes) {
  test(`${surface.failure} ${surface.noun} creation retains the exact request across reload`, async ({
    page,
  }) => {
    test.skip(phase === 'before', 'Create success validation is new');
    await login(page);
    const linkedProjectName = 'Frozen initiative project ' + crypto.randomUUID();
    if (surface.path === 'initiatives') {
      const catalog = (await (await page.request.get('/api/v1/catalog')).json()) as {
        teams: { id: string }[];
      };
      const project = await page.request.post('/api/v1/projects', {
        headers: { 'x-tickets-csrf': '1' },
        data: { name: linkedProjectName, team_ids: [catalog.teams[0].id] },
      });
      expect(project.status()).toBe(201);
    }
    await page.goto('/' + surface.path + '/new');
    const title =
      surface.path === 'projects'
        ? page.getByPlaceholder('Project name', { exact: true })
        : page.getByRole('textbox', { name: 'Title', exact: true });
    await title.fill('Unconfirmed native ' + surface.noun);
    if (surface.path === 'initiatives') {
      await page.getByRole('combobox', { name: 'Link project', exact: true }).click();
      await page.getByRole('option', { name: linkedProjectName, exact: true }).click();
    }
    const keys: string[] = [],
      bodies: string[] = [],
      ids: string[] = [];
    let releaseFirst: () => void = () => {},
      releaseRetry: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const retryHeld = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    await page.route('**/api/v1/' + surface.api, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      bodies.push(route.request().postData()!);
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      ids.push(((await response.json()) as { id: string }).id);
      if (keys.length === 1) {
        await firstHeld;
        if (surface.failure === 'incomplete-422')
          return route.fulfill({ status: 422, json: { error: { code: 'INVALID_REFERENCE' } } });
        if (surface.failure === 'incomplete-413')
          return route.fulfill({ status: 413, json: { error: { code: 'BODY_TOO_LARGE' } } });
        return route.fulfill({ status: 201, json: {} });
      }
      if (surface.path !== 'tasks') await retryHeld;
      return route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Create ' + surface.noun, exact: true }).click();
    try {
      await expect.poll(() => ids.length).toBe(1);
      await expect(page.getByRole('button', { name: 'Creating…', exact: true })).toBeDisabled();
      await expect(page.getByText('may already have succeeded', { exact: false })).toHaveCount(0);
    } finally {
      releaseFirst();
    }
    await expect(
      page.getByText(
        surface.failure === 'invalid-success'
          ? 'Creation could not be confirmed.'
          : 'Request failed',
        { exact: false },
      ),
    ).toBeVisible();
    await expect(title).toHaveAttribute('readonly', '');
    if (surface.path === 'initiatives')
      await expect(page.getByRole('button', { name: /^Unlink / })).toBeDisabled();
    page.on('dialog', (dialog) => void dialog.accept());
    await page.reload();
    await expect(title).toHaveValue('Unconfirmed native ' + surface.noun);
    await expect(page.getByText('may already have succeeded', { exact: false })).toBeVisible();
    const retryName =
      surface.path === 'tasks' || surface.path === 'projects'
        ? 'Retry creation'
        : 'Retry creating ' + surface.noun;
    if (surface.path !== 'tasks') {
      await blockDraftRequestStorage(page);
      await page.getByRole('button', { name: retryName, exact: true }).click();
      await expect(page.getByText('This retry was not sent.', { exact: false })).toBeVisible();
      await expect(page.getByText('may already have succeeded', { exact: false })).toBeVisible();
      expect(keys).toHaveLength(1);
      await restoreDraftRequestStorage(page);
    }
    await page.getByRole('button', { name: retryName, exact: true }).click();
    try {
      if (surface.path !== 'tasks') {
        await expect.poll(() => ids.length).toBe(2);
        await expect(page.getByRole('button', { name: 'Creating…', exact: true })).toBeDisabled();
        await expect(page.getByText('Creation is paused', { exact: false })).toHaveCount(0);
        await expect(page.getByText('This retry was not sent.', { exact: false })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
      }
    } finally {
      releaseRetry();
    }
    await expect(page).toHaveURL(new URL('/' + surface.path + '/' + ids[0], page.url()).href);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(bodies[1]).toBe(bodies[0]);
    expect(ids[1]).toBe(ids[0]);
  });
}

async function holdPlanningHandoff(page: Page) {
  const originalUrl = page.url(),
    marker = crypto.randomUUID();
  let ready = false,
    continuations = 0,
    dialogs = 0;
  await page.evaluate((value) => {
    (window as unknown as { planningGuardDocument: string }).planningGuardDocument = value;
  }, marker);
  page.on('dialog', (dialog) => {
    dialogs++;
    void dialog.dismiss();
  });
  const continuation = await localContinuation(originalUrl, () => {
    continuations++;
  });
  await page.route('**/api/v1/me', (route) =>
    ready
      ? route.continue()
      : route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'GLIDE_HANDOFF_REQUIRED',
              message: 'Finish shared sign-in without losing this plan',
              details: { continuation_url: continuation },
            },
          },
        }),
  );
  await revalidateOnVisibility(page, '/api/v1/me');
  const dialog = page.getByRole('dialog', { name: 'Finish shared Glide sign-in', exact: true });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('link', { name: 'Sign in in another tab', exact: true }),
  ).toBeVisible();
  expect(page.url()).toBe(originalUrl);
  expect(
    await page.evaluate(
      () => (window as unknown as { planningGuardDocument: string }).planningGuardDocument,
    ),
  ).toBe(marker);
  expect(continuations).toBe(0);
  expect(dialogs).toBe(0);
  return async () => {
    ready = true; // Synthetic readiness after the same account finishes sign-in in another tab.
    await dialog.getByRole('button', { name: 'Check this tab’s session', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(page.url()).toBe(originalUrl);
    expect(
      await page.evaluate(
        () => (window as unknown as { planningGuardDocument: string }).planningGuardDocument,
      ),
    ).toBe(marker);
  };
}

async function reopenPlanThroughList(page: Page, id: string) {
  // Programmatic activation exercises the router without a focus change that would
  // itself commit the title before this retained-draft boundary is observed.
  await page
    .getByRole('button', { name: 'Back to projects', exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(page).toHaveURL(/\/projects$/);
  await page.locator('a[href="/projects/' + id + '"]').click();
  await expect(page).toHaveURL(new RegExp('/projects/' + id + '$'));
}
test('an old planning PATCH cannot clear newer page-only work after a route remount', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Planning asynchronous ownership recovery is new');
  await login(page);
  const catalog = (await (await page.request.get('/api/v1/catalog')).json()) as {
    teams: { id: string }[];
  };
  const seeded = await page.request.post('/api/v1/projects', {
    headers: { 'x-tickets-csrf': '1' },
    data: { name: 'Planning ownership ' + crypto.randomUUID(), team_ids: [catalog.teams[0].id] },
  });
  expect(seeded.status()).toBe(201);
  const project = (await seeded.json()) as { id: string };
  await page.goto('/projects/' + project.id);
  await blockDraftRequestStorage(page);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  let release: () => void = () => {},
    committed = false,
    patchCalls = 0;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/v1/projects/' + project.id, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    patchCalls++;
    if (patchCalls !== 1) return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    committed = true;
    await held;
    return route.fulfill({ response });
  });
  try {
    await title.fill('Earlier editor save A');
    await title.press('Enter');
    await expect.poll(() => committed).toBe(true);
    await reopenPlanThroughList(page, project.id);
    await title.fill('Newer page-only work B');
    const settled = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === '/api/v1/projects/' + project.id,
    );
    release();
    await (await settled).finished();
    await expect(title).toHaveValue('Newer page-only work B');
    expect(patchCalls).toBe(1);
    const resume = await holdPlanningHandoff(page);
    await resume();
    await expect(title).toHaveValue('Newer page-only work B');
    await reopenPlanThroughList(page, project.id);
    await expect(title).toHaveValue('Newer page-only work B');
    await restoreDraftRequestStorage(page);
  } finally {
    release();
  }
});

for (const recovery of [
  'route navigation',
  'reopen before commit',
  'same-account recovery',
  'cleanup failure before reopen',
] as const) {
  test(`a confirmed planning PATCH releases its own recovery after ${recovery}`, async ({
    page,
  }) => {
    test.skip(phase === 'before', 'Confirmed planning recovery is new');
    await login(page);
    const catalog = (await (await page.request.get('/api/v1/catalog')).json()) as {
      teams: { id: string }[];
    };
    const oldName = 'Before pending planning save ' + crypto.randomUUID(),
      storedName = 'Older physical planning draft C',
      savedName = 'Confirmed page-only planning save A',
      nextName = 'Next deliberate planning save';
    const seeded = await page.request.post('/api/v1/projects', {
      headers: { 'x-tickets-csrf': '1' },
      data: { name: oldName, team_ids: [catalog.teams[0].id] },
    });
    expect(seeded.status()).toBe(201);
    const project = (await seeded.json()) as { id: string };
    const actor = (await (await page.request.get('/api/v1/me')).json()) as {
      id: string;
      workspace_id: string;
    };
    await page.goto('/projects/' + project.id);
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    const storageWarning = page.getByText(
      'Browser storage is unavailable. Keep this page open until your edits are saved.',
      { exact: true },
    );
    await title.fill(storedName);
    const storedBefore = await page.evaluate(
      (id) =>
        Object.entries(sessionStorage).find(
          ([key]) => key.startsWith('plan-draft:') && key.endsWith(':projects:' + id),
        ),
      project.id,
    );
    expect(storedBefore).toBeDefined();
    expect((JSON.parse(storedBefore![1]) as { name: string }).name).toBe(storedName);
    // Keep the physical C copy: failed writes of A must not hide this regression.
    await blockDraftRequestStorage(page, false);
    if (recovery === 'cleanup failure before reopen')
      await page.evaluate(([protectedKey, physicalCopy]) => {
        const state = window as unknown as {
          blockedPlanRemoval: boolean;
          planRemovalFailures: number;
        };
        state.blockedPlanRemoval = true;
        state.planRemovalFailures = 0;
        const removeSession = Storage.prototype.removeItem.bind(sessionStorage),
          removeLocal = Storage.prototype.removeItem.bind(localStorage);
        Storage.prototype.removeItem = function (key) {
          if (
            this === sessionStorage &&
            key === protectedKey &&
            this.getItem(key) === physicalCopy &&
            state.blockedPlanRemoval
          ) {
            state.planRemovalFailures++;
            throw new DOMException('Synthetic saved-draft removal failure', 'SecurityError');
          }
          return (this === localStorage ? removeLocal : removeSession)(key);
        };
      }, storedBefore!);
    let release: () => void = () => {},
      patchCalls = 0,
      unavailable = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/v1/me', (route) =>
      unavailable ? route.fulfill(outage) : route.continue(),
    );
    const apiPath = '/api/v1/projects/' + project.id;
    await page.route('**' + apiPath, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      patchCalls++;
      await held; // Hold before the native commit; the first navigation still sees v1.
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      return route.fulfill({ response });
    });
    try {
      await title.fill(savedName);
      await expect(storageWarning).toBeVisible();
      expect(await page.evaluate((key) => sessionStorage.getItem(key), storedBefore![0])).toBe(
        storedBefore![1],
      );
      await title.press('Enter');
      await expect.poll(() => patchCalls).toBe(1);
      const projectLink = page.locator('a[href="/projects/' + project.id + '"]');
      if (recovery === 'same-account recovery') {
        unavailable = true;
        await page.evaluate(() => window.dispatchEvent(new Event('tasks:account-changed')));
        await expect(
          page.getByRole('heading', { name: 'Could not confirm your Glide session', exact: true }),
        ).toBeVisible();
      } else {
        await page
          .getByRole('button', { name: 'Back to projects', exact: true })
          .evaluate((button: HTMLButtonElement) => button.click());
        await expect(page).toHaveURL(/\/projects$/);
        await expect(projectLink).toContainText(oldName);
        if (recovery === 'reopen before commit') {
          await projectLink.click();
          await expect(page).toHaveURL(new RegExp('/projects/' + project.id + '$'));
          await expect(title).toHaveValue(savedName);
        }
      }
      const settled = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && new URL(response.url()).pathname === apiPath,
      );
      release();
      await (await settled).finished();
      if (recovery === 'same-account recovery') {
        // The epoch guard discards that old PATCH response. Only fresh reads under
        // the same restored actor may confirm its contents; do not replay the PATCH.
        unavailable = false;
        const restoredActor = page.waitForResponse(
          (response) =>
            response.request().method() === 'GET' &&
            new URL(response.url()).pathname === '/api/v1/me' &&
            response.status() === 200,
        );
        const refreshedProjects = page.waitForResponse(
          (response) =>
            response.request().method() === 'GET' &&
            new URL(response.url()).pathname === '/api/v1/projects' &&
            response.status() === 200,
        );
        await page.getByRole('button', { name: 'Check this tab’s session', exact: true }).click();
        const restored = (await (await restoredActor).json()) as typeof actor;
        expect([restored.id, restored.workspace_id]).toEqual([actor.id, actor.workspace_id]);
        const refreshed = (await (await refreshedProjects).json()) as {
          id: string;
          name: string;
        }[];
        expect(refreshed.find((row) => row.id === project.id)?.name).toBe(savedName);
      } else if (recovery === 'route navigation' || recovery === 'cleanup failure before reopen') {
        await expect(projectLink).toContainText(savedName);
        let freshCheck: Promise<import('@playwright/test').Response> | undefined;
        if (recovery === 'cleanup failure before reopen') {
          await expect
            .poll(() =>
              page.evaluate(
                () => (window as unknown as { planRemovalFailures: number }).planRemovalFailures,
              ),
            )
            .toBeGreaterThan(0);
          expect(await page.evaluate((key) => sessionStorage.getItem(key), storedBefore![0])).toBe(
            storedBefore![1],
          );
          // The list already holds A. Restoring removal before reopening must still
          // trigger a fresh read and retire exact C; writes stay unavailable.
          await page.evaluate(() => {
            (window as unknown as { blockedPlanRemoval: boolean }).blockedPlanRemoval = false;
          });
          freshCheck = page.waitForResponse(
            (response) =>
              response.request().method() === 'GET' &&
              new URL(response.url()).pathname === '/api/v1/projects' &&
              response.status() === 200,
          );
        }
        await projectLink.click();
        if (freshCheck) {
          const refreshed = (await (await freshCheck).json()) as { id: string; name: string }[];
          expect(refreshed.find((row) => row.id === project.id)?.name).toBe(savedName);
        }
      }
      await expect(title).toBeVisible();
      await expect(title).toHaveValue(savedName);
      await expect(page.getByText('Saving…', { exact: true })).toHaveCount(0);
      await expect(storageWarning).toHaveCount(0);
      await expect
        .poll(() => page.evaluate((key) => sessionStorage.getItem(key), storedBefore![0]))
        .toBeNull();
      expect(patchCalls).toBe(1);
      // A subsequent user edit must use the acknowledged version, not conflict
      // with this editor's own earlier save. It is the only second PATCH.
      const nextSave = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && new URL(response.url()).pathname === apiPath,
      );
      await title.fill(nextName);
      await expect(storageWarning).toBeVisible();
      await title.press('Enter');
      expect((await nextSave).status()).toBe(200);
      await expect(page.getByText('Saving…', { exact: true })).toHaveCount(0);
      await expect(storageWarning).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: 'Review the current server version', exact: true }),
      ).toHaveCount(0);
      expect(patchCalls).toBe(2);
      const returnTo = page.url(),
        marker = crypto.randomUUID();
      await page.evaluate((value) => {
        (window as unknown as { savedPlanDocument: string }).savedPlanDocument = value;
      }, marker);
      let ready = false,
        continuations = 0,
        dialogs = 0;
      page.on('dialog', (dialog) => {
        dialogs++;
        void dialog.dismiss();
      });
      const continuation = await localContinuation(returnTo, () => {
        ready = true;
        continuations++;
      });
      await page.route('**/api/v1/me', (route) =>
        ready
          ? route.continue()
          : route.fulfill({
              status: 409,
              json: {
                error: {
                  code: 'GLIDE_HANDOFF_REQUIRED',
                  message: 'Finish shared sign-in',
                  details: { continuation_url: continuation },
                },
              },
            }),
      );
      expect((await revalidateOnVisibility(page, '/api/v1/me')).status()).toBe(409);
      await expect.poll(() => continuations).toBe(1);
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { savedPlanDocument?: string }).savedPlanDocument,
          ),
        )
        .toBeUndefined();
      await expect(page).toHaveURL(returnTo);
      await expect(title).toHaveValue(nextName);
      expect(dialogs).toBe(0);
    } finally {
      release();
    }
  });
}

for (const surface of creationSurfaces.filter((item) => item.path !== 'tasks')) {
  test(`${surface.noun} creation sends nothing until the exact frozen attempt is stored`, async ({
    page,
  }) => {
    test.skip(phase === 'before', 'Exact create storage preflight is new');
    await login(page);
    await page.goto('/' + surface.path + '/new');
    const title =
      surface.path === 'projects'
        ? page.getByPlaceholder('Project name', { exact: true })
        : page.getByRole('textbox', { name: 'Title', exact: true });
    await page.evaluate(() => {
      const state = window as unknown as {
        blockCreateStorage: boolean;
        blockedCreateAttempt?: { key: string; input: unknown };
      };
      state.blockCreateStorage = true;
      const setSession = Storage.prototype.setItem.bind(sessionStorage),
        setLocal = Storage.prototype.setItem.bind(localStorage);
      Storage.prototype.setItem = function (key, value) {
        if (
          state.blockCreateStorage &&
          /^(plan-draft:|input-draft:|tickets-recovery-v1:)/.test(key)
        ) {
          try {
            const record = JSON.parse(value) as {
              value?: string;
              attempt?: { key: string; input: unknown };
            };
            const draft =
              typeof record.value === 'string'
                ? (JSON.parse(record.value) as typeof record)
                : record;
            if (draft.attempt) state.blockedCreateAttempt = draft.attempt;
          } catch {
            /* The fixture records only the attempted draft payload. */
          }
          throw new DOMException('Synthetic full draft storage', 'QuotaExceededError');
        }
        return (this === localStorage ? setLocal : setSession)(key, value);
      };
    });
    await title.fill('Stored request for ' + surface.noun);
    const keys: string[] = [],
      bodies: unknown[] = [];
    await page.route('**/api/v1/' + surface.api, (route) => {
      if (route.request().method() === 'POST') {
        keys.push(route.request().headers()['idempotency-key']);
        bodies.push(route.request().postDataJSON());
      }
      return route.continue();
    });
    await page.getByRole('button', { name: 'Create ' + surface.noun, exact: true }).click();
    await expect(
      page.getByText('Creation is paused until this exact request can be saved', { exact: false }),
    ).toBeVisible();
    expect(keys).toHaveLength(0);
    const attempt = await page.evaluate(
      () =>
        (window as unknown as { blockedCreateAttempt: { key: string; input: unknown } })
          .blockedCreateAttempt,
    );
    expect(attempt.key).toMatch(/^[a-f0-9-]{36}$/);
    const resume = surface.path === 'projects' ? await holdPlanningHandoff(page) : undefined;
    await page.evaluate(() => {
      (window as unknown as { blockCreateStorage: boolean }).blockCreateStorage = false;
    });
    await resume?.();
    await expect(title).toHaveValue('Stored request for ' + surface.noun);
    const retryName =
      surface.path === 'projects' ? 'Retry creation' : 'Retry creating ' + surface.noun;
    await page.getByRole('button', { name: retryName, exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/' + surface.path + '/[a-f0-9-]{36}$'));
    expect(keys).toEqual([attempt.key]);
    expect(bodies).toEqual([attempt.input]);
  });
}

test('a native stale label rejection lets the user remove the unavailable label', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Native INVALID_REFERENCE recovery is new');
  await login(page);
  await page.goto('/tasks/new');
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Native stale label recovery');
  await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((name) => name.startsWith('ticket-new:'))!;
    const stored = JSON.parse(sessionStorage.getItem(key)!) as { value: string };
    const draft = JSON.parse(stored.value) as { label_ids: string[] };
    draft.label_ids = [crypto.randomUUID()];
    for (const name of Object.keys(localStorage)) {
      if (!name.startsWith('tickets-recovery-v1:')) continue;
      const item = JSON.parse(localStorage.getItem(name)!) as { key: string };
      if (item.key === key) localStorage.removeItem(name);
    }
    sessionStorage.setItem(key, JSON.stringify(draft));
  });
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Labels', exact: true })).toContainText(
    'Unavailable label',
  );
  const rejected = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/issues' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  const response = await rejected;
  expect(response.status()).toBe(422);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
    'INVALID_REFERENCE',
  );
  await expect(title).toBeEditable();
  await page.getByRole('combobox', { name: 'Labels', exact: true }).click();
  await page.getByRole('option', { name: 'Unavailable label', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[a-f0-9-]{36}$/);
});

test('session-only receipt remains visible after navigation and reload until recovery history is saved', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Receipt-only recovery obligation is new');
  await login(page);
  await page.goto('/tasks/new');
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Old durable ancestor');
  const blockReceipts = () => {
    const state = window as unknown as { blockReceiptStorage: boolean };
    state.blockReceiptStorage = true;
    const setSession = Storage.prototype.setItem.bind(sessionStorage),
      setLocal = Storage.prototype.setItem.bind(localStorage);
    Storage.prototype.setItem = function (key, value) {
      if (
        this === localStorage &&
        key.startsWith('tickets-recovery-v1:') &&
        state.blockReceiptStorage
      )
        throw new DOMException('Synthetic full recovery storage', 'QuotaExceededError');
      return (this === localStorage ? setLocal : setSession)(key, value);
    };
  };
  await page.addInitScript(blockReceipts);
  await page.evaluate(blockReceipts);
  await title.fill('Confirmed descendant');
  await page.getByRole('button', { name: 'Create task', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[a-f0-9-]{36}$/);
  const notice = page.getByRole('complementary', { name: 'Recovery history', exact: true });
  await expect(notice).toContainText('Keep this tab open and retry saving');
  page.on('dialog', (dialog) => void dialog.accept());
  await page.reload();
  await expect(notice).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { blockReceiptStorage: boolean }).blockReceiptStorage = false;
  });
  await notice.getByRole('button', { name: 'Retry saving recovery history', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await page.goto('/tasks/new');
  await expect(title).toHaveValue('');
});

test('sign-out names document drafts and keeps known kinds when another store cannot be checked', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Accurate draft inventory is new');
  await login(page);
  await page.goto('/documents/new');
  await page
    .getByRole('textbox', { name: 'Title', exact: true })
    .fill('Document-only private draft');
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await signOut.click();
  const dialog = page.getByRole('dialog', {
    name: 'Sign out and remove saved drafts?',
    exact: true,
  });
  await expect(dialog).toContainText('document drafts');
  await expect(dialog).not.toContainText('comments');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => {
    const sessionKey = Storage.prototype.key.bind(sessionStorage),
      localKey = Storage.prototype.key.bind(localStorage);
    Storage.prototype.key = function (index) {
      if (this === localStorage)
        throw new DOMException('Synthetic inaccessible inventory', 'SecurityError');
      return (this === localStorage ? localKey : sessionKey)(index);
    };
  });
  await signOut.click();
  await expect(dialog).toContainText('document drafts');
  await expect(dialog).toContainText('may contain more saved drafts');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    'Document-only private draft',
  );
});

test('an unrelated subscription request cannot lock or mislabel the link dialog', async ({
  page,
}) => {
  test.skip(phase === 'before', 'Relation-specific progress ownership is new');
  await page.clock.install();
  await login(page);
  const issuePath = await openFirstTask(page);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**' + issuePath + '/subscription', async (route) => {
    await held;
    return route.continue();
  });
  await page.getByRole('button', { name: /^(Unsubscribe|Subscribe)$/ }).click();
  await page.getByRole('button', { name: 'Link task', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Link a task', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Wait for the result', { exact: false })).toHaveCount(0);
  await expect(
    dialog.getByText('Waiting for the subscription change.', { exact: false }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('textbox', { name: 'Target task key', exact: true }),
  ).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Link task', exact: true })).toBeDisabled();
  await page.route('**' + issuePath, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          status: 404,
          json: { error: { code: 'NOT_FOUND', message: 'Synthetic task unavailable' } },
        })
      : route.continue(),
  );
  await page.clock.fastForward(16000);
  expect((await revalidateOnVisibility(page, issuePath)).status()).toBe(404);
  await expect(
    dialog.getByText('Linking is paused because this task cannot be confirmed.', { exact: false }),
  ).toBeVisible();
  await expect(
    dialog.getByText('Waiting for the subscription change.', { exact: false }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  const finished = page.waitForResponse(
    (response) => new URL(response.url()).pathname === issuePath + '/subscription',
  );
  release();
  await finished;
});
