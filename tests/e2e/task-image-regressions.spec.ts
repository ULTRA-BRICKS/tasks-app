import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { login } from './session-fixture';

async function imageTask(
  page: Page,
  describe: (ref: string, otherRefs: string[], sha256: string) => string,
  imageCount = 1,
) {
  await login(page);
  const headers = { Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' };
  const catalog = await (await page.request.get('/api/v1/catalog')).json();
  const created = await page.request.post('/api/v1/issues', {
    headers,
    data: { team_id: catalog.teams[0].id, title: 'Image presentation regression', description: '' },
  });
  expect(created.status()).toBe(201);
  const task = await created.json();
  const bytes = await readFile(
    'tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issue-detail-visual.png',
  );
  const files: { id: string }[] = [];
  for (let index = 0; index < imageCount; index++) {
    const reserved = await page.request.post('/api/v1/issues/' + task.id + '/attachments', {
      headers,
      data: { filename: 'Task details.png', mime: 'image/png', bytes: bytes.length },
    });
    expect(reserved.status()).toBe(201);
    const file = await reserved.json();
    const uploaded = await page.request.put(file.upload_url, {
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      data: bytes,
    });
    expect(uploaded.status()).toBe(201);
    files.push(file);
  }
  const refs = files.map(
    (file) => new URL('/api/v1/attachments/' + file.id + '/content', page.url()).href,
  );
  const ref = refs[0];
  const current = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  const description = describe(
    ref,
    refs.slice(1),
    createHash('sha256').update(bytes).digest('hex'),
  );
  const changed = await page.request.patch('/api/v1/issues/' + task.id, {
    headers,
    data: { version: current.version, description },
  });
  expect(changed.status()).toBe(200);
  await page.goto('/tasks/' + task.id);
  await expect(page.locator('.document-description[aria-busy="true"]')).toHaveCount(0);
  return { ...task, ref, refs, fileId: files[0].id, description };
}
async function commitDescription(page: Page, issueId: string) {
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === '/api/v1/issues/' + issueId,
    ),
    page.getByRole('textbox', { name: 'Title', exact: true }).click(),
  ]);
  expect(saved.status()).toBe(200);
}
test('identical image occurrences and escaped captions open the selected slide in editor and preview', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const task = await imageTask(
    page,
    (ref) => '![](' + ref + ')\n\n![literal \\*star\\*](' + ref + ')\n\n![](' + ref + ')',
  );
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(editor.locator('.task-image-thumbnail')).toHaveCount(3);
  await expect(
    editor.getByRole('button', { name: 'Open image: literal *star*', exact: true }),
  ).toBeVisible();
  const third = editor.getByRole('button', { name: 'Open image: Image 3', exact: true });
  await third.click();
  const viewer = page.locator('.task-image-viewer');
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', 'Image 3');
  await expect(viewer.locator('.yarl__counter')).toHaveText(/3\s*\/\s*3/);
  await page.keyboard.press('ArrowLeft');
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', 'literal *star*');
  await page.keyboard.press('Escape');
  await expect(third).toBeFocused();

  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  const peek = page.locator('.peek-content');
  await expect(peek.locator('.task-image-thumbnail')).toHaveCount(3);
  const peekThird = peek.getByRole('button', { name: 'Open image: Image 3', exact: true });
  await peekThird.click();
  await expect(viewer.locator('.yarl__slide_current img')).toHaveAttribute('alt', 'Image 3');
  await expect(viewer.locator('.yarl__counter')).toHaveText(/3\s*\/\s*3/);
  await expect(page.locator('.peek-layer')).toHaveAttribute('inert', '');
  for (let at = 0; at < 16; at++) {
    await page.keyboard.press(at < 8 ? 'Tab' : 'Shift+Tab');
    expect(await viewer.evaluate((root) => root.contains(document.activeElement))).toBe(true);
  }
  await page.screenshot({
    path: info.outputPath('task-image-duplicate-occurrence-after-' + info.project.name + '.png'),
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await expect(peekThird).toBeFocused();
  await expect(peek).toBeVisible();
  await expect(page.locator('.peek-layer')).not.toHaveAttribute('inert', '');
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.description).toBe(task.description);
  expect(stored.attachments).toHaveLength(1);
});
test('a preserved source block retains the lower attachment as the available file access', async ({
  page,
}) => {
  const task = await imageTask(
    page,
    (ref) => '> ![Reference](' + ref + ')\n>\n> [nested]: https://example.test\n',
  );
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(editor.locator('.preserved-markdown')).toBeVisible();
  await expect(editor.locator('.task-image-thumbnail')).toHaveCount(0);
  const link = page.locator(
    'a.attachment-row[href="/api/v1/attachments/' + task.fileId + '/content"]',
  );
  await expect(link).toHaveCount(1);
  await expect(link).toHaveText(/Task details\.png/);
  expect((await page.request.get(task.ref)).status()).toBe(200);
});
test('ordinary prose between an image and metadata stays visible on both surfaces', async ({
  page,
}) => {
  const task = await imageTask(
    page,
    (ref) =>
      '- before: ![Reference](' +
      ref +
      ') Approval required <!-- task-image:v1 ' +
      JSON.stringify({ kind: 'before', ref, sha256: '' }) +
      ' -->',
  );
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(editor).toContainText('Approval required');
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  await expect(page.locator('.peek-content')).toContainText('Approval required');
});

