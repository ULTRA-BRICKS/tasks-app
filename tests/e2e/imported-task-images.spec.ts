import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  importedGalleryLogin,
  importedGalleryReferences,
  importedGalleryDescription,
} from './imported-gallery-fixture.mjs';

const fixtureRoot = 'tests/e2e/__screenshots__/linux-x64/visual.spec.ts/';
const references = importedGalleryReferences;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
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
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill(importedGalleryLogin.email);
  await page.getByLabel('Password', { exact: true }).fill(importedGalleryLogin.password);
  const [login] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/auth/login' &&
        response.request().method() === 'POST',
    ),
    page.getByRole('button', { name: 'Continue', exact: true }).click(),
  ]);
  expect(login.ok()).toBe(true);
  await expect(page.getByTestId('issue-row').first()).toBeVisible();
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
  const description = importedGalleryDescription;
  const key = browserName === 'webkit' ? 'IMG-2' : 'IMG-1';
  const before = await (await page.request.get('/api/v1/issues/' + key)).json();
  const issueId = before.id;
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
