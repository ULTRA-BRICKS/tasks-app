// UB-132 CI fixture evidence on one fixture issue and task page: the genuine legacy signed notice
// (legacy-before), the real Linear-side re-signed source projection (canonical-source-projection),
// the native header-removal output (native-cleanup), and the canonical source route resolved
// in-app (source-route). Not production acceptance. Provenance is fail-closed (see
// ../unit/signed-notice-evidence.mjs): every artifact is read back before it is recorded, and a
// provenance failure fails the test. It also records the gaps.
import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SIGNED_NOTICE_BROWSERS,
  SIGNED_NOTICE_INVARIANTS,
  SIGNED_NOTICE_SCREENSHOTS,
  captureArtifact,
  evidenceDirProblems,
  finalizeEvidence,
  parseSignedNoticeReceipt,
  persistProvenance,
  runBounded,
  runBoundedLimitMs,
  type SignedNoticeArtifact,
  type SignedNoticeCheck,
  type SignedNoticePhase,
  type SignedNoticePhaseName,
  type SignedNoticeProvenance,
  type SignedNoticeReceipt,
} from '../unit/signed-notice-evidence.mjs';
import { login } from './session-fixture';

const OLD = 'https://tasks-ultrabricks.vercel.app';
const helper = fileURLToPath(
  new URL('../unit/signed-notice-migration-fixture.mjs', import.meta.url),
);
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const HELPER_TIMEOUT_MS = 20000;
const GIT_TIMEOUT_MS = 10000;
// An allowance, not a measured bound: login, the Linear import requests, the page loads,
// readbacks and PATCHes of the four phases, and four full-page screenshots.
const BROWSER_PHASES_MS = 60000;
// Playwright's default 30 s test timeout can end the test body before a failing helper or git
// run settles; the body would then be abandoned and no failed-or-incomplete provenance written.
// So the timeout covers both runs' bounded supervision (runBoundedLimitMs: deadline, grace period
// and three REAP_MS waits) plus the browser allowance.
const TEST_TIMEOUT_MS =
  runBoundedLimitMs(HELPER_TIMEOUT_MS) + runBoundedLimitMs(GIT_TIMEOUT_MS) + BROWSER_PHASES_MS;

