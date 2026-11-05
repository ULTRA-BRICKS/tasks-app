import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browserCommand,
  clientName,
  loginOrigin,
  pkcePair,
} from '../../packages/cli/browser-login.mjs';
import { fixture } from './helpers.mjs';

const cli = new URL('../../packages/cli/tickets.mjs', import.meta.url).pathname;
const browser = new URL('./cli-fake-browser.mjs', import.meta.url).pathname;
const dirs = [];
async function configDir() {
  const dir = await mkdtemp(join(tmpdir(), 'tasks-cli-login-'));
  dirs.push(dir);
  return dir;
}
async function run(args, { env = {}, dir } = {}) {
  dir ??= await configDir();
  const clean = { ...process.env };
  for (const key of ['BROWSER', 'DISPLAY', 'WAYLAND_DISPLAY', 'TICKETS_URL', 'TICKETS_TOKEN'])
    delete clean[key];
  const child = Bun.spawn([process.execPath, cli, ...args], {
    env: { ...clean, TICKETS_CONFIG_DIR: dir, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err, dir };
}
const absent = (path) =>
  stat(path).then(
    () => false,
    () => true,
  );
const stored = async (dir) => JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
const errorCode = (result) => JSON.parse(result.err.trim().split('\n').at(-1)).error.code;
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

test('login origin: only a bare https origin (or http on localhost) can hold a credential', () => {
  expect(loginOrigin('https://tasks.glide.vc')).toBe('https://tasks.glide.vc');
  expect(loginOrigin('https://tasks.glide.vc/')).toBe('https://tasks.glide.vc');
  expect(loginOrigin('http://127.0.0.1:8888')).toBe('http://127.0.0.1:8888');
  for (const bad of [
    'http://tasks.glide.vc',
    'https://tasks.glide.vc/app',
    'https://tasks.glide.vc/?next=x',
    'https://user:pw@tasks.glide.vc',
    'ftp://tasks.glide.vc',
    'tasks.glide.vc',
  ])
    expect(() => loginOrigin(bad)).toThrow();
});

test('browser launch: honours $BROWSER, needs a display on Linux, never guesses elsewhere', () => {
  const url = 'https://tasks.example/cli/authorize';
  expect(browserCommand(url, { env: { BROWSER: '/bin/true' }, platform: 'linux' })).toEqual({
    command: '/bin/true',
    args: [url],
  });
  expect(browserCommand(url, { env: {}, platform: 'linux' })).toBeNull();
  expect(browserCommand(url, { env: { DISPLAY: ':0' }, platform: 'linux' })?.command).toBe(
    'xdg-open',
  );
  expect(browserCommand(url, { env: {}, platform: 'darwin' })?.command).toBe('open');
});

test('PKCE pairs are S256 and the client name is safe to put in a URL and a token name', () => {
  const { verifier, challenge } = pkcePair();
  expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(challenge).toBe(new Bun.CryptoHasher('sha256').update(verifier).digest('base64url'));
  expect(clientName('my laptop/../é\n')).toMatch(/^[A-Za-z0-9 ._@:-]+$/);
  expect(clientName('x'.repeat(200))).toHaveLength(64);
});

let fake;
let tokenOrigin;
// 'pending' never approves; 'flaky' fails twice in different ways, then approves; 'down' always fails.
let deviceBehavior = 'pending';
let devicePolls = 0;
const seen = [];
const errorBody = (code, status) => Response.json({ error: { code } }, { status });
const issuedToken = (origin) =>
  Response.json({
    token_type: 'Bearer',
    token: 'tkt_fake-token',
    origin: tokenOrigin ?? origin,
    expires_at: '2030-01-01T00:00:00.000Z',
    user: { email: 'u@example.test' },
    workspace: { name: 'W' },
  });
/** The answer to one poll of the device grant, per `deviceBehavior`. */
function devicePoll(origin) {
  if (deviceBehavior === 'pending') return errorBody('authorization_pending', 400);
  if (deviceBehavior === 'down') return errorBody('INTERNAL_ERROR', 503);
  if (deviceBehavior === 'flaky' && ++devicePolls === 1) return errorBody('INTERNAL_ERROR', 503);
  if (deviceBehavior === 'flaky' && devicePolls === 2)
    return new Response('<html>504</html>', { status: 504 });
  return issuedToken(origin);
}
const routes = {
  '/api/auth/cli/token': async (request, origin) =>
    (await request.json()).grant_type === 'device_code' ? devicePoll(origin) : issuedToken(origin),
  '/api/auth/cli/device': (request, origin) =>
    Response.json({
      device_code: 'dc.x.y',
      user_code: 'BCDFG-HJKLM',
      origin: tokenOrigin ?? origin,
      verification_uri: (tokenOrigin ?? origin) + '/cli/device',
      expires_in: 600,
      interval: 1,
    }),
  '/api/v1/me': (request) =>
    request.headers.get('authorization') === 'Bearer tkt_fake-token'
      ? Response.json({ id: 'u' })
      : errorBody('UNAUTHENTICATED', 401),
};
beforeAll(() => {
  fake = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}`);
      return (
        (await routes[url.pathname]?.(request, url.origin)) ?? new Response('no', { status: 404 })
      );
    },
  });
});
afterAll(() => fake.stop(true));
beforeEach(() => {
  tokenOrigin = undefined;
  deviceBehavior = 'pending';
  devicePolls = 0;
});
const login = (mode, extra = [], env = {}) => {
  tokenOrigin = env.TOKEN_ORIGIN;
  return run(['auth', 'login', '--url', fake.url.origin, ...extra], {
    env: { BROWSER: browser, FAKE_BROWSER_MODE: mode, ...env },
  });
};

test('browser login stores the token with 0600 and the origin it was issued for', async () => {
  const result = await login('approve', ['--login-timeout', '20']);
  expect(result.code).toBe(0);
  expect(result.out).toContain('Authenticated');
  expect(result.err).toContain('/cli/authorize?');
  const config = await stored(result.dir);
  expect(config).toMatchObject({ url: fake.url.origin, token: 'tkt_fake-token' });
  expect((await stat(join(result.dir, 'config.json'))).mode & 0o777).toBe(0o600);
  expect(result.err + result.out).not.toContain('tkt_fake-token');
});

test('a callback with the wrong state is ignored and stores nothing', async () => {
  const result = await login('bad-state', ['--login-timeout', '1']);
  expect(errorCode(result)).toBe('LOGIN_TIMEOUT');
  expect(await absent(join(result.dir, 'config.json'))).toBe(true);
});

test('hostile requests to the loopback port are survived and the real callback still completes', async () => {
  const result = await login('hostile-then-approve', ['--login-timeout', '20']);
  expect(result.code).toBe(0);
  expect((await stored(result.dir)).token).toBe('tkt_fake-token');
});

test('a forged callback does not stop the real one from completing the login', async () => {
  const result = await login('forged-first', ['--login-timeout', '20']);
  expect(result.code).toBe(0);
  expect((await stored(result.dir)).token).toBe('tkt_fake-token');
});

test('a callback from another issuer is refused', async () => {
  const result = await login('foreign-iss', ['--login-timeout', '20']);
  expect(errorCode(result)).toBe('ORIGIN_MISMATCH');
  expect(await absent(join(result.dir, 'config.json'))).toBe(true);
});

test('a credential issued for another origin is refused even with a valid code', async () => {
  const result = await login('approve', ['--login-timeout', '20'], {
    TOKEN_ORIGIN: 'https://evil.example',
  });
  expect(errorCode(result)).toBe('ORIGIN_MISMATCH');
  expect(await absent(join(result.dir, 'config.json'))).toBe(true);
});

test('a denied browser approval fails with an authentication exit code', async () => {
  const result = await login('denied', ['--login-timeout', '20']);
  expect(result.code).toBe(3);
  expect(errorCode(result)).toBe('ACCESS_DENIED');
});

test('no callback before the deadline times out', async () => {
  const started = Date.now();
  const result = await login('none', ['--login-timeout', '1']);
  expect(errorCode(result)).toBe('LOGIN_TIMEOUT');
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(await absent(join(result.dir, 'config.json'))).toBe(true);
});

test('the login timeout must be a bounded integer', async () => {
  for (const value of ['0', '901', 'abc', '1.5']) {
    const result = await login('approve', ['--login-timeout', value]);
    expect(result.code).toBe(2);
  }
});

test('without a browser the device code is printed, and a never-approved code times out', async () => {
  const result = await run(['auth', 'login', '--url', fake.url.origin, '--login-timeout', '2'], {
    env: { BROWSER: browser, FAKE_BROWSER_MODE: 'fail' },
  });
  expect(result.err).toContain('using the device code');
  expect(result.err).toContain('BCDFG-HJKLM');
  expect(result.err).toContain(`${fake.url.origin}/cli/device\n`);
  expect(errorCode(result)).toBe('LOGIN_TIMEOUT');
});

test('--device works with piped stdin (ssh without a tty)', async () => {
  const dir = await configDir();
  const child = Bun.spawn(
    [
      process.execPath,
      cli,
      'auth',
      'login',
      '--url',
      fake.url.origin,
      '--device',
      '--login-timeout',
      '2',
    ],
    {
      env: { ...process.env, TICKETS_CONFIG_DIR: dir },
      stdin: new Response('ignored\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const err = await new Response(child.stderr).text();
  await child.exited;
  expect(err).toContain('BCDFG-HJKLM');
  expect(err).not.toContain('--with-token');
  expect(errorCode({ err })).toBe('LOGIN_TIMEOUT');
});

test('a device code that points outside the origin is refused before it is shown', async () => {
  tokenOrigin = 'https://evil.example';
  const result = await run(['auth', 'login', '--url', fake.url.origin, '--device'], {});
  expect(errorCode(result)).toBe('ORIGIN_MISMATCH');
  expect(result.err).not.toContain('BCDFG-HJKLM');
});

test('login refuses a non-https or path-bearing --url before any request', async () => {
  seen.length = 0;
  // The second target is reachable (localhost http), so an empty `seen` proves nothing was sent.
  for (const url of ['http://tasks.example.test', `${fake.url.origin}/app`])
    expect((await run(['auth', 'login', '--url', url], {})).code).toBe(2);
  expect(seen).toEqual([]);
});

test('piped input without --with-token is refused instead of silently starting a browser flow', async () => {
  seen.length = 0;
  const dir = await configDir();
  const child = Bun.spawn([process.execPath, cli, 'auth', 'login', '--url', fake.url.origin], {
    env: {
      ...process.env,
      TICKETS_CONFIG_DIR: dir,
      BROWSER: browser,
      FAKE_BROWSER_MODE: 'approve',
    },
    stdin: new Response('tkt_fake-token\n'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const err = await new Response(child.stderr).text();
  expect(await child.exited).toBe(2);
  expect(err).toContain('--with-token');
  expect(seen).toEqual([]);
  expect(await absent(join(dir, 'config.json'))).toBe(true);
});

test('a stored credential is never sent to a different origin', async () => {
  const dir = await configDir();
  await Bun.write(
    join(dir, 'config.json'),
    JSON.stringify({ url: 'https://tasks.example.test', token: 'tkt_secret' }),
  );
  seen.length = 0;
  const result = await run(['api', 'GET', '/api/v1/me', '--url', fake.url.origin], { dir });
  expect(result.code).toBe(3);
  expect(errorCode(result)).toBe('ORIGIN_MISMATCH');
  expect(seen).toEqual([]);
});

test('piping a token still works behind --with-token', async () => {
  const dir = await configDir();
  const child = Bun.spawn(
    [process.execPath, cli, 'auth', 'login', '--url', fake.url.origin, '--with-token'],
    {
      env: { ...process.env, TICKETS_CONFIG_DIR: dir },
      stdin: new Response('tkt_fake-token\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  expect(await child.exited).toBe(0);
  expect((await stored(dir)).token).toBe('tkt_fake-token');
});

// The whole flow against the real application, with a scripted browser that signs in and approves.
let real, realServer, realFixture;
beforeAll(async () => {
  realServer = Bun.serve({ port: 0, fetch: (request) => realFixture.app.fetch(request) });
  realFixture = await fixture({ APP_URL: `http://127.0.0.1:${realServer.port}` });
  real = `http://127.0.0.1:${realServer.port}`;
});
afterAll(async () => {
  realServer?.stop(true);
  await realFixture?.close();
});

test('real server, browser loopback: login stores a token that the CLI then uses', async () => {
  const result = await run(['auth', 'login', '--url', real, '--login-timeout', '30'], {
    env: { BROWSER: browser, FAKE_BROWSER_MODE: 'real' },
  });
  expect(result.err).toContain('Signed in as owner@example.test');
  expect(result.code).toBe(0);
  const config = await stored(result.dir);
  expect(config.url).toBe(real);
  expect(config.token).toStartWith('tkt_');
  const me = await run(['api', 'GET', '/api/v1/me'], { dir: result.dir });
  expect(JSON.parse(me.out).email).toBe('owner@example.test');
  const tokens = (await realFixture.request('GET', '/api/v1/tokens')).data;
  expect(
    tokens.some(
      (t) =>
        t.name.startsWith('CLI ') &&
        JSON.stringify([].concat(JSON.parse(t.scopes))) === '["read","write"]',
    ),
  ).toBe(true);
});

test('real server: a forged state or a denial leaves no credential and no new token', async () => {
  const before = (await realFixture.request('GET', '/api/v1/tokens')).data.length;
  for (const [mode, code, wait] of [
    ['real-bad-state', 'LOGIN_TIMEOUT', '2'],
    ['real-denied', 'ACCESS_DENIED', '30'],
  ]) {
    const result = await run(['auth', 'login', '--url', real, '--login-timeout', wait], {
      env: { BROWSER: browser, FAKE_BROWSER_MODE: mode },
    });
    expect(errorCode(result)).toBe(code);
    expect(await absent(join(result.dir, 'config.json'))).toBe(true);
  }
  expect((await realFixture.request('GET', '/api/v1/tokens')).data.length).toBe(before);
});

test('real server, device code: approving the displayed code in the browser completes the CLI', async () => {
  const dir = await configDir();
  const child = Bun.spawn(
    [process.execPath, cli, 'auth', 'login', '--url', real, '--device', '--login-timeout', '60'],
    {
      env: { ...process.env, TICKETS_CONFIG_DIR: dir },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const reader = child.stderr.getReader();
  let err = '';
  let userCode;
  while (!userCode) {
    const { value, done } = await reader.read();
    if (done) break;
    err += new TextDecoder().decode(value);
    userCode = err.match(/code ([BCDFGHJKLMNPQRSTVWXZ]{5}-[BCDFGHJKLMNPQRSTVWXZ]{5})/)?.[1];
  }
  expect(userCode).toBeDefined();
  expect(err).toContain(`${real}/cli/device\n`);
  const approved = await realFixture.request('POST', '/api/auth/cli/device/approve', {
    user_code: userCode,
  });
  expect(approved.status).toBe(200);
  expect(await child.exited).toBe(0);
  expect((await stored(dir)).token).toStartWith('tkt_');
}, 30_000);

test('a transient server or network error while polling does not end a device login', async () => {
  deviceBehavior = 'flaky';
  const result = await run(
    ['auth', 'login', '--url', fake.url.origin, '--device', '--login-timeout', '30'],
    { env: {} },
  );
  expect(result.code).toBe(0);
  expect(devicePolls).toBe(3);
  expect((await stored(result.dir)).token).toBe('tkt_fake-token');
});

test('polling stops at the deadline when the server keeps failing', async () => {
  deviceBehavior = 'down';
  const started = Date.now();
  const result = await run(
    ['auth', 'login', '--url', fake.url.origin, '--device', '--login-timeout', '3'],
    { env: {} },
  );
  expect(errorCode(result)).toBe('LOGIN_TIMEOUT');
  expect(Date.now() - started).toBeLessThan(15_000);
});
