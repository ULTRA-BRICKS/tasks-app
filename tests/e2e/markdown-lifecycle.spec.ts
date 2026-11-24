/** Collected real-component regressions. Module setup completes before browser pointer actions.
 * Stable host/name locators survive ProseMirror node-view replacement; never decorate its inputs.
 */
import { expect, test, type Page } from '@playwright/test';

type Result = { name: string; pass: boolean; detail: string };
const fixturePath = '/tests/browser/markdown-lifetime.tsx';
async function executeFixture(page: Page): Promise<Result[]> {
  await page.goto('/tests/browser/markdown-lifetime.html');
  await page.evaluate(async (entry) => {
    await import(/* @vite-ignore */ entry);
  }, fixturePath);
  const runCase = (index: number, actionError?: string) =>
    page.evaluate(
      async (args) => {
        const fixture: typeof import('../browser/markdown-lifetime') = await import(
          /* @vite-ignore */ args.entry
        );
        await fixture.runCase(args.index, args.actionError);
      },
      { entry: fixturePath, index, actionError },
    );
  for (const index of [0, 1, 2]) await runCase(index);
  let actionError: string | undefined;
  try {
    await page.evaluate(async (entry) => {
      const fixture: typeof import('../browser/markdown-lifetime') = await import(
        /* @vite-ignore */ entry
      );
      await fixture.prepareRoundtrip();
    }, fixturePath);
    const checkbox = page
      .getByTestId('markdown-fixture')
      .getByRole('checkbox', { name: 'Checked', exact: true });
    await page
      .getByTestId('markdown-fixture')
      .getByRole('textbox', { name: 'Description' })
      .click();
    await expect(
      page.getByTestId('markdown-fixture').getByRole('textbox', { name: 'Description' }),
    ).toBeFocused();
    await expect(checkbox).toBeChecked();
    await checkbox.click();
    await expect(checkbox).not.toBeChecked();
  } catch (error) {
    actionError = String(error);
  }
  try {
    await runCase(3, actionError);
  } finally {
    await page.evaluate(async (entry) => {
      const fixture: typeof import('../browser/markdown-lifetime') = await import(
        /* @vite-ignore */ entry
      );
      await fixture.destroyRoundtrip();
    }, fixturePath);
  }
  for (const index of [4, 5]) await runCase(index);
  const observed = await page.evaluate(async (entry) => {
    const fixture: typeof import('../browser/markdown-lifetime') = await import(
      /* @vite-ignore */ entry
    );
    return fixture.results;
  }, fixturePath);
  await test.info().attach('fixture-results', {
    body: JSON.stringify(observed, null, 2),
    contentType: 'application/json',
  });
  expect(observed).toHaveLength(6);
  return observed;
}

test('shared Markdown editor lifecycle and content regressions are collected', async ({ page }) => {
  const observed = await executeFixture(page);
  expect(observed.filter((result) => !result.pass)).toEqual([]);
});

test('lifecycle fixture rejects when parser isolation is removed', async ({ page }) => {
  let replacements = 0;
  await page.route('**/src/shared/ui/document/rich-description.tsx*', async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const replaced = source.replaceAll('EditorMarkdown.configure', 'Markdown.configure');
    if (source !== replaced) replacements++;
    await route.fulfill({ response, body: replaced });
  });
  const observed = await executeFixture(page);
  expect(replacements).toBeGreaterThan(0);
  expect(observed[0]).toMatchObject({ pass: false });
  expect(observed[0]?.detail).toContain('global parser options');
});
