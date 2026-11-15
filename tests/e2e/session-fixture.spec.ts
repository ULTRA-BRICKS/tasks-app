/** Exercises login diagnostics and the run-wide fixture session (session-fixture.ts) in a real browser. */
import { test, expect, type Browser } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { login, signIn } from './session-fixture';
import { sessionFile, type SavedSession } from './session-state';

// signIn always submits the form: login() would reuse the run's saved session and skip it.
for (const [status, code] of [
  [401, 'INVALID_CREDENTIALS'],
  [429, 'RATE_LIMITED'],
] as const) {
  test(`login reports HTTP ${status} and its server error`, async ({ page }, info) => {
    await page.route('**/api/auth/login', (route) =>
      route.fulfill({ status, json: { error: { code, message: 'Synthetic login rejection' } } }),
    );
    await expect(signIn(page)).rejects.toThrow(new RegExp(`HTTP ${status}.*${code}`));
    await expect(page.getByText('Synthetic login rejection')).toBeVisible();
    await page.screenshot({ path: info.outputPath('rejected-login.png') });
  });
}

/** Runs login() in a new context, as a restarted worker would, and counts its sign-in requests. */
async function loginInNewContext(browser: Browser, baseURL: string | undefined) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  let signIns = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/login')
      signIns++;
  });
  await login(page);
  return { context, page, signIns };
}

async function readSession(): Promise<SavedSession> {
  return JSON.parse(await readFile(sessionFile(), 'utf8'));
}
const tokenOf = (saved: SavedSession) =>
  saved.cookies.find((cookie) => cookie.name === 'tickets_session')?.value;

test('a new context reuses the run session, and a rejected one costs exactly one sign-in', async ({
  browser,
  baseURL,
}) => {
  const first = await loginInNewContext(browser, baseURL);
  const saved = await readSession();
  expect(tokenOf(saved)).toBeTruthy();
  await first.context.close();

  const reused = await loginInNewContext(browser, baseURL);
  expect(reused.signIns).toBe(0);
  await reused.context.close();

  // An unknown token gets the same 401 as a revoked session, without signing out the run's
  // session that other tests may be using.
  const unknown = 'synthetic-unknown-session';
  await writeFile(
    sessionFile(),
    JSON.stringify({
      ...saved,
      cookies: saved.cookies.map((cookie) =>
        cookie.name === 'tickets_session' ? { ...cookie, value: unknown } : cookie,
      ),
    }),
  );
  const replaced = await loginInNewContext(browser, baseURL);
  expect(replaced.signIns).toBe(1);
  expect(tokenOf(await readSession())).not.toBe(unknown);
  await replaced.context.close();
});
