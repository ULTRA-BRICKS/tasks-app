import { test, expect, type Page } from '@playwright/test';
let pageErrors: string[] = [];
test.beforeEach(({ page, context }) => {
  pageErrors = [];
  const collect = (tab: Page) => tab.on('pageerror', (error) => pageErrors.push(error.message));
  collect(page);
  context.on('page', collect);
});
test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});
async function login(page: Page) {
  await page.goto('/documents');
  await page.getByLabel('Email', { exact: true }).fill('demo@example.test');
  await page.getByLabel('Password', { exact: true }).fill('local-demo-password');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Documents', exact: true })).toBeVisible();
}
async function document(page: Page) {
  const response = await page.request.post('/api/v1/documents', {
    headers: { 'x-tickets-csrf': '1', 'idempotency-key': crypto.randomUUID() },
    data: { title: 'Recovery source', body: 'Source body' },
  });
  expect(response.ok()).toBeTruthy();
  const row: { id: string } = await response.json();
  await page.goto('/documents/' + row.id);
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    'Recovery source',
  );
  return row;
}
test('Knowledge actual two tabs keep the current draft, receive conflict copies without storage echo, preserve unknown schema', async ({
  page,
  context,
}) => {
  await login(page);
  const row = await document(page);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('First unsaved draft');
  const other = await context.newPage();
  await other.goto('/documents/' + row.id);
  await expect(other.getByRole('textbox', { name: 'Title', exact: true })).toBeVisible();
  await other.evaluate(() => {
    Object.assign(window, { recoveryWrites: 0 });
    const localSet = localStorage.setItem.bind(localStorage);
    const sessionSet = sessionStorage.setItem.bind(sessionStorage);
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key.startsWith('tickets-knowledge:'))
        Object.assign(window, { recoveryWrites: Reflect.get(window, 'recoveryWrites') + 1 });
      return this === localStorage ? localSet(key, value) : sessionSet(key, value);
    };
  });
  await title.fill('First newer local draft');
  await other.getByText(/Recover saved drafts/).click();
  await expect(other.getByText('First newer local draft', { exact: true })).toBeVisible();
  expect(await other.evaluate(() => Reflect.get(window, 'recoveryWrites'))).toBe(0);
  await other.getByRole('textbox', { name: 'Title', exact: true }).fill('Second concurrent draft');
  await expect(page.getByText(/Recover saved drafts/)).toBeVisible();
  await expect(title).toHaveValue('First newer local draft');
  const unknown = await other.evaluate(() => {
    const key = Object.keys(localStorage).find(
      (key) => key.startsWith('tickets-knowledge:draft-v1:') && !key.includes(':session:'),
    );
    if (!key) throw Error('No actual recovery record');
    const raw = localStorage.getItem(key);
    if (!raw) throw Error('Missing recovery record');
    const value = JSON.stringify({ ...JSON.parse(raw), schema: 999 });
    localStorage.setItem(key, value);
    return { key, value };
  });
  await expect(page.getByText(/unsupported draft format was preserved unchanged/)).toBeVisible();
  await expect(title).toHaveValue('First newer local draft');
  expect(await other.evaluate((key) => localStorage.getItem(key), unknown.key)).toBe(unknown.value);
  await other.close();
});
test('Knowledge quota failure retains the real draft and retry persists the current value', async ({
  page,
}) => {
  await login(page);
  await document(page);
  await page.evaluate(() => {
    Object.assign(window, { failRecovery: true });
    const localSet = localStorage.setItem.bind(localStorage);
    const sessionSet = sessionStorage.setItem.bind(sessionStorage);
    Storage.prototype.setItem = function (key, value) {
      if (
        this === localStorage &&
        key.startsWith('tickets-knowledge:') &&
        Reflect.get(window, 'failRecovery')
      )
        throw new DOMException('Synthetic quota', 'QuotaExceededError');
      return this === localStorage ? localSet(key, value) : sessionSet(key, value);
    };
  });
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Quota retained title');
  await expect(page.getByRole('region', { name: 'Draft storage warning' })).toBeVisible();
  await page.evaluate(() => Object.assign(window, { failRecovery: false }));
  await page.getByRole('button', { name: 'Retry draft storage', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Draft storage warning' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    'Quota retained title',
  );
});
test('Knowledge late acknowledgement cannot clean a newer same-value title intent', async ({
  page,
}) => {
  await login(page);
  const row = await document(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route('**/api/v1/documents/' + row.id, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const response = await route.fetch();
    started();
    await gate;
    await route.fulfill({ response });
  });
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Same title');
  await title.press('Enter');
  await dispatched;
  await title.fill('Temporary intent');
  await title.fill('Same title');
  release();
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
  await expect(title).toHaveValue('Same title');
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Same title');
});
test('Knowledge acknowledged outcome clears only its captured recovery intent after leaving the editor', async ({
  page,
}) => {
  await login(page);
  const row = await document(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route('**/api/v1/documents/' + row.id, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const response = await route.fetch();
    started();
    await gate;
    await route.fulfill({ response });
  });
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Acknowledged after leave');
  await title.press('Enter');
  await dispatched;
  const captured = await page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([key]) => key.startsWith('tickets-knowledge:draft-v1:'))
      .map(([, raw]) => JSON.parse(raw))
      .find(
        (envelope) =>
          typeof envelope.value === 'string' &&
          JSON.parse(envelope.value).title === 'Acknowledged after leave',
      ),
  );
  await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Documents', exact: true })).toBeVisible();
  release();
  await expect
    .poll(() =>
      page.evaluate(
        (version: string) =>
          Object.entries(localStorage)
            .filter(([key]) => key.startsWith('tickets-knowledge:draft-v1:'))
            .some(([, raw]) => {
              const envelope = JSON.parse(raw);
              return envelope.acknowledgedVersion === version && envelope.value === null;
            }),
        captured.valueVersion,
      ),
    )
    .toBe(true);
  const response = await page.request.get('/api/v1/documents/' + row.id);
  expect((await response.json()).title).toBe('Acknowledged after leave');
});
test('an ambiguous creation attempt freezes recovery controls as well as the current input', async ({
  page,
  context,
}, testInfo) => {
  await login(page);
  const other = await context.newPage();
  await other.goto('/documents/new');
  await other.getByRole('textbox', { name: 'Title', exact: true }).fill('Other retained creation');
  await page.goto('/documents/new');
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Frozen creation payload');
  await page.route('**/api/v1/documents', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch();
    await route.fulfill({
      status: 503,
      json: { error: { code: 'AMBIGUOUS', message: 'Ambiguous creation outcome' } },
    });
  });
  await page.getByRole('button', { name: 'Create document', exact: true }).click();
  await expect(page.getByText('Ambiguous creation outcome', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).not.toBeEditable();
  await page.getByText(/Recover saved drafts/).click();
  await expect(
    page.getByRole('button', { name: 'Recover this copy', exact: true }).first(),
  ).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('frozen-recovery.png'), fullPage: true });
  await other.close();
});
test('archive failure preserves the editor and clears after a successful edit retry', async ({
  page,
}) => {
  await login(page);
  const row = await document(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    started = resolve;
  });
  let failedEdit = false;
  await page.route('**/api/v1/documents/' + row.id, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    if (!route.request().postDataJSON().archived) {
      if (!failedEdit) {
        failedEdit = true;
        return route.fulfill({
          status: 503,
          json: { error: { code: 'EDIT_RETRY', message: 'Current edit failure' } },
        });
      }
      return route.continue();
    }
    started();
    await gate;
    await route.fulfill({
      status: 503,
      json: { error: { code: 'ARCHIVE_RETRY', message: 'Archive failed locally' } },
    });
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'document actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive document', exact: true }).click();
  await dispatched;
  try {
    await expect(page.getByText('Saving…', { exact: true })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByText('Archive failed locally', { exact: true })).toBeVisible();
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await expect(title).toBeEditable();
  await title.fill('Edit after archive failure');
  await title.press('Enter');
  await expect(page.getByText('Current edit failure', { exact: true })).toBeVisible();
  await expect(page.getByText('Archive failed locally', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry save', exact: true }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(page.getByText('Archive failed locally', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(title).toHaveValue('Edit after archive failure');
});
test('an invalid acknowledgement version cannot delete the recoverable draft', async ({ page }) => {
  await login(page);
  const row = await document(page);
  await page.route('**/api/v1/documents/' + row.id, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await route.fulfill({
      status: 200,
      json: {
        id: row.id,
        title: 'False acknowledgement',
        body: 'Source body',
        version: 1,
        updated_at: '',
        archived_at: null,
      },
    });
  });
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Retained on invalid acknowledgement');
  await title.press('Enter');
  await expect(
    page.getByText('The server did not advance the document version. Your draft is retained.', {
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(title).toHaveValue('Retained on invalid acknowledgement');
});
for (const invalid of ['different object', 'invalid knowledge record'] as const) {
  test(`a ${invalid} response cannot acknowledge the current draft`, async ({ page }) => {
    await login(page);
    const row = await document(page);
    await page.route('**/api/v1/documents/' + row.id, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await route.fulfill({
        status: 200,
        json:
          invalid === 'different object'
            ? {
                id: 'another-object',
                title: 'Wrong object',
                body: 'Body',
                version: 2,
                updated_at: '',
                archived_at: null,
              }
            : { id: row.id, title: 'Malformed object', body: 'Body', version: 2 },
      });
    });
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    await title.fill('Keep current draft ' + invalid);
    await title.press('Enter');
    await expect(page.getByText(new RegExp('server returned .*' + invalid))).toBeVisible();
    await page.reload();
    await expect(title).toHaveValue('Keep current draft ' + invalid);
  });
}
test('acknowledgement storage failure warns until retry clears the complete warning UI', async ({
  page,
}) => {
  await login(page);
  const row = await document(page);
  await page.evaluate(() => {
    Object.assign(window, { failReceipt: true });
    const localSet = localStorage.setItem.bind(localStorage);
    const sessionSet = sessionStorage.setItem.bind(sessionStorage);
    Storage.prototype.setItem = function (key, value) {
      if (
        key.startsWith('tickets-knowledge:') &&
        value.includes('"acknowledgedVersion"') &&
        Reflect.get(window, 'failReceipt')
      )
        throw new Error('Synthetic receipt storage failure');
      return this === localStorage ? localSet(key, value) : sessionSet(key, value);
    };
  });
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Receipt warning title');
  await title.press('Enter');
  await expect(page.getByRole('region', { name: 'Draft storage warning' })).toBeVisible();
  expect((await (await page.request.get('/api/v1/documents/' + row.id)).json()).title).toBe(
    'Receipt warning title',
  );
  await page.evaluate(() => Object.assign(window, { failReceipt: false }));
  await page.getByRole('button', { name: 'Retry draft storage', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Draft storage warning' })).toHaveCount(0);
  await expect(
    page.getByText(
      'Local storage could not retain a copy. Keep this tab open and copy your text before leaving.',
      { exact: true },
    ),
  ).toHaveCount(0);
});