async function navigateWithinApp(page: Page, path: string) {
  await page.evaluate((nextPath) => {
    history.pushState({}, '', nextPath);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

type ProvenanceCommon = Omit<SignedNoticeProvenance, 'status' | 'error' | 'helper'>;

// Gap (f): the native key this server recorded in the source-route phase, if it got that far.
function nativeKeyGapFor(phases: SignedNoticePhase[]): string {
  const routePhase = phases.find((entry) => entry.phase === 'source-route');
  return routePhase?.phase !== 'source-route'
    ? 'This server recorded no native key: the run ended before the source-route phase.'
    : routePhase.e2eNativeKeyEqualsSourceIdentifier
      ? `This server's native key ${routePhase.e2eNativeKey} equals the source identifier (recorded e2eNativeKeyEqualsSourceIdentifier: true).`
      : `This server's native key ${routePhase.e2eNativeKey} differs from the source identifier ${routePhase.sourceIdentifier} (recorded e2eNativeKeyEqualsSourceIdentifier: false).`;
}

function ciEnvironment(env: NodeJS.ProcessEnv): SignedNoticeProvenance['ci'] {
  return {
    CI: env.CI ?? null,
    GITHUB_SHA: env.GITHUB_SHA ?? null,
    GITHUB_RUN_ID: env.GITHUB_RUN_ID ?? null,
    GITHUB_SERVER_URL: env.GITHUB_SERVER_URL ?? null,
    GITHUB_REPOSITORY: env.GITHUB_REPOSITORY ?? null,
  };
}

// A passed body must have produced a helper receipt; a failed one records its error.
function provenanceFor(
  completed: boolean,
  failure: unknown,
  helperReceipt: SignedNoticeReceipt | null,
  common: ProvenanceCommon,
): SignedNoticeProvenance {
  if (completed) {
    if (!helperReceipt) throw new Error('the test body passed without a helper receipt');
    return { status: 'passed', error: null, helper: helperReceipt, ...common };
  }
  return {
    status: 'failed-or-incomplete',
    error:
      failure instanceof Error
        ? failure.message
        : (JSON.stringify(failure) ?? 'non-serializable failure'),
    helper: helperReceipt,
    ...common,
  };
}

test('a legacy signed notice migrates to the canonical origin without touching business text', async ({
  page,
  browserName,
}, testInfo) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const record: { phases: SignedNoticePhase[]; checks: SignedNoticeCheck[] } = {
    phases: [],
    checks: [],
  };
  const artifacts: SignedNoticeArtifact[] = [];
  const check = (phase: SignedNoticeCheck['phase'], name: string, value: boolean) => {
    record.checks.push({ phase, name, value });
    expect(value, phase + ': ' + name).toBe(true);
  };
  // Throws unless the screenshot exists and is non-empty; its digest is of the bytes read back.
  const shot = async (name: string) => {
    await page.screenshot({ path: testInfo.outputPath(name), fullPage: true });
    const artifact = captureArtifact(testInfo.outputDir, name);
    artifacts.push(artifact);
    return artifact;
  };
  let receipt: SignedNoticeReceipt | null = null;
  let outcome: { ok: true } | { ok: false; error: unknown } = { ok: true };
  try {
    expect(process.versions.bun, 'the helper needs bun:sqlite').toBeTruthy();
    const teamKey = 'SN' + Math.random().toString(36).slice(2, 8).toUpperCase();
    const child = await runBounded(process.execPath, [helper], {
      input: JSON.stringify({ teamKey }),
      timeoutMs: HELPER_TIMEOUT_MS,
    });
    expect(child.status, child.stderr).toBe(0);
    const parsed = parseSignedNoticeReceipt(JSON.parse(child.stdout));
    receipt = parsed;
    const { source, hashes, original } = parsed;
    for (const name of SIGNED_NOTICE_INVARIANTS)
      check('helper', name, parsed.invariants[name] === true);

    await login(page);
    const headers = { Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' };
    const post = async (path: string, data?: unknown) => {
      const r = await page.request.post(path, { headers, data });
      expect(r.status(), path).toBeLessThan(300);
      return r.json();
    };
    const run = (await post('/api/v1/imports/linear', { manifest: source.manifest })).id;
    for (const [collection, records] of Object.entries(source.data))
      if (records.length)
        await post('/api/v1/imports/linear/' + run + '/records', { collection, records });
    const plan = await post('/api/v1/imports/linear/' + run + '/plan');
    await post('/api/v1/imports/linear/' + run + '/apply', { plan_hash: plan.plan_hash });
    const reference = await page.request.get(
      '/api/v1/task-references/linear/' + source.ids.org + '/' + source.ids.issue,
    );
    expect(reference.status()).toBe(200);
    const task = (await reference.json()).task;
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    const description = page.getByRole('textbox', { name: 'Description', exact: true });
    const oldOriginLinks = description.locator(`a[href^="${OLD}"]`);
    const businessQuote = description.getByText('User quote that must survive');
    const readback = async () => (await page.request.get('/api/v1/issues/' + task.id)).json();
    const patchDescription = async (version: unknown, text: string) => {
      const r = await page.request.patch('/api/v1/issues/' + task.id, {
        headers,
        data: { version, description: text },
      });
      expect(r.ok(), 'PATCH description').toBeTruthy();
      await page.reload();
      await expect(title).toHaveValue(task.title);
      return readback();
    };

    // legacy-before: the genuine legacy signed notice, as the old origin emitted it. The signed
    // code is the real source identifier of the containing Linear issue.
    let phase: SignedNoticePhaseName = 'legacy-before';
    await page.goto('/tasks/' + task.id);
    await expect(title).toHaveValue(task.title);
    await expect(description).toContainText('Managed in Tasks-app');
    const legacyLink = description.getByRole('link', { name: original.code, exact: true });
    await expect(legacyLink).toHaveAttribute('href', OLD + '/tasks/' + original.code);
    const beforeIssue = await readback();
    check(phase, 'readbackIsLegacyNotice', sha256(beforeIssue.description) === hashes.legacyNotice);
    const beforeShot = await shot('signed-notice-before.png');
    record.phases.push({
      phase: 'legacy-before',
      label: 'genuine legacy signed notice rendered in the Tasks issue UI',
      signedCode: original.code,
      readbackSha256: sha256(beforeIssue.description),
      url: page.url(),
      screenshot: beforeShot,
    });

    // canonical-source-projection: exact transformOriginText output on the same issue.
    phase = 'canonical-source-projection';
    const canonicalIssue = await patchDescription(
      beforeIssue.version,
      parsed.canonicalLinearDescription,
    );
    await expect(description).toContainText('Acceptance notes');
    const openLink = description.getByRole('link', { name: 'Open task in Tasks-app', exact: true });
    const recordLink = description.getByRole('link', { name: 'Migration record', exact: true });
    const canonicalSha = sha256(canonicalIssue.description);
    check(
      phase,
      'readbackIsCanonicalProjection',
      canonicalSha === hashes.canonicalLinearDescription,
    );
    check(
      phase,
      'helperStringMatchesHash',
      canonicalSha === sha256(parsed.canonicalLinearDescription),
    );
    check(
      phase,
      'openLinkIsCanonical',
      (await openLink.getAttribute('href')) === parsed.canonicalLink,
    );
    check(
      phase,
      'migrationRecordLinkIsSigned',
      ((await recordLink.getAttribute('href')) ?? '').startsWith(
        parsed.canonicalLink + '#tasks-linear-migration-v1.',
      ),
    );
    check(phase, 'noOldOriginLink', (await oldOriginLinks.count()) === 0);
    check(phase, 'businessQuoteVisible', await businessQuote.isVisible());
    check(
      phase,
      'acceptanceNotesVisible',
      await description.getByText('Acceptance notes').isVisible(),
    );
    check(phase, 'titleUnchanged', canonicalIssue.title === beforeIssue.title);
    const canonicalShot = await shot('signed-notice-canonical-source.png');
    record.phases.push({
      phase: 'canonical-source-projection',
      label:
        'renders the exact source-projection fixture bytes returned by the real transformOriginText (Linear-side re-sign) through the ordinary Tasks issue UI; NOT a production Linear mutation and not a Linear UI rendering',
      readbackSha256: canonicalSha,
      url: page.url(),
      screenshot: canonicalShot,
    });

    // native-cleanup: native originMaintenance header-removal output on the same issue.
    phase = 'native-cleanup';
    const cleanIssue = await patchDescription(canonicalIssue.version, parsed.after);
    await expect(description).toContainText('Acceptance notes');
    check(phase, 'noticeGone', (await description.getByText('Managed in Tasks-app').count()) === 0);
    check(phase, 'noLegacyLink', (await oldOriginLinks.count()) === 0);
    check(phase, 'businessQuoteVisible', await businessQuote.isVisible());
    check(phase, 'titleUnchanged', cleanIssue.title === beforeIssue.title);
    check(phase, 'readbackIsNativeCleanup', sha256(cleanIssue.description) === hashes.after);
    const cleanupShot = await shot('signed-notice-native-cleanup.png');
    record.phases.push({
      phase: 'native-cleanup',
      label:
        'native originMaintenance header-removal output rendered in the Tasks issue UI; distinct from the Linear-side source re-sign',
      readbackSha256: sha256(cleanIssue.description),
      url: page.url(),
      screenshot: cleanupShot,
    });

    // source-route: the canonical Linear header path resolves to this server's native task.
    phase = 'source-route';
    const route = new URL(parsed.canonicalLink).pathname;
    await page.goto('/tasks');
    await navigateWithinApp(page, route);
    await expect(page).toHaveURL(new RegExp('/tasks/' + task.id + '$'));
    await expect(title).toHaveValue(task.title);
    check(phase, 'resolvesToNativeTask', new URL(page.url()).pathname === '/tasks/' + task.id);
    check(phase, 'sourceIdDiffersFromNativeId', source.ids.issue !== task.id);
    const routeShot = await shot('signed-notice-source-link.png');
    record.phases.push({
      phase: 'source-route',
      label: 'canonical source-aware link path resolved in-app to the e2e native task',
      route,
      url: page.url(),
      sourceIssueId: source.ids.issue,
      e2eNativeTaskId: task.id,
      signedCode: original.code,
      sourceIdentifier: parsed.sourceIdentifier,
      // Recorded, not asserted: this server imports without renumbering unless the key is taken,
      // so its native key is whatever the import produced; gap (f) reports the recorded value.
      e2eNativeKey: cleanIssue.key,
      e2eNativeKeyEqualsSourceIdentifier: cleanIssue.key === parsed.sourceIdentifier,
      helperNativeKey: parsed.nativeKey,
      screenshot: routeShot,
    });
    expect(artifacts.map((artifact) => artifact.file)).toEqual([...SIGNED_NOTICE_SCREENSHOTS]);
  } catch (caught) {
    outcome = { ok: false, error: caught };
  }
  const completed = outcome.ok;
  const failure = outcome.ok ? null : outcome.error;
  const helperReceipt = receipt;
  const env = process.env;
  await finalizeEvidence(outcome, async () => {
    // A missing commit makes the evidence unattributable, so a Git failure fails the test.
    const git = await runBounded('git', ['rev-parse', '--verify', 'HEAD'], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (git.status !== 0)
      throw new Error(`git rev-parse --verify HEAD exited ${git.status}: ${git.stderr.trim()}`);
    const browser = SIGNED_NOTICE_BROWSERS.find((name) => name === browserName);
    if (!browser) throw new Error(`signed-notice evidence does not support ${browserName}`);
    const nativeKeyGap = nativeKeyGapFor(record.phases);
    const common = {
      scope: 'CI fixture, not production; post-merge production acceptance remains pending',
      ciHead: git.stdout.trim(),
      ci: ciEnvironment(env),
      browser,
      artifacts,
      phases: record.phases,
      checks: record.checks,
      gaps: [
        `(a) The migration ran in a separate fixture database (${helperReceipt?.dialect ?? 'unknown'}); this server's legacy-before row was written by its own Linear import API (/api/v1/imports/linear/<run>/apply) from the helper's source data, and its canonical-source-projection and native-cleanup rows by ordinary PATCHes of the exact helper output bytes; each phase's readback is linked by sha256.`,
        '(b) PostgreSQL is not exercised in this browser path; tests/postgres/signed-notice-migration.test.mjs covers the helper on PostgreSQL in CI.',
        '(c) No production or live call; the separate live proof held at root is not mixed in.',
        '(d) The CLI has no built-in production default in the repository.',
        '(e) The canonical-source phase renders source-projection bytes in the Tasks UI; it is not a Linear mutation or Linear UI rendering.',
        `(f) The helper database renumbers the native key away from the source identifier (explicit fixture renumbering). ${nativeKeyGap} Only the source UUID versus native id difference is asserted here.`,
      ],
    };
    const provenance = provenanceFor(completed, failure, helperReceipt, common);
    mkdirSync(testInfo.outputDir, { recursive: true });
    persistProvenance(testInfo.outputDir, provenance, { browser });
    if (completed) expect(evidenceDirProblems(testInfo.outputDir, { browser })).toEqual([]);
  });
});