test('unused footnote images keep the native attachment accessible on both surfaces', async ({
  page,
}) => {
  const task = await imageTask(
    page,
    (ref) => 'Visible text.\n\n[^unused]: ![Hidden proof](' + ref + ')',
  );
  const attachment = 'a.attachment-row[href="/api/v1/attachments/' + task.fileId + '/content"]';
  await expect(page.locator('.document-description .task-image-thumbnail')).toHaveCount(0);
  await expect(page.locator(attachment)).toHaveCount(1);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  const peek = page.locator('.peek-content');
  await expect(peek.locator('.task-image-thumbnail')).toHaveCount(0);
  await expect(peek.locator(attachment)).toHaveCount(1);
  expect((await page.request.get(task.ref)).status()).toBe(200);
});
test('renderer cleanup restores file access when the last visible image is removed', async ({
  page,
}) => {
  const task = await imageTask(
    page,
    (ref) => '![Visible proof](' + ref + ')\n\n[^unused]: ![Hidden proof](' + ref + ')',
  );
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  const attachment = 'a.attachment-row[href="/api/v1/attachments/' + task.fileId + '/content"]';
  await expect(editor.locator('.task-image-thumbnail')).toHaveCount(1);
  await expect(page.locator(attachment)).toHaveCount(0);
  await selectEditorNode(page, '.task-image-node');
  await page.keyboard.press('Backspace');
  await expect(editor.locator('.task-image-thumbnail')).toHaveCount(0);
  await expect(page.locator(attachment)).toHaveCount(1);
  await commitDescription(page, task.id);
  await expect
    .poll(async () => {
      const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
      return stored.description.includes('Visible proof');
    })
    .toBe(false);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  await expect(page.locator('.peek-content').locator(attachment)).toHaveCount(1);
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.attachments).toHaveLength(1);
});
test('image-only paragraph styling follows live text edits and keeps Unicode captions', async ({
  page,
}) => {
  const task = await imageTask(page, (ref) => '![До исправления](' + ref + ')');
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  const image = page.getByRole('button', { name: 'Open image: До исправления', exact: true });
  const paragraph = editor.locator('p').filter({ has: image });
  await expect(paragraph).toHaveClass(/task-image-paragraph/);
  await selectEditorNode(page, '.task-image-node');
  await page.keyboard.press('ArrowRight');
  const explanation = ' Visible explanation.';
  await page.keyboard.insertText(explanation);
  await expect(paragraph).not.toHaveClass(/task-image-paragraph/);
  await expect(paragraph).toContainText(explanation.trim());
  for (let at = 0; at < explanation.length; at++) await page.keyboard.press('Backspace');
  await expect(paragraph).toHaveClass(/task-image-paragraph/);
  await expect(image).toBeVisible();
  await expect(page.locator('a.attachment-row')).toHaveCount(0);
  // The edit returned to its original value, so blur commits without requiring a PATCH.
  await page.getByRole('textbox', { name: 'Title', exact: true }).click();
  await expect
    .poll(async () => {
      const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
      return stored.description.includes('Visible explanation');
    })
    .toBe(false);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  await expect(
    page
      .locator('.peek-content')
      .getByRole('button', { name: 'Open image: До исправления', exact: true }),
  ).toBeVisible();
});

