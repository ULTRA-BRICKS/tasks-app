// CI-only built-shell upgrade acceptance: real built workers and candidate auth routes.
// The isolated Tasks database and native Chat transport use synthetic fixture identities.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium, webkit } from '@playwright/test';
import { sharedFixture } from './unit/glide-session-fixture.mjs';
const candidate = await sharedFixture();
const beforeRoot = resolve(process.argv[2]);
const afterRoot = resolve('dist');
let upgraded = false,
  lastClient;
const loginResponses = [];
const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
async function serveAuth(request, response, path) {
  if (!upgraded) {
    response.writeHead(path === '/api/auth/options' ? 200 : 401, headers);
    response.end(
      JSON.stringify(
        path === '/api/auth/options'
          ? { passwordReset: false }
          : { error: { code: 'UNAUTHORIZED', message: 'Synthetic anonymous baseline session' } },
      ),
    );
    return;
  }
  lastClient = request.headers['x-tickets-client'];
  const incoming = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') incoming.set(key, value);
  }
  // Only the fixture's loopback browser origin is adapted to the configured candidate origin.
  // Actual candidate CSRF, client-version and cookie issuance boundaries still execute.
  if (incoming.get('origin') === origin) incoming.set('origin', candidate.env.APP_URL);
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const reply = await candidate.app.fetch(
    new Request(candidate.env.APP_URL + request.url, {
      method: request.method,
      headers: incoming,
      ...(body.length ? { body } : {}),
    }),
  );
  const cookies = reply.headers.getSetCookie();
  if (path === '/api/auth/login')
    loginResponses.push({ status: reply.status, setCookieCount: cookies.length });
  response.writeHead(reply.status, {
    ...Object.fromEntries(reply.headers),
    ...(cookies.length ? { 'set-cookie': cookies } : {}),
  });
  response.end(Buffer.from(await reply.arrayBuffer()));
}
function assertOldLoginRefused() {
  assert.deepEqual(loginResponses, [{ status: 426, setCookieCount: 0 }]);
  assert.equal(
    candidate.native.calls.filter((call) => call.url.endsWith('/login')).length,
    0,
    'old client must not reach the native login transport',
  );
}
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path.startsWith('/api/')) {
    await serveAuth(request, response, path);
    return;
  }
  const root = upgraded ? afterRoot : beforeRoot;
  let file = resolve(root, '.' + path);
  if (!file.startsWith(root + sep)) file = resolve(root, 'index.html');
  try {
    if (!(await stat(file)).isFile()) throw new Error('not a file');
  } catch {
    file = resolve(root, 'index.html');
  }
  response.writeHead(200, {
    'content-type':
      {
        '.html': 'text/html',
        '.js': 'application/javascript',
        '.css': 'text/css',
        '.svg': 'image/svg+xml',
      }[extname(file)] || 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  response.end(await readFile(file));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = 'http://127.0.0.1:' + server.address().port;
await mkdir('upgrade-evidence', { recursive: true });
try {
  for (const { name, launcher } of [
    { name: 'chromium', launcher: chromium },
    { name: 'webkit', launcher: webkit },
  ]) {
    upgraded = false;
    loginResponses.length = 0;
    candidate.native.calls.length = 0;
    lastClient = undefined;
    const browser = await launcher.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await page.goto(origin + '/tasks/shared-upgrade-fixture');
      await page.getByRole('heading', { name: 'Welcome back', exact: true }).waitFor();
      await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
      });
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
      await page.getByLabel('Email', { exact: true }).fill('fixture@example.test');
      await page.getByLabel('Password', { exact: true }).fill('synthetic-only');
      upgraded = true;
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await page.getByText('Tasks has a sign-in update.', { exact: false }).waitFor();
      assertOldLoginRefused();
      await page.evaluate(async () => {
        await (await navigator.serviceWorker.getRegistration()).update();
      });
      await page.getByRole('button', { name: 'Reload to update', exact: true }).waitFor();
      await page.screenshot({ path: `upgrade-evidence/${name}-before.png`, fullPage: true });
      await page.getByRole('button', { name: 'Reload to update', exact: true }).click();
      await page.getByLabel('Email or username', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Continue', exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/tasks/shared-upgrade-fixture');
      assert.equal(lastClient, 'glide-browser-v1');
      assertOldLoginRefused();
      await page.screenshot({ path: `upgrade-evidence/${name}-after.png`, fullPage: true });
      await writeFile(
        `upgrade-evidence/${name}-provenance.json`,
        JSON.stringify(
          {
            source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
            baseline: execFileSync('git', ['-C', resolve(beforeRoot, '..'), 'rev-parse', 'HEAD'], {
              encoding: 'utf8',
            }).trim(),
            engine: name,
            installedWorkerUpgrade: true,
            oldClientLoginRefusedBeforeIssuance: true,
            candidateAuthRoutes: true,
            nativeLoginCalls: candidate.native.calls.filter((call) => call.url.endsWith('/login'))
              .length,
            observedLoginResponses: loginResponses,
            fixture:
              'Real production builds and service workers; actual candidate auth routes; isolated synthetic database/native transport; loopback origin adapted to configured candidate origin',
          },
          null,
          2,
        ),
      );
      await context.close();
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise((done) => server.close(done));
  await candidate.close();
}
