import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { login } from './session-fixture';
import { teamSourceFixture } from '../unit/linear-import-fixture.mjs';
import { collections } from '../../packages/imports/linear-source.mjs';

async function difference(page: Page, label: string, local: string, server: string) {
  const group = page
    .getByRole('region', { name: 'Resolve conflict', exact: true })
    .getByRole('group', { name: label + ' difference', exact: true });
  await expect(group).toBeVisible();
  await expect(group.locator('dt')).toHaveText(['Your draft', 'On server']);
  await expect(group.locator('dd')).toHaveText([local, server]);
}
async function comparisonEvidence(page: Page, info: TestInfo, name: string) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
  const comparison = page.locator('.plan-conflict-comparison');
  expect(
    await comparison
      .locator('dd')
      .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth <= node.clientWidth)),
  ).toBe(true);
  const path = info.outputPath('glide-signin-after-' + name + '.png');
  await page.screenshot({ path, fullPage: true });
  await info.attach('Planning conflict comparison', { path, contentType: 'image/png' });
  let servedBuild: { mode: string; indexSha256?: string } = { mode: 'development' };
  if (process.env.E2E_BUILT_ASSETS === '1') {
    const actual = await (await page.request.get('/')).text();
    expect(actual).toBe(await readFile('dist/index.html', 'utf8'));
    expect(actual).not.toContain('/@vite/client');
    servedBuild = { mode: 'dist', indexSha256: createHash('sha256').update(actual).digest('hex') };
  }
  await writeFile(
    info.outputPath('glide-signin-provenance.json'),
    JSON.stringify(
      {
        phase: 'after',
        source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        servedBuild,
        browser: info.project.name,
        test: info.title,
        viewport: page.viewportSize(),
        fixture:
          'Native demo session, native versioned API writes and HTTP 409; no injected positive identity',
      },
      null,
      2,
    ),
  );
}
for (const width of [320, 390]) {
  test(
    'project property conflicts show both full-snapshot values at ' + width + 'px',
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await login(page);
      const catalog: { teams: { id: string }[]; people: { id: string; name: string }[] } = await (
        await page.request.get('/api/v1/catalog')
      ).json();
      const actor: { id: string } = await (await page.request.get('/api/v1/me')).json();
      const person = catalog.people.find((row) => row.id === actor.id);
      if (!person) throw new Error('The native actor is missing from the permitted people catalog');
      const name = 'Property comparison ' + crypto.randomUUID();
      const localDescription = 'Local notes\nhttps://example.test/' + 'long-segment'.repeat(35);
      const serverDescription = 'Updated team notes';
      const seeded = await page.request.post('/api/v1/projects', {
        headers: { 'x-tickets-csrf': '1' },
        data: {
          name,
          description: localDescription,
          team_ids: [catalog.teams[0].id],
          start_date: '2026-12-01',
          target_date: '2026-12-15',
          status: 'planned',
          health: 'on_track',
          lead_id: null,
        },
      });
      expect(seeded.status()).toBe(201);
      const project: { id: string; version: number } = await seeded.json();
      const path = '/api/v1/projects/' + project.id;
      await page.goto('/projects/' + project.id);
      await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(name);
      const remote = await page.request.patch(path, {
        headers: { 'x-tickets-csrf': '1' },
        data: {
          version: project.version,
          description: serverDescription,
          start_date: '2026-12-03',
          target_date: '2026-12-20',
          status: 'in_progress',
          health: 'at_risk',
          lead_id: actor.id,
        },
      });
      expect(remote.status()).toBe(200);
      await page.getByRole('combobox', { name: 'Project health', exact: true }).click();
      const rejected = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && new URL(response.url()).pathname === path,
      );
      await page.getByRole('option', { name: 'off track', exact: true }).click();
      expect((await rejected).status()).toBe(409);
      await difference(page, 'Description', localDescription, serverDescription);
      await difference(page, 'Start date', '2026-12-01', '2026-12-03');
      await difference(page, 'Target date', '2026-12-15', '2026-12-20');
      await difference(page, 'Status', 'planned', 'in progress');
      await difference(page, 'Health', 'off track', 'at risk');
      const conflict = page.getByRole('region', { name: 'Resolve conflict', exact: true });
      const lead = conflict.getByRole('group', { name: 'Lead difference', exact: true });
      await expect(lead).toContainText('Unassigned');
      await expect(lead).toContainText(person.name);
      await expect(lead).not.toContainText(actor.id);
      await expect(
        conflict.getByRole('group', { name: 'Name difference', exact: true }),
      ).toHaveCount(0);
      await expect(
        conflict.getByRole('button', { name: 'Use server version', exact: true }),
      ).toBeEnabled();
      await expect(
        conflict.getByRole('button', { name: 'Keep my draft and retry', exact: true }),
      ).toBeEnabled();
      await comparisonEvidence(page, info, 'project-conflict-' + width);
      page.once('dialog', (dialog) => dialog.accept());
      await conflict.getByRole('button', { name: 'Use server version', exact: true }).click();
      await expect(conflict).toHaveCount(0);
      await expect(
        page.getByRole('combobox', { name: 'Project health', exact: true }),
      ).toContainText('at risk');
      await expect(page.getByRole('textbox', { name: 'Target date', exact: true })).toHaveValue(
        '2026-12-20',
      );
    },
  );
}
test('cycle conflict exposes the changed end date before retrying the local draft', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const catalog: { teams: { id: string }[] } = await (
    await page.request.get('/api/v1/catalog')
  ).json();
  const name = 'Cycle comparison ' + crypto.randomUUID();
  const seeded = await page.request.post('/api/v1/cycles', {
    headers: { 'x-tickets-csrf': '1' },
    data: { name, team_id: catalog.teams[0].id, start_date: '2026-12-01', end_date: '2026-12-14' },
  });
  expect(seeded.status()).toBe(201);
  const cycle: { id: string; version: number } = await seeded.json();
  const path = '/api/v1/cycles/' + cycle.id;
  await page.goto('/cycles/' + cycle.id);
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(name);
  const remote = await page.request.patch(path, {
    headers: { 'x-tickets-csrf': '1' },
    data: { version: cycle.version, end_date: '2026-12-21' },
  });
  expect(remote.status()).toBe(200);
  const end = page.getByRole('textbox', { name: 'End date', exact: true });
  await end.fill('2026-12-18');
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' && new URL(response.url()).pathname === path,
  );
  await end.press('Enter');
  expect((await rejected).status()).toBe(409);
  await difference(page, 'End date', '2026-12-18', '2026-12-21');
  const conflict = page.getByRole('region', { name: 'Resolve conflict', exact: true });
  await expect(conflict.getByRole('group')).toHaveCount(1);
  await comparisonEvidence(page, info, 'cycle-conflict-390');
  page.once('dialog', (dialog) => dialog.accept());
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' && new URL(response.url()).pathname === path,
  );
  await conflict.getByRole('button', { name: 'Keep my draft and retry', exact: true }).click();
  expect((await saved).status()).toBe(200);
  await expect(conflict).toHaveCount(0);
  await expect(end).toHaveValue('2026-12-18');
});

