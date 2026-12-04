import { test, expect, type Page } from '@playwright/test';
import { login } from './session-fixture';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

test.use({ viewport: { width: 393, height: 740 }, hasTouch: true });

test.afterEach(async ({ page }, info) => {
  if (info.status === 'skipped') return;
  await page.screenshot({ path: info.outputPath('board-final.png') });
  await writeFile(
    info.outputPath('board-gesture-provenance.json'),
    JSON.stringify(
      {
        source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        test: info.title,
        browser: info.project.name,
        viewport: page.viewportSize(),
        status: info.status,
        input: info.title.startsWith('native') ? 'Chromium native CDP touch' : 'DOM gesture events',
        geometry: (await page.locator('.board-cards .issue-card').count())
          ? await geometry(page)
          : null,
      },
      null,
      2,
    ),
  );
});

async function boardPage(page: Page, paginate = false) {
  await page.route('**/api/v1/issues?*', async (route) => {
    const body = await (await route.fetch()).json();
    const [first] = body.data;
    expect(first).toBeTruthy();
    const catalog = await page.request.get('/api/v1/catalog');
    expect(catalog.ok()).toBe(true);
    const [status] = (await catalog.json()).statuses;
    expect(status).toBeTruthy();
    await route.fulfill({
      json: {
        ...body,
        next_cursor: paginate ? 'more-board-tasks' : null,
        data: Array.from({ length: 35 }, (_, i) => ({
          ...first,
          id: `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`,
          key: `TKT-${1001 + i}`,
          title: `Board scroll task ${i + 1}`,
          // Populate the actual first column, so edge-pull evidence shows whole cards.
          team_id: status.team_id,
          status_id: status.id,
          status_name: status.name,
          status_category: status.category,
          status_color: status.color,
          position: i,
        })),
      },
    });
  });
  await login(page);
  await page.getByRole('button', { name: 'Board view', exact: true }).click();
  await expect(page.locator('.board')).toBeVisible();
  const firstColumnCards = page.locator('.board-column').first().locator('.issue-card');
  await expect(firstColumnCards).toHaveCount(35);
  await expect(firstColumnCards.first()).toBeInViewport({ ratio: 1 });
}

// Cross-engine gesture dispatch exercises the real controller and layout. A separate CDP case
// below uses native input to verify default-action cancellation and the post-swipe click.
async function touch(page: Page, type: string, x = 0, y = 0, count = 1) {
  await page.locator('.board').evaluate(
    (el, args) => {
      const event = new Event(args.type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', {
        value:
          args.type === 'touchend' || args.type === 'touchcancel'
            ? []
            : Array.from({ length: args.count }, (_, i) => ({
                identifier: i,
                clientX: args.x + i * 50,
                clientY: args.y,
              })),
      });
      el.dispatchEvent(event);
    },
    { type, x, y, count },
  );
}
/** Keep the final move and release in one browser turn, independent of RPC latency. */
async function fling(page: Page) {
  await page.locator('.board').evaluate(async (el) => {
    const send = (type: string, x: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', {
        value: type === 'touchend' ? [] : [{ identifier: 0, clientX: x, clientY: 420 }],
      });
      el.dispatchEvent(event);
    };
    send('touchstart', 300);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    send('touchmove', 240);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    send('touchmove', 140);
    send('touchend', 140);
  });
}
async function geometry(page: Page) {
  return page.locator('.issues-content').evaluate((el) => {
    const header = el.querySelector('.board-column > header')!.getBoundingClientRect();
    const cards = el.querySelector('.board-cards .issue-card')!.getBoundingClientRect();
    const board = el.querySelector<HTMLElement>('.board')!;
    return {
      left: el.scrollLeft,
      top: el.scrollTop,
      headerX: header.x,
      headerY: header.y,
      cardX: cards.x,
      cardY: cards.y,
      pullX: board.style.getPropertyValue('--board-pull-x'),
      pullY: board.style.getPropertyValue('--board-pull-y'),
      pageX: scrollX,
      pageY: scrollY,
    };
  });
}

