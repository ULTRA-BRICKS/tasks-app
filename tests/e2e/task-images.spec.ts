import { expect, test, type Page, type Locator, type TestInfo } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { login } from './session-fixture';
import type { Activity } from '../../packages/contracts/types';
test.use({ hasTouch: true });

const baseline = process.env.TASK_IMAGE_EVIDENCE_PHASE === 'before';
const phase = baseline ? 'before' : 'after';
const fixtureRoot = 'tests/e2e/__screenshots__/linux-x64/visual.spec.ts/';
const references = [
  { file: 'issue-detail-visual.png', caption: 'Desktop task layout' },
  { file: 'issues-mobile-visual.png', caption: 'Phone task list' },
];
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const headers = (page: Page) => ({ Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' });
function metadata(ref: string, sha256: string) {
  const payload = JSON.stringify({ kind: 'creation', ref, sha256 }).replace(
    /[<>&-]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return '<!-- task-image:v1 ' + payload + ' -->';
}
async function makeTask(page: Page) {
  const catalog = await (await page.request.get('/api/v1/catalog')).json();
  const created = await page.request.post('/api/v1/issues', {
    headers: headers(page),
    data: { team_id: catalog.teams[0].id, title: 'Review task images', description: '' },
  });
  expect(created.status()).toBe(201);
  const task = (await created.json()) as { id: string; key: string };
  const images: { id: string; ref: string; sha256: string; file: string; caption: string }[] = [];
  for (const reference of references) {
    const bytes = await readFile(fixtureRoot + reference.file);
    const reserved = await page.request.post('/api/v1/issues/' + task.id + '/attachments', {
      headers: headers(page),
      data: { filename: reference.file, mime: 'image/png', bytes: bytes.length },
    });
    expect(reserved.status()).toBe(201);
    const file = await reserved.json();
    const uploaded = await page.request.put(file.upload_url, {
      headers: { ...headers(page), 'content-type': 'application/octet-stream' },
      data: bytes,
    });
    expect(uploaded.status()).toBe(201);
    images.push({
      ...reference,
      id: file.id,
      ref: new URL('/api/v1/attachments/' + file.id + '/content', page.url()).href,
      sha256: digest(bytes),
    });
  }
  const description =
    '## Layout references\n\n' +
    images
      .map(
        (image) =>
          '- creation: ![Reference — ' +
          image.caption +
          '](' +
          image.ref +
          ') — ' +
          image.caption +
          ' ' +
          metadata(image.ref, image.sha256),
      )
      .join('\n') +
    '\n\nReview notes.';
  const current = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  const updated = await page.request.patch('/api/v1/issues/' + task.id, {
    headers: headers(page),
    data: { version: current.version, description },
  });
  expect(updated.status()).toBe(200);
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  const attachmentActivity = stored.activity.filter(
    (event: Activity) => event.action === 'attached',
  );
  expect(attachmentActivity).toHaveLength(2);
  expect(attachmentActivity.map((event: Activity) => event.summary)).toEqual([
    'attached a file',
    'attached a file',
  ]);
  return { ...task, description, images, attachmentActivity };
}
async function loadedImages(scope: Locator) {
  const thumbnails = scope.locator('.task-image-thumbnail');
  await expect(thumbnails).toHaveCount(2);
  await expect
    .poll(async () =>
      thumbnails
        .locator('img')
        .evaluateAll(
          (images) =>
            images.length === 2 &&
            images.every(
              (image) =>
                image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
            ),
        ),
    )
    .toBe(true);
}
async function evidence(page: Page, info: TestInfo, name: string, files: string[]) {
  const filename = 'task-image-' + name + '-' + phase + '-' + info.project.name + '.png';
  const path = info.outputPath(filename);
  await page.screenshot({ path, animations: 'disabled' });
  files.push(filename);
  await info.attach(name, { path, contentType: 'image/png' });
}

async function expectViewerControlsApart(viewer: Locator) {
  await expect(viewer.locator('.task-image-counter')).toBeVisible();
  await expect
    .poll(async () => {
      const counter = await viewer.locator('.task-image-counter').boundingBox();
      const toolbar = await viewer.locator('.yarl__toolbar').boundingBox();
      return Boolean(counter && toolbar && counter.x + counter.width <= toolbar.x);
    })
    .toBe(true);
}
async function expectPreviewCaptions(peek: Locator) {
  const captions = peek.locator('.task-image-caption');
  await expect(captions).toHaveCount(2);
  for (const caption of await captions.all()) await expect(caption).toBeInViewport({ ratio: 1 });
}

type ImageFixture = Awaited<ReturnType<typeof makeTask>>;
async function captureActivity(page: Page, info: TestInfo, files: string[], task: ImageFixture) {
  const activity = page.locator('.activity-section');
  if (baseline) {
    await expect(
      activity.getByTestId('activity-entry').filter({ hasText: 'attached a file' }),
    ).toHaveCount(2);
  } else {
    const group = activity.getByTestId('activity-entry').filter({
      has: page.getByRole('button', { name: 'View details: attached 2 files', exact: true }),
    });
    await expect(group.getByTestId('activity-line')).toHaveCount(1);
    await expect(group).toContainText('attached 2 files');
    await expect(
      group.getByRole('button', { name: 'View details: attached 2 files', exact: true }),
    ).toHaveAttribute('aria-expanded', 'false');
  }
  await activity.scrollIntoViewIfNeeded();
  await evidence(page, info, 'activity-desktop', files);
  if (!baseline) {
    const toggle = activity.getByRole('button', {
      name: 'View details: attached 2 files',
      exact: true,
    });
    await toggle.click();
    await expect(activity.getByTestId('activity-group-event')).toHaveCount(2);
    for (const event of await activity.getByTestId('activity-group-event').all())
      await expect(event).toContainText('attached file');
    await evidence(page, info, 'activity-expanded-desktop', files);
    await activity
      .getByRole('button', { name: 'Hide details: attached 2 files', exact: true })
      .click();
    const current = await (await page.request.get('/api/v1/issues/' + task.id)).json();
    expect(current.activity.filter((event: Activity) => event.action === 'attached')).toEqual(
      task.attachmentActivity,
    );
  }
}
async function expectTextCaret(paragraph: Locator) {
  await expect
    .poll(() =>
      paragraph.evaluate((element) => {
        const selection = element.ownerDocument.getSelection();
        const editor = element.closest('[role="textbox"]');
        return {
          focused: element.ownerDocument.activeElement === editor,
          collapsed: selection?.isCollapsed === true,
          anchorInParagraph: element.contains(selection?.anchorNode ?? null),
          focusInParagraph: element.contains(selection?.focusNode ?? null),
          selectedAtom: Boolean(editor?.querySelector('.ProseMirror-selectednode')),
        };
      }),
    )
    .toEqual({
      focused: true,
      collapsed: true,
      anchorInParagraph: true,
      focusInParagraph: true,
      selectedAtom: false,
    });
}
async function capturePhonePeek(page: Page, info: TestInfo, files: string[], taskKey: string) {
  const preview = page.getByRole('dialog', {
    name: 'Task preview',
    exact: true,
    includeHidden: true,
  });
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Preview ' + taskKey, exact: true }).tap();
  await expect(preview).toHaveAttribute('data-state', 'open');
  await loadedImages(preview);
  await expect(preview.locator('.peek-attachments')).toHaveCount(0);
  await expectPreviewCaptions(preview);
  await evidence(page, info, 'peek-phone', files);
}

async function verifyMobileAndPeek(
  page: Page,
  info: TestInfo,
  files: string[],
  interactions: string[],
  task: ImageFixture,
) {
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  const phoneImage = editor.getByRole('button', {
    name: 'Open image: Reference — Desktop task layout',
  });
  await phoneImage.tap();
  const phoneViewer = page.locator('.task-image-viewer');
  await expect(phoneViewer).toBeVisible();
  await expectViewerControlsApart(phoneViewer);
  // Check the narrow 320 px toolbar, then capture the fitted 390 px phone view.
  await page.setViewportSize({ width: 390, height: 844 });
  await expectViewerControlsApart(phoneViewer);
  await phoneViewer.getByRole('button', { name: 'Next', exact: true }).tap();
  await expect(phoneViewer.locator('.yarl__slide_current img')).toHaveAttribute(
    'alt',
    'Reference — Phone task list',
  );
  await expect(phoneViewer.getByRole('button', { name: 'Zoom in', exact: true })).toBeEnabled();
  await expect(phoneViewer.getByRole('button', { name: 'Zoom out', exact: true })).toBeDisabled();
  await evidence(page, info, 'viewer-phone', files);
  await phoneViewer.getByRole('button', { name: 'Zoom in', exact: true }).tap();
  await expect(phoneViewer.getByRole('button', { name: 'Zoom out', exact: true })).toBeEnabled();
  await evidence(page, info, 'viewer-phone-zoomed', interactions);
  await phoneViewer.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(phoneImage).toBeFocused();
  // Move focus away from the returned trigger with real keyboard navigation.
  const nextImage = editor.getByRole('button', {
    name: 'Open image: Reference — Phone task list',
  });
  await page.keyboard.press('Tab');
  await expect(nextImage).toBeFocused();
  await expect(phoneViewer).toHaveCount(0);
  // Observe the next animation frame after detachment before checking the new focus.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await expect(nextImage).toBeFocused();
  const notes = editor.locator('p').filter({ hasText: /^Review notes\.$/ });
  await expect(notes).toHaveCount(1);
  await notes.click();
  // ProseMirror observes the native selectionchange after the pointer action.
  await expectTextCaret(notes);
  await page.keyboard.press('End');
  await expectTextCaret(notes);
  await page.keyboard.type(' Checked.');
  await page.getByRole('textbox', { name: 'Title', exact: true }).click();
  await expect
    .poll(
      async () => (await (await page.request.get('/api/v1/issues/' + task.id)).json()).description,
    )
    .toBe(task.description.replace('Review notes.', 'Review notes. Checked.'));
  const saved = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(saved.attachments.map((file: { id: string }) => file.id)).toEqual(
    task.images.map((image) => image.id),
  );
  for (const image of task.images) {
    const download = await page.request.get(image.ref);
    expect(download.ok()).toBe(true);
    expect(digest(await download.body())).toBe(image.sha256);
  }
  // The same pictures are available in the peek, and Escape closes only its image viewer.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  const peek = page.locator('.peek-content');
  await expect(peek.locator('.task-image-thumbnail')).toHaveCount(2);
  await expect(peek.locator('.peek-attachments')).toHaveCount(0);
  const peekImage = peek.getByRole('button', {
    name: 'Open image: Reference — Desktop task layout',
  });
  await peekImage.click();
  await expect(page.locator('.task-image-viewer')).toBeVisible();
  await expect(page.locator('.peek-layer')).toHaveAttribute('inert', '');
  for (let at = 0; at < 12; at++) {
    await page.keyboard.press(at < 6 ? 'Tab' : 'Shift+Tab');
    expect(
      await page
        .locator('.task-image-viewer')
        .evaluate((root) => root.contains(document.activeElement)),
    ).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('.task-image-viewer')).toHaveCount(0);
  await expect(peek).toBeVisible();
  await expect(peekImage).toBeFocused();
  await expectPreviewCaptions(peek);
  await evidence(page, info, 'peek-desktop', files);
  await capturePhonePeek(page, info, files, task.key);
}

test('task image gallery and large viewer preserve captions, proof bytes and body-only display', async ({
  page,
}, info) => {
  const errors: string[] = [],
    files: string[] = [],
    interactions: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  const task = await makeTask(page);
  await page.goto('/tasks/' + task.id);
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(editor).toBeVisible();
  await expect(page.locator('.document-description[aria-busy="true"]')).toHaveCount(0);
  if (baseline) {
    // ProseMirror keeps empty separator images; they are not rendered task pictures.
    await expect(editor.getByRole('img')).toHaveCount(0);
    await expect(editor).toContainText('task-image:v1');
    for (const image of task.images) {
      await expect(
        editor.getByRole('link', { name: 'Reference — ' + image.caption, exact: true }),
      ).toBeVisible();
      await expect(
        page.locator(
          '.detail-section a.attachment-row[href="/api/v1/attachments/' + image.id + '/content"]',
        ),
      ).toBeVisible();
    }
  } else {
    await loadedImages(page.locator('.document-description'));
    await expect(editor).not.toContainText('task-image:v1');
    for (const image of task.images) {
      await expect(
        page.locator(
          '.detail-section a.attachment-row[href="/api/v1/attachments/' + image.id + '/content"]',
        ),
      ).toHaveCount(0);
      await expect(editor).not.toContainText(image.sha256);
    }
  }
  await evidence(page, info, 'gallery-desktop', files);
  await captureActivity(page, info, files, task);
  await editor.scrollIntoViewIfNeeded();
  if (!baseline) {
    const first = editor.getByRole('button', {
      name: 'Open image: Reference — Desktop task layout',
    });
    await first.focus();
    await page.keyboard.press('Enter');
    const viewer = page.locator('.task-image-viewer');
    await expect(viewer).toBeVisible();
    await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute(
      'alt',
      'Reference — Desktop task layout',
    );
    await page.keyboard.press('ArrowRight');
    await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute(
      'alt',
      'Reference — Phone task list',
    );
    await expectViewerControlsApart(viewer);
    await expect(viewer.getByRole('button', { name: 'Zoom in', exact: true })).toBeEnabled();
    await expect(viewer.getByRole('button', { name: 'Zoom out', exact: true })).toBeDisabled();
    await evidence(page, info, 'viewer-desktop', files);
    await viewer.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(viewer.getByRole('button', { name: 'Zoom out', exact: true })).toBeEnabled();
    await evidence(page, info, 'viewer-desktop-zoomed', interactions);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(first).toBeFocused();
    await expect(page).toHaveURL(new RegExp('/tasks/' + task.id + '$'));
  }

  for (const [width, height] of [
    [390, 844],
    [320, 700],
  ]) {
    await page.setViewportSize({ width, height });
    await editor.scrollIntoViewIfNeeded();
    if (!baseline) await loadedImages(page.locator('.document-description'));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await evidence(page, info, 'gallery-phone-' + width, files);
  }
  if (!baseline) await verifyMobileAndPeek(page, info, files, interactions, task);
  expect(errors).toEqual([]);
  const manifest = {
    phase,
    source_commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    expected_baseline: '3f197f648283aa587f5d5545bf5d7b823ba0fc37',
    browser: info.project.name,
    fixture_images: task.images.map(({ file, sha256, caption }) => ({ file, sha256, caption })),
    screenshots: files,
    interaction_screenshots: interactions,
    immutable_attachment_bytes_verified: !baseline,
    immutable_attachment_activity_verified: !baseline,
  };
  if (baseline) expect(manifest.source_commit).toBe(manifest.expected_baseline);
  await writeFile(
    info.outputPath('task-image-gallery-provenance.json'),
    JSON.stringify(manifest, null, 2),
  );
});