async function nativeProject(page: Page) {
  await login(page);
  const catalog: { teams: { id: string }[] } = await (
    await page.request.get('/api/v1/catalog')
  ).json();
  const name = 'Planning confirmation ' + crypto.randomUUID();
  const created = await page.request.post('/api/v1/projects', {
    headers: { 'x-tickets-csrf': '1' },
    data: { name, team_ids: [catalog.teams[0].id] },
  });
  expect(created.status()).toBe(201);
  const project: { id: string; version: number } = await created.json();
  await page.goto('/projects/' + project.id);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await expect(title).toHaveValue(name);
  return { ...project, name, path: '/api/v1/projects/' + project.id, title };
}
async function planCopy(page: Page, id: string) {
  return page.evaluate(
    (value) =>
      Object.entries(sessionStorage).find(
        ([key]) => key.startsWith('plan-draft:') && key.endsWith(':projects:' + value),
      ) ?? null,
    id,
  );
}
const uncertainSave = {
  status: 503,
  json: { error: { code: 'TEMPORARY', message: 'Synthetic unconfirmed save response' } },
};
test.describe('planning confirmation with controlled native responses', () => {
  test.use({ serviceWorkers: 'block' });
  test('an uncertain intentional revert survives an old matching read and needs an explicit write decision', async ({
    page,
  }) => {
    const project = await nativeProject(page);
    const sentName = project.name + ' sent A';
    let release: () => void = () => {},
      patchCalls = 0;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**' + project.path, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      patchCalls++;
      if (patchCalls !== 1) return route.continue();
      await held;
      const committed = await route.fetch();
      expect(committed.status()).toBe(200);
      return route.fulfill(uncertainSave);
    });
    try {
      await project.title.fill(sentName);
      await project.title.press('Enter');
      await expect.poll(() => patchCalls).toBe(1);
      const physical = await planCopy(page, project.id);
      expect(physical).not.toBeNull();
      await page.evaluate(() => {
        const setSession = Storage.prototype.setItem.bind(sessionStorage),
          setLocal = Storage.prototype.setItem.bind(localStorage);
        Storage.prototype.setItem = function (key, value) {
          if (this === sessionStorage && key.startsWith('plan-draft:'))
            throw new DOMException('Synthetic blocked planning writes', 'QuotaExceededError');
          return (this === localStorage ? setLocal : setSession)(key, value);
        };
      });
      // This is an intentional revert to the old base while A is still in flight.
      await project.title.fill(project.name);
      await page
        .getByRole('button', { name: 'Back to projects', exact: true })
        .evaluate((button: HTMLButtonElement) => button.click());
      await expect(page).toHaveURL(/\/projects$/);
      await page.locator('a[href="/projects/' + project.id + '"]').click();
      await expect(project.title).toHaveValue(project.name);
      const conflict = page.getByRole('region', { name: 'Resolve conflict', exact: true });
      await expect(conflict).toContainText('Your draft matches these server fields.');
      await project.title.press('Tab');
      expect(patchCalls).toBe(1);
      expect(await planCopy(page, project.id)).toEqual(physical);
      const finished = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === project.path,
      );
      release();
      expect((await finished).status()).toBe(503);
      await page.getByRole('button', { name: 'Check saved changes', exact: true }).click();
      await difference(page, 'Name', project.name, sentName);
      expect(patchCalls).toBe(1);
      page.once('dialog', (dialog) => dialog.accept());
      const deliberate = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === project.path,
      );
      await conflict.getByRole('button', { name: 'Keep my draft and retry', exact: true }).click();
      expect((await deliberate).status()).toBe(200);
      await expect(conflict).toHaveCount(0);
      await expect(project.title).toHaveValue(project.name);
      await expect.poll(() => planCopy(page, project.id)).toBeNull();
      expect(patchCalls).toBe(2);
      const saved: { id: string; name: string; version: number }[] = await (
        await page.request.get('/api/v1/projects')
      ).json();
      expect(saved.find((row) => row.id === project.id)).toMatchObject({
        name: project.name,
        version: project.version + 2,
      });
    } finally {
      release();
    }
  });
  test('a delayed matching read cannot acknowledge a draft after a newer conflicting query result', async ({
    page,
  }) => {
    await page.clock.install();
    const project = await nativeProject(page);
    const sentName = project.name + ' local A',
      remoteName = project.name + ' remote B';
    let release: () => void = () => {},
      holdNextRead = false,
      heldVersion = 0,
      patchCalls = 0;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/v1/projects', async (route) => {
      if (route.request().method() !== 'GET' || !holdNextRead || heldVersion)
        return route.continue();
      const response = await route.fetch();
      const rows: { id: string; name: string; version: number }[] = await response.json();
      const snapshot = rows.find((row) => row.id === project.id);
      expect(snapshot?.name).toBe(sentName);
      heldVersion = snapshot!.version;
      await held;
      return route.fulfill({
        response,
        headers: { ...response.headers(), 'x-glide-test-held': '1' },
      });
    });
    await page.route('**' + project.path, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      patchCalls++;
      const committed = await route.fetch();
      expect(committed.status()).toBe(200);
      holdNextRead = true;
      return route.fulfill(uncertainSave);
    });
    try {
      await project.title.fill(sentName);
      await project.title.press('Enter');
      await expect.poll(() => heldVersion).toBe(project.version + 1);
      const physical = await planCopy(page, project.id);
      expect(physical).not.toBeNull();
      const changed = await page.request.patch(project.path, {
        headers: { 'x-tickets-csrf': '1' },
        data: { name: remoteName, version: heldVersion },
      });
      expect(changed.status()).toBe(200);
      await page.clock.fastForward(16000);
      const freshQuery = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/v1/projects' &&
          response.headers()['x-glide-test-held'] !== '1',
      );
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
      const rows: { id: string; name: string }[] = await (await freshQuery).json();
      expect(rows.find((row) => row.id === project.id)?.name).toBe(remoteName);
      await expect(page.locator('.issue-detail-toolbar .breadcrumb')).toContainText(remoteName);
      const staleRead = page.waitForResponse(
        (response) => response.headers()['x-glide-test-held'] === '1',
      );
      release();
      await (await staleRead).finished();
      await difference(page, 'Name', sentName, remoteName);
      await expect(project.title).toHaveValue(sentName);
      expect(await planCopy(page, project.id)).toEqual(physical);
      expect(patchCalls).toBe(1);
    } finally {
      release();
    }
  });
});