test('vertical pull keeps status headers fixed while cards resist and spring back', async ({
  page,
}, info) => {
  await boardPage(page);
  const before = await geometry(page);
  await page.screenshot({ path: info.outputPath('board-rest.png') });
  await touch(page, 'touchstart', 180, 350);
  await touch(page, 'touchmove', 184, 400);
  await touch(page, 'touchmove', 350, 450); // Changing direction must not unlock the original Y axis.
  const pulled = await geometry(page);
  await page.screenshot({ path: info.outputPath('board-vertical-pull.png') });
  expect(pulled.headerY).toBeCloseTo(before.headerY, 0);
  expect(pulled.headerX).toBeCloseTo(before.headerX, 0);
  expect(pulled.cardY).toBeGreaterThan(before.cardY + 20);
  expect(pulled.left).toBe(before.left);
  expect(pulled.pageY).toBe(before.pageY);
  await touch(page, 'touchend');
  await expect
    .poll(async () => Math.abs((await geometry(page)).cardY - before.cardY))
    .toBeLessThan(1);
  expect((await geometry(page)).headerY).toBeCloseTo(before.headerY, 0);
});

test('horizontal pull moves headers and cards together and never changes vertical position', async ({
  page,
}, info) => {
  await boardPage(page);
  const before = await geometry(page);
  await touch(page, 'touchstart', 120, 350);
  await touch(page, 'touchmove', 175, 354);
  await touch(page, 'touchmove', 245, 550); // Y becomes larger later, but X remains locked.
  const pulled = await geometry(page);
  await page.screenshot({ path: info.outputPath('board-horizontal-pull.png') });
  expect(pulled.headerX).toBeGreaterThan(before.headerX + 20);
  expect(pulled.headerX - before.headerX).toBeCloseTo(pulled.cardX - before.cardX, 0);
  expect(pulled.headerY).toBeCloseTo(before.headerY, 0);
  expect(pulled.cardY).toBeCloseTo(before.cardY, 0);
  expect(pulled.top).toBe(before.top);
  await touch(page, 'touchend');
  await expect
    .poll(async () => Math.abs((await geometry(page)).headerX - before.headerX))
    .toBeLessThan(1);
});

test('a new Y gesture stops prior X momentum, and a second finger relinquishes scrolling', async ({
  page,
}) => {
  await boardPage(page);
  await fling(page);
  await expect.poll(async () => (await geometry(page)).left).toBeGreaterThan(160);
  await touch(page, 'touchstart', 180, 450);
  const stopped = await geometry(page);
  await touch(page, 'touchmove', 184, 390);
  await touch(page, 'touchmove', 240, 330);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect((await geometry(page)).left).toBe(stopped.left);
  expect((await geometry(page)).top).toBeGreaterThan(stopped.top);
  await touch(page, 'touchstart', 180, 330, 2);
  const pinching = await geometry(page);
  await touch(page, 'touchmove', 260, 240, 2);
  expect((await geometry(page)).left).toBe(pinching.left);
  expect((await geometry(page)).top).toBe(pinching.top);
  await touch(page, 'touchend');
});

