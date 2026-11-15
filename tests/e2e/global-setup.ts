import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_DIR_ENV } from './session-state';

/**
 * One private session directory per Playwright run, so the run's single web server and its
 * workers share a session; scripts/test-e2e.mjs starts a fresh server, and so a fresh run, per
 * browser. Workers inherit the variable; the returned function is Playwright's global teardown.
 */
export default async function globalSetup() {
  const dir = await mkdtemp(join(tmpdir(), 'tasks-e2e-session-'));
  process.env[SESSION_DIR_ENV] = dir;
  return () => rm(dir, { recursive: true, force: true });
}
