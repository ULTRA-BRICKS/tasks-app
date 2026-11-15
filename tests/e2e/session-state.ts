/**
 * The synthetic demo session shared by every Playwright worker of one run (docs/AGENT-SESSION-SAFETY.md #8).
 *
 * Playwright starts a fresh worker after every failure and for every retry. A session kept only in
 * worker memory made each of those workers sign in again, and the real login limiter (12 per
 * 15 minutes) then rejected every later spec with HTTP 429. The run's global setup creates a
 * private directory for this file and removes it afterwards; the file never lives in the repository.
 *
 * Browser-free on purpose so tests/unit can check the reuse rules without Playwright.
 */
import type { Cookie } from '@playwright/test';
import { join } from 'node:path';

/** The browser context's cookies for one origin. localStorage holds per-test drafts and
 * preferences, not the session, so it is not carried into other tests. */
export type SavedSession = { origin: string; cookies: Cookie[] };

export const SESSION_DIR_ENV = 'TASKS_E2E_SESSION_DIR';

export function sessionFile(env: Record<string, string | undefined> = process.env) {
  const dir = env[SESSION_DIR_ENV];
  if (!dir) throw new Error(`${SESSION_DIR_ENV} is unset: run Playwright with its global setup`);
  return join(dir, 'demo-session.json');
}

// A leading dot marks a domain cookie; the synthetic server sets host-only cookies.
const forHost = (cookie: Cookie, host: string) => cookie.domain.replace(/^\./, '') === host;

/** The part of a context's storage state that may sign another context of this run in. */
export function savedSession(state: { cookies: Cookie[] }, baseURL: string): SavedSession {
  const { origin, hostname } = new URL(baseURL);
  return { origin, cookies: state.cookies.filter((cookie) => forHost(cookie, hostname)) };
}

/** Cookies to try for `baseURL`, or null when the saved session belongs elsewhere or has expired. */
export function reusableCookies(
  saved: SavedSession | undefined,
  baseURL: string,
  now = Date.now(),
): Cookie[] | null {
  const { origin, hostname } = new URL(baseURL);
  if (saved?.origin !== origin) return null;
  const cookies = saved.cookies.filter(
    // Playwright reports a cookie without an expiry as `expires: -1`.
    (cookie) => forHost(cookie, hostname) && (cookie.expires === -1 || cookie.expires * 1000 > now),
  );
  return cookies.length ? cookies : null;
}