async function nativeImportedLead(page: Page) {
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 6).toUpperCase();
  const source = teamSourceFixture('PC' + suffix);
  const person = source.data.users[0] as { name: string; email: string };
  person.name = 'Imported planning lead ' + suffix;
  person.email = 'planning-lead-' + suffix.toLowerCase() + '@example.test';
  const headers = { Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' };
  const created = await page.request.post('/api/v1/imports/linear', {
    headers,
    data: { manifest: source.manifest },
  });
  expect(created.status()).toBe(201);
  const run: { id: string } = await created.json();
  for (const collection of collections) {
    const records = source.data[collection];
    if (!records.length) continue;
    const staged = await page.request.post('/api/v1/imports/linear/' + run.id + '/records', {
      headers,
      data: { collection, records },
    });
    expect(staged.status()).toBe(200);
  }
  const planned = await page.request.post('/api/v1/imports/linear/' + run.id + '/plan', {
    headers,
  });
  expect(planned.status()).toBe(200);
  const plan: { plan_hash: string } = await planned.json();
  const applied = await page.request.post('/api/v1/imports/linear/' + run.id + '/apply', {
    headers,
    data: { plan_hash: plan.plan_hash },
  });
  expect(applied.status()).toBe(200);
  const catalog: { source_people: { id: string; name: string; source_id: string }[] } = await (
    await page.request.get('/api/v1/catalog')
  ).json();
  const lead = catalog.source_people.find((row) => row.source_id === source.ids.user);
  expect(lead?.name).toBe(person.name);
  if (!lead) throw new Error('The native import did not expose its permitted source person');
  return lead;
}

