import { expect, test } from '@playwright/test';

test('diagnostic: login controls retain state through the native submit boundary', async ({ page }) => {
  const posts: string[] = [];
  const statuses: Array<{ path: string; status: number }> = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/login')
      posts.push(request.method());
  });
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/')) statuses.push({ path, status: response.status() });
  });
  await page.addInitScript(() => {
    const entries: Array<Record<string, unknown>> = [];
    Object.defineProperty(window, '__loginEvents', { value: entries });
    for (const kind of ['beforeinput', 'input', 'change', 'invalid', 'submit', 'click', 'focus', 'keydown', 'keyup']) {
      document.addEventListener(kind, (event) => {
        const target = event.target;
        if (!(target instanceof Element) || !target.closest('.auth-form')) return;
        const record = (phase: string) => {
          if (entries.length >= 60) return;
          entries.push({
            event: kind, phase, at: performance.now(), tag: target.tagName,
            type: target instanceof HTMLInputElement ? target.type : undefined,
            length: target instanceof HTMLInputElement ? target.value.length : undefined,
            valid: target instanceof HTMLInputElement ? target.validity.valid : undefined,
            connected: target.isConnected,
          });
        };
        record('capture');
        queueMicrotask(() => record('microtask'));
      }, true);
    }
  });
  try {
    // Keep the original helper's timing: no extra await/assert between these actions.
    await page.goto('/issues');
    await page.getByLabel('Email', { exact: true }).fill('demo@example.test');
    await page.getByLabel('Password', { exact: true }).fill('local-demo-password');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect.poll(() => posts.length, { timeout: 3000 }).toBe(1);
    await expect(page.getByRole('heading', { name: 'All issues', exact: true })).toBeVisible();
  } finally {
    const controls = await page.locator('.auth-form input').evaluateAll((nodes) =>
      nodes.map((node) => {
        const input = node as HTMLInputElement;
        return { type: input.type, length: input.value.length, valid: input.validity.valid };
      }),
    );
    const events = await page.evaluate(() =>
      (window as Window & { __loginEvents?: Array<Record<string, unknown>> }).__loginEvents ?? [],
    );
    console.log(JSON.stringify({ posts: posts.length, statuses, controls, events }));
  }
});


for (const mode of ['fill', 'pressSequentially'] as const) {
  test(`diagnostic: plain HTML ${mode} dispatches native text input`, async ({ page }) => {
    await page.setContent('<form><label>Email<input type="email" name="email" required></label><label>Password<input type="password" name="password" required></label><button type="submit">Continue</button></form>');
    await page.evaluate(() => {
      const events: Array<Record<string, unknown>> = [];
      Object.defineProperty(window, '__plainEvents', { value: events });
      for (const kind of ['beforeinput', 'input', 'change', 'invalid', 'submit', 'click', 'focus', 'keydown', 'keyup'])
        document.addEventListener(kind, (event) => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (kind === 'submit') event.preventDefault();
          events.push({
            event: kind, at: performance.now(), tag: target.tagName,
            type: target instanceof HTMLInputElement ? target.type : undefined,
            length: target instanceof HTMLInputElement ? target.value.length : undefined,
            valid: target instanceof HTMLInputElement ? target.validity.valid : undefined,
            focused: target === document.activeElement,
          });
        }, true);
    });
    try {
      const email = page.getByLabel('Email', { exact: true });
      const password = page.getByLabel('Password', { exact: true });
      if (mode === 'fill') {
        await email.fill('fixture@example.test');
        await password.fill('synthetic-password');
      } else {
        await email.pressSequentially('fixture@example.test');
        await password.pressSequentially('synthetic-password');
      }
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      const lengths = await page.locator('input').evaluateAll((inputs) => inputs.map((node) => (node as HTMLInputElement).value.length));
      expect(lengths).toEqual([20, 18]);
      const kinds = await page.evaluate(() => ((window as Window & { __plainEvents?: Array<{event: string}> }).__plainEvents ?? []).map((entry) => entry.event));
      expect(kinds).toContain('input');
      expect(kinds).toContain('submit');
      expect(kinds).not.toContain('invalid');
    } finally {
      console.log(JSON.stringify(await page.evaluate(() => ({
        userAgent: navigator.userAgent,
        events: (window as Window & { __plainEvents?: Array<Record<string, unknown>> }).__plainEvents ?? [],
        controls: Array.from(document.querySelectorAll('input')).map((input) => ({ type: input.type, length: input.value.length, valid: input.validity.valid, focused: input === document.activeElement })),
      }))));
    }
  });
}