async function selectEditorNode(
  page: Page,
  selector: '.task-image-node' | '.preserved-markdown',
  text?: string,
) {
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  const node =
    text === undefined
      ? editor.locator(selector).first()
      : editor.locator(selector).filter({ hasText: text }).first();
  // A native click selects the whole atom; DOM text ranges cannot select block atoms.
  // The caption is outside the image's viewer button and selects its outer node view.
  await (selector === '.task-image-node' ? node.locator('.task-image-caption') : node).click();
  await expect
    .poll(() => node.evaluate((element) => Boolean(element.closest('.ProseMirror-selectednode'))))
    .toBe(true);
}
async function selectDescriptionText(
  root: HTMLElement | SVGElement,
  position: 'end' | 'before-image',
) {
  root.focus();
  const range = document.createRange();
  if (position === 'end') {
    range.selectNodeContents(root);
    range.collapse(false);
  } else {
    const introduction = root.querySelector('p')?.firstChild;
    const imageParagraph = root.querySelector('.task-image-node')?.closest('p');
    if (!introduction || introduction.nodeType !== Node.TEXT_NODE || !imageParagraph)
      throw new Error('Missing text endpoints around the heading and definition');
    // Endpoints inside textblocks retain the whole heading and block atom in the range.
    range.setStart(introduction, introduction.textContent?.length ?? 0);
    range.setEnd(imageParagraph, 0);
  }
  const selection = window.getSelection();
  if (!selection) throw new Error('Missing native selection');
  const changed = Promise.withResolvers<void>();
  document.addEventListener('selectionchange', () => changed.resolve(), { once: true });
  selection.removeAllRanges();
  selection.addRange(range);
  await changed.promise;
}
async function pasteAtEnd(page: Page) {
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  await editor.evaluate(selectDescriptionText, 'end' as const);
  await page.keyboard.press('Control+v');
}
test('native clipboard cut and paste retains the image and its exact proof fields', async ({
  page,
}) => {
  const task = await imageTask(
    page,
    (ref, _others, sha256) =>
      'Introduction.\n\n- before: ![Before — task details](' +
      ref +
      ') — task details ' +
      '<!-- task-image:v1 ' +
      JSON.stringify({ kind: 'before', ref, sha256 }) +
      ' -->\n\nDestination.',
  );
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  const proof = task.description.match(/<!-- task-image:v1 .*? -->/)![0];
  await expect(editor.locator('.task-image-thumbnail')).toHaveCount(1);
  await page.evaluate(() => {
    document.addEventListener(
      'cut',
      (event) => {
        document.documentElement.dataset.imageClipboard =
          event.clipboardData?.getData('text/html') ?? '';
      },
      { once: true },
    );
  });
  await selectEditorNode(page, '.task-image-node');
  await page.keyboard.press('Control+x');
  await expect(editor.locator('.task-image-thumbnail')).toHaveCount(0);
  const html = await page.evaluate(() => document.documentElement.dataset.imageClipboard);
  expect(html).toContain('data-task-image-clipboard');
  expect(html).toContain('taskMetadata');
  await pasteAtEnd(page);
  await expect(editor.locator('.task-image-thumbnail')).toHaveCount(1);
  await expect(
    editor.getByRole('button', { name: 'Open image: Before — task details' }),
  ).toBeVisible();
  await commitDescription(page, task.id);
  await expect
    .poll(async () => {
      const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
      return (
        stored.description.includes(proof) &&
        stored.description.indexOf('Destination.') < stored.description.indexOf(proof)
      );
    })
    .toBe(true);
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.description.match(/<!-- task-image:v1 /g)).toHaveLength(1);
  expect(stored.description).toContain('![Before — task details](' + task.ref + ')');
  expect(stored.description).toContain('Introduction.');
  expect(stored.description).toContain('Destination.');
  expect(stored.attachments).toHaveLength(1);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  await expect(page.locator('.peek-content .task-image-thumbnail')).toHaveCount(1);
});
test('deleting and reordering definitions immediately re-resolves the editor and preserves proof bytes', async ({
  page,
}) => {
  const task = await imageTask(
    page,
    (ref, others, sha256) =>
      '![Current proof][proof] <!-- task-image:v1 ' +
      JSON.stringify({ kind: 'before', ref, sha256 }) +
      ' -->\n\n' +
      '[proof]: ' +
      ref +
      ' "First"\n\n' +
      '[proof]: ' +
      others[0] +
      ' "Second"\n\nEnd.',
    2,
  );
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  const firstImage = new URL(task.ref).pathname;
  const secondImage = new URL(task.refs[1]).pathname;
  const proof = task.description.match(/<!-- task-image:v1 .*? -->/)![0];
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', firstImage);
  await selectEditorNode(page, '.preserved-markdown', '[proof]: ' + task.ref);
  await page.keyboard.press('Control+x');
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', secondImage);
  await expect(page.locator('a.attachment-row[href="' + firstImage + '"]')).toHaveCount(1);
  await expect(page.locator('a.attachment-row[href="' + secondImage + '"]')).toHaveCount(0);
  await pasteAtEnd(page);
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', secondImage);
  await commitDescription(page, task.id);
  await expect
    .poll(async () => {
      const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
      return (
        stored.description.includes(proof) &&
        stored.description.indexOf('[proof]: ' + task.refs[1]) <
          stored.description.indexOf('[proof]: ' + task.ref)
      );
    })
    .toBe(true);
  await selectEditorNode(page, '.preserved-markdown', '[proof]: ' + task.refs[1]);
  await page.keyboard.press('Backspace');
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', firstImage);
  await commitDescription(page, task.id);
  await expect
    .poll(async () => {
      const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
      return stored.description.includes(proof) && !stored.description.includes(task.refs[1]);
    })
    .toBe(true);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Preview ' + task.key, exact: true }).click();
  await expect(page.locator('.peek-content .task-image-thumbnail img')).toHaveAttribute(
    'src',
    firstImage,
  );
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.description.match(/<!-- task-image:v1 /g)).toHaveLength(1);
  expect(stored.attachments).toHaveLength(2);
});

