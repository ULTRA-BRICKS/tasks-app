import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { login } from './session-fixture';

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
