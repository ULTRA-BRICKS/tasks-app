import { expect, test, type Page, type Locator, type TestInfo } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { login } from './session-fixture';

const baseline = process.env.TASK_PROOF_REUSE_PHASE === 'before';
const phase = baseline ? 'before' : 'after';
const expectedBaseline = '632741ec3aeaa9000db6680983da902722bc3c3e';
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const headers = (page: Page) => ({ Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' });
const fixtureRoot = 'tests/e2e/__screenshots__/linux-x64/visual.spec.ts/';
const references = [
  { file: 'issue-detail-visual.png', caption: 'After — Desktop task layout', kind: 'after' },
  { file: 'issues-mobile-visual.png', caption: 'Before — Phone task list', kind: 'before' },
];

async function makeTask(page: Page) {
  await login(page);
  const catalog = await (await page.request.get('/api/v1/catalog')).json();
  const created = await page.request.post('/api/v1/issues', {
    headers: headers(page),
    data: { team_id: catalog.teams[0].id, title: 'Review acceptance evidence', description: '' },
  });
  expect(created.status()).toBe(201);
  const task = (await created.json()) as { id: string };
  const images: {
    id: string;
    ref: string;
    sha256: string;
    file: string;
    caption: string;
    kind: string;
  }[] = [];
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
    '## Acceptance criteria\n\n' +
    '- [x] The desktop layout is readable — proof: ![proof](' +
    images[0].ref +
    ')\n\n' +
    '## Screenshots\n\n' +
    images
      .map(
        (image) =>
          '- ![' +
          image.caption +
          '](' +
          image.ref +
          ') <!-- task-image:v1 ' +
          JSON.stringify({ kind: image.kind, ref: image.ref, sha256: image.sha256 }) +
          ' -->',
      )
      .join('\n') +
    '\n\nReview notes.\n';
  const current = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  const updated = await page.request.patch('/api/v1/issues/' + task.id, {
    headers: headers(page),
    data: { version: current.version, description },
  });
  expect(updated.status()).toBe(200);
  await page.goto('/tasks/' + task.id);
  await expect(page.locator('.document-description[aria-busy="true"]')).toHaveCount(0);
  return { ...task, images, description };
}

async function loaded(scope: Locator, count: number) {
  const images = scope.locator('.task-image-thumbnail img');
  await expect(images).toHaveCount(count);
  await expect
    .poll(() =>
      images.evaluateAll((nodes) =>
        nodes.every(
          (node) => node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0,
        ),
      ),
    )
    .toBe(true);
}

async function capture(
  scope: Locator,
  info: TestInfo,
  name: string,
  files: string[],
  caret: 'hide' | 'initial' = 'hide',
) {
  const filename =
    'task-image-proof-reuse-' + name + '-' + phase + '-' + info.project.name + '.png';
  const path = info.outputPath(filename);
  await scope.screenshot({ path, animations: 'disabled', caret });
  await info.attach(name, { path, contentType: 'image/png' });
  files.push(filename);
}

async function openProof(page: Page, scope: Locator, caption: string) {
  const trigger = scope.getByRole('button', { name: 'Open proof image: ' + caption, exact: true });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const viewer = page.locator('.task-image-viewer');
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', caption);
  return { viewer, trigger };
}

async function proveEditorLifecycle(
  page: Page,
  editor: Locator,
  description: string,
  taskId: string,
) {
  const descriptive = editor.locator('.task-image-node').filter({
    has: page.locator('.task-image-caption', { hasText: 'After — Desktop task layout' }),
  });
  await descriptive.locator('.task-image-caption').click();
  await expect
    .poll(() => descriptive.evaluate((node) => Boolean(node.closest('.ProseMirror-selectednode'))))
    .toBe(true);
  await page.keyboard.press('Backspace');
  await expect(editor.locator('.task-image-proof')).toHaveCount(0);
  await loaded(editor, 2);
  await expect(editor.locator('.task-image-thumbnail').first()).toHaveAccessibleName(
    'Open image: Image 1',
  );
  await page.keyboard.press('Control+z');
  await expect(editor.locator('.task-image-proof')).toHaveCount(1);
  await loaded(editor, 2);
  await page.keyboard.press('Control+Shift+z');
  await expect(editor.locator('.task-image-proof')).toHaveCount(0);
  await loaded(editor, 2);
  await page.keyboard.press('Control+z');
  await expect(editor.locator('.task-image-proof')).toHaveCount(1);
  const notes = editor.locator('p').filter({ hasText: /^Review notes\.$/ });
  await notes.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Checked.');
  await page.getByRole('textbox', { name: 'Title', exact: true }).click();
  await expect
    .poll(
      async () => (await (await page.request.get('/api/v1/issues/' + taskId)).json()).description,
    )
    .toBe(description.replace('Review notes.', 'Review notes. Checked.'));
}

async function proveCommentScope(page: Page, ref: string) {
  const body =
    '- [x] The comment evidence is readable — proof: ![proof](' +
    ref +
    ')\n\n' +
    '![Comment — Desktop task layout](' +
    ref +
    ')';
  await page.getByRole('textbox', { name: 'Comment', exact: true }).fill(body);
  const [response] = await Promise.all([
    page.waitForResponse(
      (result) =>
        result.request().method() === 'POST' &&
        new URL(result.url()).pathname.endsWith('/comments'),
    ),
    page.getByRole('button', { name: 'Comment', exact: true }).click(),
  ]);
  expect(response.status()).toBe(201);
  const comment = page.locator('.comment').filter({ hasText: 'The comment evidence is readable' });
  await loaded(comment, baseline ? 2 : 1);
  if (!baseline) {
    const { viewer, trigger } = await openProof(page, comment, 'Comment — Desktop task layout');
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
  return { body, comment };
}

test('native criterion proof reuses the displayed gallery image without changing evidence', async ({
  page,
}, info) => {
  const files: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  const task = await makeTask(page);
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(editor).toBeVisible();
  await loaded(editor, baseline ? 3 : 2);
  await expect(editor.locator('.task-image-proof')).toHaveCount(baseline ? 0 : 1);
  await expect(page.locator('a.attachment-row')).toHaveCount(0);
  for (const image of task.images) await expect(editor).not.toContainText(image.sha256);
  await capture(editor, info, 'editor-desktop', files);
  const unchanged = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(unchanged.description).toBe(task.description);
  if (!baseline) {
    const focusLog = await page.evaluateHandle(() => {
      const records: unknown[] = [];
      const describe = (target: EventTarget | null) =>
        target instanceof Element
          ? {
              tag: target.tagName,
              className: target.getAttribute('class'),
              label: target.getAttribute('aria-label'),
              connected: target.isConnected,
            }
          : null;
      const record = (event: FocusEvent) => {
        records.push({
          type: event.type,
          target: describe(event.target),
          relatedTarget: describe(event.relatedTarget),
        });
        if (records.length > 16) records.shift();
      };
      document.addEventListener('focusin', record, true);
      document.addEventListener('focusout', record, true);
      return {
        records,
        stop: () => {
          document.removeEventListener('focusin', record, true);
          document.removeEventListener('focusout', record, true);
        },
      };
    });
    const opener = await editor
      .getByRole('button', { name: 'Open proof image: ' + task.images[0].caption, exact: true })
      .elementHandle();
    expect(opener).not.toBeNull();
    const { viewer, trigger } = await openProof(page, editor, task.images[0].caption);
    // Preserve the inert editor's checkbox styles while capturing the viewer.
    await capture(viewer, info, 'viewer-desktop', files, 'initial');
    await viewer.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute(
      'alt',
      task.images[1].caption,
    );
    await viewer.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute(
      'alt',
      task.images[0].caption,
    );
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    const focusState = await page.evaluate((openingButton) => {
      const active = document.activeElement;
      return {
        openerConnected: openingButton?.isConnected ?? false,
        openerFocused: active === openingButton,
        openerInert: Boolean(openingButton?.closest('[inert]')),
        documentFocused: document.hasFocus(),
        activeTag: active?.tagName,
        activeClass: active?.getAttribute('class'),
        activeLabel: active?.getAttribute('aria-label'),
      };
    }, opener);
    const focusEvents = await focusLog.evaluate((log) => {
      log.stop();
      return log.records;
    });
    await focusLog.dispose();
    await opener?.dispose();
    await expect(trigger, JSON.stringify({ focusState, focusEvents })).toBeFocused();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await loaded(editor, baseline ? 3 : 2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await capture(editor, info, 'editor-phone', files);
  if (!baseline) {
    const proof = editor.locator('.task-image-proof');
    const box = await proof.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    const { viewer, trigger } = await openProof(page, editor, task.images[0].caption);
    await capture(viewer, info, 'viewer-phone', files, 'initial');
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await proveEditorLifecycle(page, editor, task.description, task.id);
  }
  const { body, comment } = await proveCommentScope(page, task.images[0].ref);
  await capture(comment, info, 'comment', files);
  // The comment's source and the editor's document have separate gallery/viewer lifetimes.
  await loaded(editor, baseline ? 3 : 2);
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.description).toBe(
    baseline
      ? task.description
      : task.description.replace('Review notes.', 'Review notes. Checked.'),
  );
  expect(stored.comments.map((item: { body: string }) => item.body)).toEqual([body]);
  expect(stored.attachments.map((item: { id: string }) => item.id).sort()).toEqual(
    task.images.map((image) => image.id).sort(),
  );
  for (const image of task.images) {
    const downloaded = await page.request.get(image.ref);
    expect(downloaded.status()).toBe(200);
    expect(digest(await downloaded.body())).toBe(image.sha256);
  }
  expect(errors).toEqual([]);
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (baseline) expect(sourceCommit).toBe(expectedBaseline);
  await writeFile(
    info.outputPath('task-image-proof-reuse-provenance.json'),
    JSON.stringify(
      {
        phase,
        source_commit: sourceCommit,
        expected_baseline: expectedBaseline,
        fixture_sha256: digest(await readFile('tests/e2e/criterion-proof-images.spec.ts')),
        browser: info.project.name,
        fixture_images: task.images.map(({ file, sha256, caption, kind }) => ({
          file,
          sha256,
          caption,
          kind,
        })),
        screenshots: files,
        body_and_proof_source_preserved: true,
        attachment_bytes_preserved: true,
        editor_lifecycle_verified: !baseline,
        markdown_comment_verified: true,
      },
      null,
      2,
    ),
  );
});

async function replaceDescription(page: Page, id: string, description: string) {
  const current = await (await page.request.get('/api/v1/issues/' + id)).json();
  const updated = await page.request.patch('/api/v1/issues/' + id, {
    headers: headers(page),
    data: { version: current.version, description },
  });
  expect(updated.status()).toBe(200);
}

async function refreshIssue(page: Page, id: string) {
  await page.clock.fastForward(20000);
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/issues/' + id) && response.request().method() === 'GET',
  );
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  expect((await refreshed).status()).toBe(200);
}

test('an open proof viewer follows an arriving gallery picture and keeps its current trigger', async ({
  page,
}) => {
  test.skip(baseline, 'The deployed duplicate is recorded by the historical capture.');
  const task = await makeTask(page);
  const proofs =
    '- [x] First criterion — proof: ![proof](' +
    task.images[0].ref +
    ')\n' +
    '- [x] Second criterion — proof: ![proof](' +
    task.images[1].ref +
    ')\n\nReview notes.\n';
  await replaceDescription(page, task.id, proofs);
  await page.reload();
  const editor = page.locator('.document-description[role="textbox"]');
  await loaded(editor, 2);
  await page.clock.install();
  const opening = editor.getByRole('button', { name: 'Open image: Image 1', exact: true });
  await opening.focus();
  await page.keyboard.press('Enter');
  const viewer = page.locator('.task-image-viewer');
  await expect(viewer).toBeVisible();
  const image = task.images[0];
  const withGallery =
    proofs +
    '\n## Screenshots\n\n' +
    '- ![' +
    image.caption +
    '](' +
    image.ref +
    ') <!-- task-image:v1 ' +
    JSON.stringify({ kind: image.kind, ref: image.ref, sha256: image.sha256 }) +
    ' -->\n';
  await replaceDescription(page, task.id, withGallery);
  await refreshIssue(page, task.id);
  await expect(editor.locator('.task-image-proof')).toHaveCount(1);
  await loaded(editor, 2);
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', image.caption);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(
    editor.getByRole('button', {
      name: 'Open proof image: ' + image.caption,
      exact: true,
    }),
  ).toBeFocused();
  await expect(editor.locator('.task-image-thumbnail').first()).toHaveAccessibleName(
    'Open image: Image 1',
  );
  await page.keyboard.press('Enter');
  await expect(viewer).toBeVisible();
  await replaceDescription(page, task.id, proofs);
  await refreshIssue(page, task.id);
  await expect(editor.locator('.task-image-proof')).toHaveCount(0);
  await loaded(editor, 2);
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', 'Image 1');
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(opening).toBeFocused();
  await expect(page.locator('.task-image-document[data-popup-open]')).toHaveCount(0);
  await replaceDescription(page, task.id, withGallery);
  await refreshIssue(page, task.id);
  await expect(
    editor.getByRole('button', { name: 'Open proof image: ' + image.caption, exact: true }),
  ).toBeFocused();
  await expect(viewer).toHaveCount(0);
  await replaceDescription(page, task.id, proofs);
  await refreshIssue(page, task.id);
  await expect(opening).toBeFocused();
  await expect(viewer).toHaveCount(0);
  await loaded(editor, 2);
  expect((await (await page.request.get('/api/v1/issues/' + task.id)).json()).description).toBe(
    proofs,
  );
});

test('failed previews retain their ordinary numbering and file rows without becoming proof targets', async ({
  page,
}) => {
  test.skip(baseline, 'The target eligibility correction belongs to the candidate.');
  await page.setViewportSize({ width: 1440, height: 1000 });
  const task = await makeTask(page);
  const description =
    '- [x] First criterion — proof: ![proof](' +
    task.images[0].ref +
    ')\n\n' +
    '![image](' +
    task.images[1].ref +
    ')\n\n' +
    '![After — Desktop task layout](' +
    task.images[0].ref +
    ')\n';
  await replaceDescription(page, task.id, description);
  await page.route(task.images[0].ref, (route) => route.abort());
  await page.reload();
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(editor.locator('.task-image-unavailable')).toHaveCount(2);
  await expect(editor.locator('.task-image-proof')).toHaveCount(0);
  await loaded(editor, 1);
  await expect(editor.locator('.task-image-unavailable').first()).toHaveText(
    'Image 1 — preview unavailable. Open file',
  );
  await expect(editor.locator('.task-image-thumbnail')).toHaveAccessibleName('Open image: Image 2');
  await expect(page.locator('a.attachment-row')).toHaveCount(0);
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.description).toBe(description);
  expect(stored.attachments.map((item: { id: string }) => item.id).sort()).toEqual(
    task.images.map((image) => image.id).sort(),
  );
});