test('a native imported lead is compared, adopted and retained by a later title save', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const project = await nativeProject(page);
  const lead = await nativeImportedLead(page);
  await page.reload();
  await expect(project.title).toHaveValue(project.name);
  const changed = await page.request.patch(project.path, {
    headers: { 'x-tickets-csrf': '1' },
    data: { version: project.version, lead_id: lead.id },
  });
  expect(changed.status()).toBe(200);
  expect(await changed.json()).toMatchObject({ lead_id: null, lead_source_id: lead.id });
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' && new URL(response.url()).pathname === project.path,
  );
  await page.getByRole('combobox', { name: 'Project health', exact: true }).click();
  await page.getByRole('option', { name: 'off track', exact: true }).click();
  const rejection = await rejected;
  expect(rejection.status()).toBe(409);
  expect((await rejection.json()).error.details.current).toMatchObject({
    lead_id: null,
    lead_source_id: lead.id,
  });
  await difference(page, 'Lead', 'Unassigned', lead.name);
  const conflict = page.getByRole('region', { name: 'Resolve conflict', exact: true });
  await expect(
    conflict.getByRole('group', { name: 'Lead difference', exact: true }),
  ).not.toContainText(lead.id);
  await comparisonEvidence(page, info, 'imported-lead-conflict');
  page.once('dialog', (dialog) => dialog.accept());
  await conflict.getByRole('button', { name: 'Use server version', exact: true }).click();
  await expect(conflict).toHaveCount(0);
  const leadControl = page.getByRole('combobox', { name: 'Project lead', exact: true });
  await expect(leadControl).toContainText(lead.name);
  const renamed = project.name + ' retained lead';
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' && new URL(response.url()).pathname === project.path,
  );
  await project.title.fill(renamed);
  await project.title.press('Enter');
  const acknowledgement = await saved;
  expect(acknowledgement.status()).toBe(200);
  expect(acknowledgement.request().postDataJSON().lead_id).toBe(lead.id);
  expect(await acknowledgement.json()).toMatchObject({
    name: renamed,
    lead_id: null,
    lead_source_id: lead.id,
  });
  await expect(leadControl).toContainText(lead.name);
  await page.reload();
  await expect(project.title).toHaveValue(renamed);
  await expect(leadControl).toContainText(lead.name);
});

