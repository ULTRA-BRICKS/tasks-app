import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { login } from './session-fixture';
import { teamSourceFixture } from '../unit/linear-import-fixture.mjs';
import { collections, targetId } from '../../packages/imports/linear-source.mjs';

const fixtureRoot = 'tests/e2e/__screenshots__/linux-x64/visual.spec.ts/';
const references = [
  { file: 'issue-detail-visual.png', kind: 'creation', source: 'task-details.png' },
  { file: 'issues-mobile-visual.png', kind: 'implementation', source: 'phone-tasks.png' },
];
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const headers = (page: Page) => ({ Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' });
test.use({ hasTouch: true });

async function capture(page: Page, info: TestInfo, name: string, files: string[]) {
  const filename = 'task-image-imported-' + name + '-after-' + info.project.name + '.png';
  const path = info.outputPath(filename);
  await page.screenshot({ path, animations: 'disabled' });
  files.push(filename);
  await info.attach(name, { path, contentType: 'image/png' });
}
test('existing two-paragraph imported image rows form a gallery without rewriting the task or loading source URLs', async ({
  page,
  browserName,
}, info) => {
  const screenshots: string[] = [];
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  const source = teamSourceFixture(browserName === 'chromium' ? 'IGC' : 'IGW');
  const images = await Promise.all(
    references.map(async (reference) => {
      const bytes = await readFile(fixtureRoot + reference.file);
      return {
        ...reference,
        sourceUrl: 'https://uploads.linear.app/gallery-fixture/' + reference.source,
        bytes,
        sha256: digest(bytes),
      };
    }),
  );
  const description =
    '## Imported references\n\n' +
    images
      .map((image) => '* ' + image.kind + ':\n\n  ![' + image.kind + '](' + image.sourceUrl + ')')
      .join('\n\n');
  (source.data.issues[0] as { description: string }).description = description;
  const created = await page.request.post('/api/v1/imports/linear', {
    headers: headers(page),
    data: { manifest: source.manifest },
  });
  expect(created.status()).toBe(201);
  const run = (await created.json()).id;
  for (const collection of collections)
    if (source.data[collection].length) {
      const staged = await page.request.post('/api/v1/imports/linear/' + run + '/records', {
        headers: headers(page),
        data: { collection, records: source.data[collection] },
      });
      expect(staged.ok()).toBe(true);
    }
  const plan = await (
    await page.request.post('/api/v1/imports/linear/' + run + '/plan', { headers: headers(page) })
  ).json();
  for (const image of images) {
    const file = plan.files.find(
      (file: { source_url: string }) => file.source_url === image.sourceUrl,
    );
    expect(file).toBeTruthy();
    expect(
      (
        await page.request.put('/api/v1/imports/linear/' + run + '/files/' + file.id + '/content', {
          headers: {
            ...headers(page),
            'content-type': 'image/png',
            'x-file-sha256': image.sha256,
            'x-file-name': image.source,
          },
          data: image.bytes,
        })
      ).ok(),
    ).toBe(true);
  }
  const ready = await (
    await page.request.post('/api/v1/imports/linear/' + run + '/plan', { headers: headers(page) })
  ).json();
  expect(
    (
      await page.request.post('/api/v1/imports/linear/' + run + '/apply', {
        headers: headers(page),
        data: { plan_hash: ready.plan_hash },
      })
    ).ok(),
  ).toBe(true);
  const me = await (await page.request.get('/api/v1/me')).json();
  const issueId = targetId(me.workspace_id, source.ids.org, 'issues', source.ids.child);
  const before = await (await page.request.get('/api/v1/issues/' + issueId)).json();
  expect(before.description).toBe(description);
  const remote: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith('https://uploads.linear.app/')) remote.push(request.url());
  });
  await page.goto('/tasks/' + issueId);
  const gallery = page.locator('.document-description ul.task-image-gallery');
  await expect(gallery).toBeVisible();
  await expect(gallery).toHaveCSS('display', 'grid');
  await expect(gallery.locator('.task-image-thumbnail')).toHaveCount(2);
  for (const image of images) {
    const thumbnail = gallery.getByRole('button', {
      name: 'Open image: ' + image.kind,
      exact: true,
    });
    await expect
      .poll(() =>
        thumbnail.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
    await expect(thumbnail.locator('img')).toHaveAttribute(
      'src',
      new RegExp('/api/v1/issues/' + issueId + '/imported-files/.+/image$'),
    );
  }
  for (const label of await gallery.locator('.task-image-kind-label').all())
    await expect(label).toBeHidden();
  await expect(page.getByText(/^Download source file \d+$/)).toHaveCount(0);
  await capture(page, info, 'gallery-desktop', screenshots);
  const first = gallery.getByRole('button', { name: 'Open image: creation', exact: true });
  await first.click();
  const viewer = page.locator('.task-image-viewer');
  await expect(viewer).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', 'implementation');
  await capture(page, info, 'viewer-desktop', screenshots);
  await page.keyboard.press('Escape');
  await expect(first).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await gallery.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await capture(page, info, 'gallery-phone', screenshots);
  await first.tap();
  await expect(viewer).toBeVisible();
  await viewer.getByRole('button', { name: 'Next', exact: true }).tap();
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', 'implementation');
  await capture(page, info, 'viewer-phone', screenshots);
  await viewer.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(first).toBeFocused();

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + before.key, exact: true }).click();
  const peek = page.locator('.peek-content');
  await expect(peek.locator('ul.task-image-gallery')).toHaveCSS('display', 'grid');
  await expect(peek.locator('.task-image-thumbnail')).toHaveCount(2);
  await expect(peek.getByText(/^Download source file \d+$/)).toHaveCount(0);
  const peekImage = peek.getByRole('button', { name: 'Open image: creation', exact: true });
  await peekImage.click();
  await expect(viewer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(peek).toBeVisible();
  await expect(peekImage).toBeFocused();
  const captions = peek.locator('.task-image-caption');
  await expect(captions).toHaveCount(2);
  for (const caption of await captions.all()) await expect(caption).toBeInViewport({ ratio: 1 });
  await capture(page, info, 'peek-desktop', screenshots);

  const after = await (await page.request.get('/api/v1/issues/' + issueId)).json();
  expect(after.description).toBe(description);
  expect(after.version).toBe(before.version);
  expect(after.activity).toEqual(before.activity);
  expect(after.imported_images).toEqual(before.imported_images);
  expect(remote).toEqual([]);
  await writeFile(
    info.outputPath('task-image-gallery-provenance.json'),
    JSON.stringify(
      {
        phase: 'after',
        source_commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        browser: info.project.name,
        fixture_images: images.map(({ file, sha256, kind }) => ({ file, sha256, kind })),
        legacy_two_paragraph_body_unchanged: true,
        external_image_requests: remote,
        screenshots,
      },
      null,
      2,
    ),
  );
});