test('undo and redo of reference reconciliation retain original Markdown spelling and gaps', async ({
  page,
}) => {
  const task = await imageTask(
    page,
    (ref, others, sha256) =>
      'Selection start.\n\n##   Heading   ##\n\n\n' +
      '[proof]: ' +
      ref +
      ' "First"\n\n\n' +
      '![Current proof][proof] <!-- task-image:v1 ' +
      JSON.stringify({ kind: 'before', ref, sha256 }) +
      ' -->\n\n[proof]: ' +
      others[0] +
      ' "Second"\n\n\nEnd.\n',
    2,
  );
  const editor = page.getByRole('textbox', { name: 'Description', exact: true });
  const firstImage = new URL(task.ref).pathname;
  const secondImage = new URL(task.refs[1]).pathname;
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', firstImage);
  await editor.evaluate(selectDescriptionText, 'before-image' as const);
  await page.keyboard.press('Backspace');
  await expect(editor.locator('h2')).toHaveCount(0);
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', secondImage);
  await page.keyboard.press('Control+z');
  await expect(editor.locator('h2')).toHaveText('Heading');
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', firstImage);
  await page.keyboard.press('Control+Shift+z');
  await expect(editor.locator('h2')).toHaveCount(0);
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', secondImage);
  await page.keyboard.press('Control+z');
  await expect(editor.locator('h2')).toHaveText('Heading');
  await expect(editor.locator('.task-image-thumbnail img')).toHaveAttribute('src', firstImage);
  await editor
    .locator('p')
    .filter({ hasText: /^End\.$/ })
    .click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Confirmed.');
  await commitDescription(page, task.id);
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.description).toBe(task.description.replace('End.', 'End. Confirmed.'));
  expect(stored.attachments).toHaveLength(2);
});

test('comment galleries share attachment dedup and release only their own mounted identities', async ({
  page,
}) => {
  const task = await imageTask(page, () => 'Comment image coverage.');
  const attachment = 'a.attachment-row[href="' + new URL(task.ref).pathname + '"]';
  const headers = { Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' };
  const postComment = async (body: string) => {
    await page.getByRole('textbox', { name: 'Comment', exact: true }).fill(body);
    const [created] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/v1/issues/' + task.id + '/comments',
      ),
      page.getByRole('button', { name: 'Comment', exact: true }).click(),
    ]);
    expect(created.status()).toBe(201);
    await expect(page.getByRole('textbox', { name: 'Comment', exact: true })).toHaveValue('');
    return created.json() as Promise<{ id: string; version: number }>;
  };
  const removeImage = async (comment: { id: string; version: number }) => {
    const saved = await page.request.patch('/api/v1/comments/' + comment.id, {
      headers,
      data: { version: comment.version, body: 'Image removed from this comment.' },
    });
    expect(saved.status()).toBe(200);
    // A normal comment mutation refreshes the mounted task detail through its existing query flow.
    await postComment('Refresh the comment thread.');
  };
  await expect(page.locator(attachment)).toHaveCount(1);
  const first = await postComment('![First comment image](' + task.ref + ')');
  await expect(page.locator('.comment .task-image-thumbnail')).toHaveCount(1);
  await expect(page.locator(attachment)).toHaveCount(0);
  const second = await postComment('![Second comment image](' + task.ref + ')');
  await expect(page.locator('.comment .task-image-thumbnail')).toHaveCount(2);
  await removeImage(first);
  await expect(page.locator('.comment .task-image-thumbnail')).toHaveCount(1);
  await expect(page.locator(attachment)).toHaveCount(0);
  await removeImage(second);
  await expect(page.locator('.comment .task-image-thumbnail')).toHaveCount(0);
  await expect(page.locator(attachment)).toHaveCount(1);
  const stored = await (await page.request.get('/api/v1/issues/' + task.id)).json();
  expect(stored.attachments).toHaveLength(1);
  expect(stored.description).toBe(task.description);
});