test('diagonal trackpad events keep one axis and preserve native zoom', async ({ page }) => {
  await boardPage(page);
  const scroller = page.locator('.issues-content');
  await scroller.evaluate((el) => {
    for (const delta of [
      { deltaX: 60, deltaY: 7 },
      { deltaX: 30, deltaY: 90 },
    ])
      el.dispatchEvent(new WheelEvent('wheel', { ...delta, bubbles: true, cancelable: true }));
  });
  const horizontal = await geometry(page);
  expect(horizontal.left).toBe(90);
  expect(horizontal.top).toBe(0);
  await scroller.dispatchEvent('wheel', {
    deltaY: 100,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  expect(await geometry(page)).toEqual(horizontal);
});

test('small trackpad jitter cannot choose the wrong axis for the gesture', async ({ page }) => {
  await boardPage(page);
  await page.locator('.issues-content').evaluate((el) => {
    for (const delta of [
      { deltaX: 1, deltaY: 0 },
      { deltaX: 0, deltaY: 60 },
      { deltaX: 80, deltaY: 30 },
    ])
      el.dispatchEvent(new WheelEvent('wheel', { ...delta, bubbles: true, cancelable: true }));
  });
  expect((await geometry(page)).left).toBe(0);
  expect((await geometry(page)).top).toBe(90);
});

test('small wheel gestures still scroll when each burst ends below the intent threshold', async ({
  page,
}) => {
  await boardPage(page);
  const scroller = page.locator('.issues-content');
  for (const top of [8, 16]) {
    await scroller.dispatchEvent('wheel', { deltaY: 8, bubbles: true, cancelable: true });
    await expect.poll(async () => (await geometry(page)).top).toBe(top);
  }
});

test('a trailing zero-delta wheel event cannot strand the edge spring', async ({ page }) => {
  await boardPage(page);
  const before = await geometry(page);
  await page.locator('.issues-content').evaluate((el) => {
    for (const deltaY of [-80, 0])
      el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
  });
  expect((await geometry(page)).cardY).toBeGreaterThan(before.cardY + 20);
  expect((await geometry(page)).headerY).toBeCloseTo(before.headerY, 0);
  await expect
    .poll(async () => Math.abs((await geometry(page)).cardY - before.cardY))
    .toBeLessThan(1);
});

test('pagination below the board remains reachable with the wheel', async ({ page }) => {
  await boardPage(page, true);
  await page
    .locator('.issues-content')
    .dispatchEvent('wheel', { deltaY: 100000, bubbles: true, cancelable: true });
  const more = page.getByRole('button', { name: 'Load more tasks', exact: true });
  await expect(more).toBeVisible();
  await expect
    .poll(() =>
      more.evaluate(
        (el) =>
          el.getBoundingClientRect().bottom -
          el.closest('.issues-content')!.getBoundingClientRect().bottom,
      ),
    )
    .toBeLessThanOrEqual(1);
});

test('an existing text selection does not freeze the next board swipe', async ({ page }) => {
  await boardPage(page);
  await page
    .locator('.board-column h2')
    .first()
    .evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
  await touch(page, 'touchstart', 180, 450);
  await touch(page, 'touchmove', 180, 350);
  expect((await geometry(page)).top).toBeGreaterThan(50);
  await touch(page, 'touchend');
});

test('a tap stops momentum without creating a task, and the next deliberate tap works', async ({
  page,
}) => {
  await boardPage(page);
  await fling(page);
  await expect.poll(async () => (await geometry(page)).left).toBeGreaterThan(160);
  const firstButton = page.locator('.board-column > header button').first();
  // The controller consumes the click belonging to the tap that stopped the active animation.
  const consumed = await firstButton.evaluate((el) => {
    const start = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(start, 'touches', {
      value: [{ identifier: 0, clientX: 200, clientY: 250 }],
    });
    el.dispatchEvent(start);
    const end = new Event('touchend', { bubbles: true, cancelable: true });
    Object.defineProperty(end, 'touches', { value: [] });
    el.dispatchEvent(end);
    const click = new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true });
    return !el.dispatchEvent(click);
  });
  expect(consumed).toBe(true);
  await expect(page.locator('.board')).toBeVisible();
  await touch(page, 'touchstart', 200, 250);
  await touch(page, 'touchend');
  await firstButton.click();
  await expect(page.locator('.board')).toHaveCount(0);
});

test('native diagonal swipe locks its axis and does not activate the header create button', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Native input injection is provided by CDP in Chromium.');
  await boardPage(page);
  const button = page.locator('.board-column > header button').first();
  const box = (await button.boundingBox())!;
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 8; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x - i * 15, y: y + i * 3 }],
    });
    expect((await geometry(page)).top).toBe(0);
  }
  const moved = await geometry(page);
  expect(moved.left).toBeGreaterThan(40);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page).not.toHaveURL(/\/tasks\/new/);
  await expect(page.locator('.board')).toBeVisible();
  expect((await geometry(page)).top).toBe(0);
});
