import { test, expect, type Page } from '@playwright/test';
import { login } from './session-fixture';
import { teamSourceFixture } from '../unit/linear-import-fixture.mjs';

async function navigateWithinApp(page: Page, path: string) {
  await page.evaluate((nextPath) => {
    history.pushState({}, '', nextPath);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

test('a source link opens the mapped UUID, refreshes cached data and errors, and replaces history', async ({
  page,
}, testInfo) => {
  await login(page);
  const source = teamSourceFixture('RL' + Math.random().toString(36).slice(2, 8).toUpperCase());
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
  const preview = await post('/api/v1/imports/linear/' + run + '/plan');
  await post('/api/v1/imports/linear/' + run + '/apply', { plan_hash: preview.plan_hash });
  const identity = source.ids.org + '/' + source.ids.issue;
  const referencePath = '/api/v1/task-references/linear/' + identity;
  const sourcePath = '/tasks/source/linear/' + identity;
  const resolved = await page.request.get(referencePath);
  expect(resolved.status()).toBe(200);
  const result = await resolved.json();
  let writes = 0;
  page.on('request', (request) => {
    if (request.url().includes('/api/') && !['GET', 'HEAD'].includes(request.method())) writes++;
  });
  await page.goto('/tasks');
  await navigateWithinApp(page, sourcePath + '?retained=1#activity');
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    result.task.title,
  );
  expect(new URL(page.url()).pathname).toBe('/tasks/' + result.task.id);
  expect(new URL(page.url()).search).toBe('?retained=1');
  expect(new URL(page.url()).hash).toBe('#activity');
  await page.goBack();
  await expect(page).toHaveURL(/\/tasks$/);

  // Keep the app/query cache and hold each remount: neither cached data nor errors may win.
  const lookupRoute = '**' + referencePath;
  const openWithHeldLookup = async () => {
    let lookupStarted = false;
    let releaseLookup: (() => void) | undefined;
    const responseReleased = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    await page.route(lookupRoute, async (route) => {
      lookupStarted = true;
      await responseReleased;
      await route.continue();
    });
    try {
      await navigateWithinApp(page, sourcePath + '?retained=1#activity');
      await expect.poll(() => lookupStarted).toBe(true);
      await expect(page.getByText('Opening task…', { exact: true })).toBeVisible();
      await expect(page.getByText('Task not found', { exact: true })).toHaveCount(0);
      expect(new URL(page.url()).pathname).toBe(sourcePath);
    } finally {
      releaseLookup?.();
    }
    await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
      result.task.title,
    );
    expect(new URL(page.url()).pathname).toBe('/tasks/' + result.task.id);
    expect(new URL(page.url()).search).toBe('?retained=1');
    expect(new URL(page.url()).hash).toBe('#activity');
    await page.unroute(lookupRoute);
  };
  await openWithHeldLookup();
  await page.goBack();
  await expect(page).toHaveURL(/\/tasks$/);

  // A failed refresh retains the earlier data; the next mount must hide that cached 404.
  await page.route(lookupRoute, (route) =>
    route.fulfill({
      status: 404,
      json: { error: { code: 'TASK_NOT_FOUND', message: 'Task not found' } },
    }),
  );
  await navigateWithinApp(page, sourcePath);
  await expect(page.getByText('Task not found', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Back to tasks', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await page.unroute(lookupRoute);
  await openWithHeldLookup();
  await page.screenshot({ path: testInfo.outputPath('source-task-link.png'), fullPage: true });
  expect(writes).toBe(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/tasks$/);
  await page.setViewportSize({ width: 390, height: 844 });
  await navigateWithinApp(
    page,
    '/tasks/source/linear/' + source.ids.org + '/' + crypto.randomUUID(),
  );
  await expect(page.getByText('Task not found', { exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).toContain('/tasks/source/linear/');
  await expect(page.getByRole('button', { name: 'Open navigation', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Back to tasks', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  expect(writes).toBe(0);
});

test('malformed source identities recover to tasks without an API lookup or Retry', async ({
  page,
}) => {
  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const uuid = 'a76cc660-4c08-5628-a499-a7e65dd41638';
  let lookups = 0;
  await page.route('**/api/v1/task-references/linear/**', (route) => {
    lookups++;
    return route.fulfill({
      status: 422,
      json: { error: { code: 'INVALID_UUID', message: 'Malformed source identity' } },
    });
  });
  for (const identity of ['not-a-uuid/' + uuid, uuid + '/not-a-uuid']) {
    await navigateWithinApp(page, '/tasks/source/linear/' + identity);
    await expect(page.getByText('Task not found', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open navigation', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Back to tasks', exact: true }).click();
    await expect(page).toHaveURL(/\/tasks$/);
  }
  expect(lookups).toBe(0);
});
