import { test, expect } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { login } from './session-fixture';

const phase = process.env.TASK_ACTIVITY_EVIDENCE_PHASE === 'before' ? 'before' : 'after';
const disclosure = phase === 'before' ? '2 updates' : 'details: linked 2 tasks';

test('activity identifies linked tasks on desktop and phones, with keyboard disclosure and navigation', async ({
  page,
  browserName,
}, info) => {
  await login(page);
  const headers = { Origin: new URL(page.url()).origin, 'x-tickets-csrf': '1' };
  const catalog = await (await page.request.get('/api/v1/catalog')).json();
  const makeTask = async (title: string) => {
    const response = await page.request.post('/api/v1/issues', {
      headers,
      data: { team_id: catalog.teams[0].id, title },
    });
    expect(response.status()).toBe(201);
    return response.json();
  };
  const source = await makeTask('Readable activity reference acceptance');
  const first = await makeTask('Make everything good');
  const second = await makeTask('Keep the task code and full title readable on narrow screens');
  for (const target of [first, second]) {
    const linked = await page.request.post('/api/v1/issues/' + source.id + '/relations', {
      headers,
      data: { target_id: target.id, type: 'related' },
    });
    expect(linked.status()).toBe(201);
  }
  // Retrying an existing link must not create another completed activity event.
  await page.request.post('/api/v1/issues/' + source.id + '/relations', {
    headers,
    data: { target_id: first.id, type: 'related' },
  });
  const detail = await (await page.request.get('/api/v1/issues/' + source.id)).json();
  expect(
    detail.activity.filter((event: { action: string }) => event.action === 'linked'),
  ).toHaveLength(2);
  await page.goto('/tasks/' + source.id);
  const activity = page.locator('.activity-section');
  const group = activity.getByTestId('activity-entry').last();
  const files: string[] = [];
  const capture = async (name: string) => {
    const filename = 'activity-reference-' + name + '-' + phase + '-' + browserName + '.png';
    const path = info.outputPath(filename);
    await activity.screenshot({ path, animations: 'disabled' });
    await info.attach(name, { path, contentType: 'image/png' });
    files.push(filename);
  };
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const toggle = group.getByRole('button', {
      name: new RegExp('^(View|Hide) ' + disclosure + '$'),
    });
    await expect(toggle).toHaveAccessibleName('View ' + disclosure);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    if (phase === 'after') {
      await expect(group).toContainText('linked 2 tasks');
      await expect(group).not.toContainText('made 2 updates');
    }
    await activity.scrollIntoViewIfNeeded();
    await capture('collapsed-' + width);
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAccessibleName('Hide ' + disclosure);
    await expect(group.getByTestId('activity-group-event')).toHaveCount(2);
    if (phase === 'after')
      for (const target of [first, second]) {
        const link = group.getByRole('link', {
          name: target.key + ': ' + target.title,
          exact: true,
        });
        await expect(link).toBeVisible();
        await expect(link).toHaveAttribute('href', '/tasks/' + target.id);
      }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await capture('expanded-' + width);
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  }
  if (phase === 'after') {
    await group.getByRole('button', { name: 'View details: linked 2 tasks', exact: true }).click();
    await group.getByRole('link', { name: first.key + ': ' + first.title, exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/tasks/' + first.id + '(?:[/?#]|$)'));
    await expect(page.locator('.document-title')).toContainText(first.title);
  }
  await writeFile(
    info.outputPath('activity-reference-provenance.json'),
    JSON.stringify(
      {
        phase,
        source_commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        browser: browserName,
        files,
      },
      null,
      2,
    ),
  );
});