async function refreshPlanningQuery(page: Page) {
  await page.clock.fastForward(16000);
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
}
async function reopenPlanningProject(page: Page, id: string) {
  // Remount the editor without adding a blur commit to a deliberately held write.
  await page
    .getByRole('button', { name: 'Back to projects', exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(page).toHaveURL(/\/projects$/);
  await page.locator('a[href="/projects/' + id + '"]').click();
}
async function refusePlanningStorageWrites(page: Page) {
  await page.evaluate(() => {
    const setSession = Storage.prototype.setItem.bind(sessionStorage);
    const setLocal = Storage.prototype.setItem.bind(localStorage);
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage && key.startsWith('plan-draft:'))
        throw new DOMException('Synthetic blocked planning writes', 'QuotaExceededError');
      return (this === localStorage ? setLocal : setSession)(key, value);
    };
  });
}

test.describe('planning conflict ownership through pending responses', () => {
  test.use({ serviceWorkers: 'block' });
  test('a superseded comparison stays disabled through a failed check until a fresh read is accepted', async ({
    page,
  }, info) => {
    await page.clock.install();
    const project = await nativeProject(page);
    const local = project.name + ' local';
    const remoteV2 = project.name + ' server v2';
    const remoteV3 = project.name + ' server v3';
    const changed = await page.request.patch(project.path, {
      headers: { 'x-tickets-csrf': '1' },
      data: { name: remoteV2, version: project.version },
    });
    expect(changed.status()).toBe(200);
    let writes = 0;
    await page.route('**' + project.path, (route) => {
      if (route.request().method() === 'PATCH') writes++;
      return route.continue();
    });
    await project.title.fill(local);
    await project.title.press('Enter');
    await difference(page, 'Name', local, remoteV2);
    const physical = await planCopy(page, project.id);
    expect(physical).not.toBeNull();
    const conflict = page.getByRole('region', { name: 'Resolve conflict', exact: true });
    const useServer = conflict.getByRole('button', { name: 'Use server version', exact: true });
    const keepLocal = conflict.getByRole('button', {
      name: 'Keep my draft and retry',
      exact: true,
    });
    await expect(useServer).toBeEnabled();
    await expect(keepLocal).toBeEnabled();
    let reads = 0,
      verificationHeld = false,
      allowFresh = false;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/v1/projects', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      reads++;
      if (reads === 1) return route.continue();
      verificationHeld = true;
      await held;
      if (!allowFresh)
        return route.fulfill({
          ...uncertainSave,
          headers: { 'x-glide-test-verification': 'failed' },
        });
      const response = await route.fetch();
      return route.fulfill({
        response,
        headers: { ...response.headers(), 'x-glide-test-verification': 'fresh' },
      });
    });
    try {
      const advanced = await page.request.patch(project.path, {
        headers: { 'x-tickets-csrf': '1' },
        data: { name: remoteV3, version: project.version + 1 },
      });
      expect(advanced.status()).toBe(200);
      await refreshPlanningQuery(page);
      await expect(page.locator('.issue-detail-toolbar .breadcrumb')).toContainText(remoteV3);
      await expect.poll(() => verificationHeld).toBe(true);
      await expect(useServer).toBeDisabled();
      await expect(keepLocal).toBeDisabled();
      await expect(conflict).toContainText('Checking the latest server version before you choose.');
      await comparisonEvidence(page, info, 'stale-comparison-checking');
      const failed = page.waitForResponse(
        (response) => response.headers()['x-glide-test-verification'] === 'failed',
      );
      release();
      expect((await failed).status()).toBe(503);
      await expect(conflict).toContainText(
        'This comparison is out of date. Check saved changes before choosing.',
      );
      await expect(useServer).toBeDisabled();
      await expect(keepLocal).toBeDisabled();
      expect(await planCopy(page, project.id)).toEqual(physical);
      allowFresh = true;
      const fresh = page.waitForResponse(
        (response) => response.headers()['x-glide-test-verification'] === 'fresh',
      );
      await page.getByRole('button', { name: 'Check saved changes', exact: true }).click();
      expect((await fresh).status()).toBe(200);
      await difference(page, 'Name', local, remoteV3);
      await expect(useServer).toBeEnabled();
      await expect(keepLocal).toBeEnabled();
      expect(await planCopy(page, project.id)).toEqual(physical);
      expect(writes).toBe(1);
    } finally {
      release();
    }
  });

  test('Escape retires a clean title copy and follows a remote update without a write or conflict', async ({
    page,
  }) => {
    await page.clock.install();
    const project = await nativeProject(page);
    let writes = 0;
    await page.route('**' + project.path, (route) => {
      if (route.request().method() === 'PATCH') writes++;
      return route.continue();
    });
    await project.title.fill(project.name + ' cancelled');
    await project.title.press('Escape');
    await expect(project.title).toHaveValue(project.name);
    await expect.poll(() => planCopy(page, project.id)).toBeNull();
    const remoteName = project.name + ' remote update';
    const changed = await page.request.patch(project.path, {
      headers: { 'x-tickets-csrf': '1' },
      data: { name: remoteName, version: project.version },
    });
    expect(changed.status()).toBe(200);
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/projects',
    );
    await refreshPlanningQuery(page);
    await (await refreshed).finished();
    await expect(project.title).toHaveValue(remoteName);
    await expect(page.getByRole('region', { name: 'Resolve conflict', exact: true })).toHaveCount(
      0,
    );
    await page.getByRole('button', { name: 'Back to projects', exact: true }).click();
    await page.locator('a[href="/projects/' + project.id + '"]').click();
    await expect(project.title).toHaveValue(remoteName);
    await expect(page.getByRole('region', { name: 'Resolve conflict', exact: true })).toHaveCount(
      0,
    );
    expect(await planCopy(page, project.id)).toBeNull();
    expect(writes).toBe(0);
  });

  test('an explicit revert retry before A settles survives remount and native 409 without discarding unseen B', async ({
    page,
  }) => {
    const project = await nativeProject(page);
    const sentName = project.name + ' original A';
    const writes: { name: string; version: number }[] = [];
    let releaseA: () => void = () => {},
      releaseRetry: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const retryHeld = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    await page.route('**' + project.path, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) await firstHeld;
      else if (writes.length === 2) await retryHeld;
      return route.continue();
    });
    try {
      await project.title.fill(sentName);
      await project.title.press('Enter');
      await expect.poll(() => writes.length).toBe(1);
      const physicalA = await planCopy(page, project.id);
      if (!physicalA) throw new Error('The original native PATCH has no retained recovery copy');
      await refusePlanningStorageWrites(page);
      await project.title.fill(project.name);
      await reopenPlanningProject(page, project.id);
      await expect(project.title).toHaveValue(project.name);
      const conflict = page.getByRole('region', { name: 'Resolve conflict', exact: true });
      await expect(conflict).toContainText('Your draft matches these server fields.');
      expect(await planCopy(page, project.id)).toEqual(physicalA);
      const separateB: [string, string] = [
        physicalA[0],
        JSON.stringify({ ...JSON.parse(physicalA[1]), name: project.name + ' independent B' }),
      ];
      // Model another writer's physical copy after X already recorded A as its predecessor.
      // Direct Storage assignment leaves the application's injected setItem failure in place.
      await page.evaluate(([key, value]) => {
        sessionStorage[key] = value;
      }, separateB);
      page.once('dialog', (dialog) => dialog.accept());
      await conflict.getByRole('button', { name: 'Keep my draft and retry', exact: true }).click();
      await expect.poll(() => writes.length).toBe(2);
      expect(writes[1]).toMatchObject({ name: project.name, version: project.version });
      await reopenPlanningProject(page, project.id);
      await expect(project.title).toHaveValue(project.name);
      expect(await planCopy(page, project.id)).toEqual(separateB);
      const original = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === project.path &&
          response.request().postDataJSON().name === sentName,
      );
      releaseA();
      expect((await original).status()).toBe(200);
      const retry = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === project.path &&
          response.request().postDataJSON().name === project.name,
      );
      releaseRetry();
      expect((await retry).status()).toBe(409);
      await expect(project.title).toHaveValue(project.name);
      const checked = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/v1/projects',
      );
      await project.title.focus();
      await project.title.press('Tab');
      await (await checked).finished();
      await difference(page, 'Name', project.name, sentName);
      expect(writes).toHaveLength(2);
      expect(await planCopy(page, project.id)).toEqual(separateB);
      page.once('dialog', (dialog) => dialog.accept());
      await conflict.getByRole('button', { name: 'Use server version', exact: true }).click();
      await expect(
        page.getByText(
          'A separate browser draft is still saved. The server version was not applied, and neither draft was removed.',
          { exact: true },
        ),
      ).toBeVisible();
      await expect(project.title).toHaveValue(project.name);
      await expect(conflict).toBeVisible();
      expect(await planCopy(page, project.id)).toEqual(separateB);
      await reopenPlanningProject(page, project.id);
      await expect(project.title).toHaveValue(project.name);
      expect(await planCopy(page, project.id)).toEqual(separateB);
      expect(writes).toHaveLength(2);
      const saved: { id: string; name: string; version: number }[] = await (
        await page.request.get('/api/v1/projects')
      ).json();
      expect(saved.find((row) => row.id === project.id)).toMatchObject({
        name: sentName,
        version: project.version + 1,
      });
    } finally {
      releaseA();
      releaseRetry();
    }
  });
});
