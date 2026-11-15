import { expect, test, type Page } from '@playwright/test';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { reusableCookies, savedSession, sessionFile, type SavedSession } from './session-state';

async function readSaved(file: string): Promise<SavedSession | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Submits the demo user's real sign-in form; any HTTP failure, the limiter's 429 included, throws. */
async function submitSignIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill('demo@example.test');
  await page.getByLabel('Password', { exact: true }).fill('local-demo-password');
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/auth/login' &&
        response.request().method() === 'POST',
    ),
    page.getByRole('button', { name: 'Continue', exact: true }).click(),
  ]);
  if (!response.ok())
    throw new Error(
      `Fixture login failed (HTTP ${response.status()}): ${(await response.text()).slice(0, 500)}`,
    );
}

/** Signs the demo user in through the real form and waits for the task list. */
export async function signIn(page: Page) {
  await submitSignIn(page);
  await expect(page.getByTestId('issue-row').first()).toBeVisible();
}

/**
 * Reuses this run's synthetic fixture session, without disabling the real authentication rate
 * limiter: a worker restarted after a failure or for a retry validates the saved session instead
 * of signing in again (session-state.ts). Only a session the server rejects (401) is replaced
 * by one real sign-in; any other answer throws and keeps the saved session for the next worker.
 */
export async function login(page: Page) {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error('The fixture session needs the project baseURL');
  const file = sessionFile();
  const cookies = reusableCookies(await readSaved(file), baseURL);
  if (cookies) {
    await page.context().addCookies(cookies);
    const me = await page.request.get('/api/v1/me');
    if (me.ok()) {
      await page.goto('/issues');
      await expect(page.getByTestId('issue-row').first()).toBeVisible();
      return;
    }
    if (me.status() !== 401)
      throw new Error(`Fixture session check failed (HTTP ${me.status()}); the session is kept`);
    await page.context().clearCookies();
  }
  await rm(file, { force: true });
  await submitSignIn(page);
  // Saved before the list renders, and from the cookie jar rather than storageState(), which
  // would read localStorage through the renderer: a stalled first render must not cost the next
  // worker a sign-in. Written whole and renamed, so a stopped worker never leaves a torn file.
  const pending = file + '.' + process.pid;
  await writeFile(
    pending,
    JSON.stringify(savedSession({ cookies: await page.context().cookies() }, baseURL)),
    { mode: 0o600 },
  );
  await rename(pending, file);
  await expect(page.getByTestId('issue-row').first()).toBeVisible();
}
/** Longer than the 340 ms hold threshold (HOLD_DELAY in src/shared/lib/press-hold.ts). */
export const PAST_HOLD_MS = 450;
/** Replaces the page's clipboard; each write lands in `document.documentElement.dataset.copied`. */
export function stubClipboard(page: Page) {
  return page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.documentElement.dataset.copied = text;
        },
      },
    }),
  );
}
