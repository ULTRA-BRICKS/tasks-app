import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
  mkdir,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  browserCommand,
  clientName,
  loginOrigin,
  pkcePair,
} from '../../packages/cli/browser-login.mjs';
import { fixture } from './helpers.mjs';
import { authLogin } from '../../packages/cli/auth-login.mjs';
import { saveCredential, withCredentialLock } from '../../packages/cli/credential-store.mjs';
import {
  completeStoredCredential,
  completeStoredCredentialOrWarn,
} from '../../packages/cli/credential-completion.mjs';

const cli = new URL('../../packages/cli/tickets.mjs', import.meta.url).pathname;
const browser = new URL('./cli-fake-browser.mjs', import.meta.url).pathname;
const dirs = [];
async function configDir() {
  const dir = await mkdtemp(join(tmpdir(), 'tasks-cli-login-'));
  dirs.push(dir);
  return dir;
}
function spawnCli(args, { env = {}, dir, stdin = 'ignore' }) {
  const clean = { ...process.env };
  for (const key of ['BROWSER', 'DISPLAY', 'WAYLAND_DISPLAY', 'TICKETS_URL', 'TICKETS_TOKEN'])
    delete clean[key];
  return Bun.spawn([process.execPath, cli, ...args], {
    env: { ...clean, TICKETS_CONFIG_DIR: dir, ...env },
    stdin,
    stdout: 'pipe',
    stderr: 'pipe',
  });
}
async function run(args, { env = {}, dir } = {}) {
  dir ??= await configDir();
  const child = spawnCli(args, { env, dir });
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
    id: '11111111-1111-4111-8111-111111111111',
    delivery_pending: true,
    origin: tokenOrigin ?? origin,
    expires_at: '2030-01-01T00:00:00.000Z',
    user: { email: 'u@example.test' },
    workspace: { name: 'W' },
  });
/** The answer to one poll of the device grant, per `deviceBehavior`. */
function devicePoll(origin) {
  if (deviceBehavior === 'pending') return errorBody('authorization_pending', 400);
  if (deviceBehavior === 'down') return errorBody('INTERNAL_ERROR', 503);
  if (deviceBehavior === 'expired') return errorBody('expired_token', 400);
  // The first poll is lost (5xx); the recovery poll then gets the given refusal.
  if (deviceBehavior.startsWith('lost-then-'))
    return ++devicePolls === 1
      ? errorBody('INTERNAL_ERROR', 503)
      : errorBody(deviceBehavior.slice('lost-then-'.length), 400);
  if (deviceBehavior === 'flaky' && ++devicePolls === 1) return errorBody('INTERNAL_ERROR', 503);
  if (deviceBehavior === 'flaky' && devicePolls === 2)
    return new Response('<html>504</html>', { status: 504 });
  return issuedToken(origin);
}
let completionStatus = 200;
let afterGrant;
let beforeCompletionReply;
const routes = {
  '/api/auth/cli/token': async (request, origin) => {
    const response =
      (await request.json()).grant_type === 'device_code'
        ? devicePoll(origin)
        : issuedToken(origin);
    if (response.ok && afterGrant) await afterGrant();
    return response;
  },
  '/api/auth/cli/complete': async () => {
    if (completionStatus !== 200) return errorBody('COMPLETION_FAILED', completionStatus);
    await beforeCompletionReply?.();
    return Response.json({ id: '11111111-1111-4111-8111-111111111111', expires_at: null });
  },
  '/api/v1/tokens/11111111-1111-4111-8111-111111111111': () => Response.json({ ok: true }),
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
  completionStatus = 200;
  afterGrant = undefined;
  beforeCompletionReply = undefined;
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

test('a transient profile error after a successful device exchange does not discard the credential', async () => {
  deviceBehavior = 'approved';
  const previous = routes['/api/v1/me'];
  routes['/api/v1/me'] = () => errorBody('UNAVAILABLE', 503);
  try {
    const result = await run(['auth', 'login', '--url', fake.url.origin, '--device']);
    expect(result.code).toBe(0);
    expect((await stored(result.dir)).token).toBe('tkt_fake-token');
  } finally {
    routes['/api/v1/me'] = previous;
  }
});

/** A config directory whose config.json links (relatively, through a second link) to a dotfile. */
async function symlinkedConfig({ dangling = false } = {}) {
  const dir = await configDir();
  const dotfiles = await configDir();
  const target = join(dotfiles, 'tasks.json');
  if (!dangling)
    await writeFile(target, JSON.stringify({ url: fake.url.origin, token: 'tkt_old-token' }), {
      mode: 0o600,
    });
  await symlink(target, join(dotfiles, 'current.json'));
  await symlink(relative(dir, join(dotfiles, 'current.json')), join(dir, 'config.json'));
  return { dir, dotfiles, target };
}
async function expectLinksKept({ dir, dotfiles, target }) {
  expect((await lstat(join(dir, 'config.json'))).isSymbolicLink()).toBe(true);
  expect((await lstat(join(dotfiles, 'current.json'))).isSymbolicLink()).toBe(true);
  expect((await stat(target)).mode & 0o777).toBe(0o600);
  expect((await readdir(dotfiles)).sort()).toEqual(['current.json', 'tasks.json']);
  expect((await readdir(dir)).sort()).toEqual(['config.json']);
}

test('login, completion and logout through a symlinked config update its target and keep the links', async () => {
  const linked = await symlinkedConfig();
  deviceBehavior = 'approved';
  completionStatus = 503;
  const login = await run(['auth', 'login', '--url', fake.url.origin, '--device'], {
    dir: linked.dir,
  });
  expect(login.code).toBe(0);
  expect(JSON.parse(await readFile(linked.target, 'utf8'))).toMatchObject({
    token: 'tkt_fake-token',
    pending_completion: true,
  });
  await expectLinksKept(linked);
  completionStatus = 200;
  const completed = await run(['api', 'GET', '/api/v1/me'], { dir: linked.dir });
  expect(completed.code).toBe(0);
  const saved = JSON.parse(await readFile(linked.target, 'utf8'));
  expect(saved.token).toBe('tkt_fake-token');
  expect(saved.expires_at).toBeNull();
  expect(saved.pending_completion).toBeUndefined();
  await expectLinksKept(linked);
  const logout = await run(['auth', 'logout'], { dir: linked.dir });
  expect(logout.code).toBe(0);
  expect(await readFile(linked.target, 'utf8')).toBe('{}');
  await expectLinksKept(linked);
});

test('a dangling config symlink is written through to its target, as plain writes did', async () => {
  const linked = await symlinkedConfig({ dangling: true });
  await saveCredential(join(linked.dir, 'config.json'), { token: 'tkt_fake-token' });
  expect(JSON.parse(await readFile(linked.target, 'utf8'))).toEqual({ token: 'tkt_fake-token' });
  await expectLinksKept(linked);
});

test('a first-save failure revokes the delivered pending credential instead of leaving a permanent orphan', async () => {
  const dir = await configDir();
  afterGrant = async () => {
    await mkdir(join(dir, 'config.json'));
  };
  deviceBehavior = 'approved';
  seen.length = 0;
  const result = await run(['auth', 'login', '--url', fake.url.origin, '--device'], { dir });
  expect(result.code).not.toBe(0);
  expect(seen).toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
  expect(seen).not.toContain('POST /api/auth/cli/complete');
});

test('a login whose completion fails transiently succeeds with one warning and the next command completes it', async () => {
  deviceBehavior = 'approved';
  completionStatus = 503;
  const loginResult = await run(['auth', 'login', '--url', fake.url.origin, '--device']);
  expect(loginResult.code).toBe(0);
  expect(loginResult.err.split('\n').filter((line) => line.startsWith('Warning:'))).toHaveLength(1);
  expect(loginResult.out).toContain('Authenticated.');
  expect((await stored(loginResult.dir)).pending_completion).toBe(true);
  completionStatus = 200;
  seen.length = 0;
  const resumed = await run(['api', 'GET', '/api/v1/me'], { dir: loginResult.dir });
  expect(resumed.code).toBe(0);
  expect((await stored(loginResult.dir)).pending_completion).toBeUndefined();
  expect((await stored(loginResult.dir)).expires_at).toBeNull();
  expect(seen).toEqual(['POST /api/auth/cli/complete', 'GET /api/v1/me']);
});

test('a metadata-save failure after successful completion keeps a usable credential for idempotent recovery', async () => {
  const dir = await configDir();
  deviceBehavior = 'approved';
  let writes = 0;
  seen.length = 0;
  const warnings = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await authLogin({
      o: { device: true, url: fake.url.origin },
      url: fake.url.origin,
      config: {},
      timeout: 15000,
      required: (value) => value,
      terminal: (value) => String(value ?? ''),
      save: async (value) => {
        if (++writes === 2) throw new Error('synthetic second atomic-save failure');
        await saveCredential(join(dir, 'config.json'), value);
      },
      load: () => stored(dir),
      lock: (action) => withCredentialLock(join(dir, 'config.json'), action),
    });
    expect(
      warnings.mock.calls.filter(([line]) => String(line).startsWith('Warning:')),
    ).toHaveLength(1);
  } finally {
    warnings.mockRestore();
  }
  const pending = await stored(dir);
  expect(pending.pending_completion).toBe(true);
  expect(pending.token).toBe('tkt_fake-token');
  expect(seen).toContain('POST /api/auth/cli/complete');
  expect(seen).not.toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
  // The server is permanent already; stale finite local metadata must not prevent recovery later.
  await writeFile(
    join(dir, 'config.json'),
    JSON.stringify({ ...pending, expires_at: '2000-01-01T00:00:00.000Z' }),
    { mode: 0o600 },
  );
  const recovered = await run(['api', 'GET', '/api/v1/me'], { dir });
  expect(recovered.code).toBe(0);
  expect((await stored(dir)).pending_completion).toBeUndefined();
  expect((await stored(dir)).expires_at).toBeNull();
});

const pendingCredential = () => ({
  url: fake.url.origin,
  token: 'tkt_fake-token',
  id: '11111111-1111-4111-8111-111111111111',
  expires_at: '2030-01-01T00:00:00.000Z',
  pending_completion: true,
});
async function pendingConfigDir() {
  const dir = await configDir();
  await writeFile(join(dir, 'config.json'), JSON.stringify(pendingCredential()), { mode: 0o600 });
  return dir;
}

test('a transient completion failure warns once, still runs the command and keeps it pending', async () => {
  const dir = await pendingConfigDir();
  completionStatus = 503;
  seen.length = 0;
  const result = await run(['api', 'GET', '/api/v1/me'], { dir });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual({ id: 'u' });
  const warnings = result.err.split('\n').filter((line) => line.startsWith('Warning:'));
  expect(warnings).toHaveLength(1);
  expect(result.err.trim().split('\n')).toHaveLength(1);
  expect(seen).toEqual(['POST /api/auth/cli/complete', 'GET /api/v1/me']);
  expect(await stored(dir)).toEqual(pendingCredential());
});

test('a rejected token during completion still stops the command', async () => {
  const dir = await pendingConfigDir();
  completionStatus = 401;
  seen.length = 0;
  const result = await run(['api', 'GET', '/api/v1/me'], { dir });
  expect(result.code).not.toBe(0);
  expect(seen).toEqual(['POST /api/auth/cli/complete']);
});

test('a logout that lands while completion is in flight is not undone by the completion write', async () => {
  const dir = await pendingConfigDir();
  beforeCompletionReply = () => writeFile(join(dir, 'config.json'), '{}', { mode: 0o600 });
  const result = await run(['api', 'GET', '/api/v1/me'], { dir });
  expect(result.code).toBe(0);
  expect(await stored(dir)).toEqual({});
});

const failingDirectorySync = (code) => async () => ({
  sync: async () => {
    throw Object.assign(new Error('synthetic directory sync failure'), { code });
  },
  close: async () => {},
});

test('a directory sync failure after the rename is not reported as a failed save', async () => {
  for (const code of ['EINVAL', 'EBADF', 'ENOTSUP', 'EISDIR', 'EIO']) {
    const dir = await configDir();
    const path = join(dir, 'config.json');
    await saveCredential(path, { token: code }, { openDirectory: failingDirectorySync(code) });
    expect(await stored(dir)).toEqual({ token: code });
  }
  const dir = await configDir();
  await saveCredential(
    join(dir, 'config.json'),
    { token: 'unopenable' },
    {
      openDirectory: async () => {
        throw Object.assign(new Error('synthetic directory open failure'), { code: 'EACCES' });
      },
    },
  );
  expect(await stored(dir)).toEqual({ token: 'unopenable' });
});

test('login keeps and completes the saved credential when only the directory sync fails', async () => {
  const dir = await configDir();
  deviceBehavior = 'approved';
  seen.length = 0;
  await authLogin({
    o: { device: true, url: fake.url.origin },
    url: fake.url.origin,
    config: {},
    timeout: 15000,
    required: (value) => value,
    terminal: (value) => String(value ?? ''),
    save: (value) =>
      saveCredential(join(dir, 'config.json'), value, {
        openDirectory: failingDirectorySync('EINVAL'),
      }),
    load: () => stored(dir),
    lock: (action) => withCredentialLock(join(dir, 'config.json'), action),
  });
  expect(seen).not.toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
  expect(seen).toContain('POST /api/auth/cli/complete');
  const saved = await stored(dir);
  expect(saved.token).toBe('tkt_fake-token');
  expect(saved.expires_at).toBeNull();
  expect(saved.pending_completion).toBeUndefined();
});

test('a rejected token during login completion still fails the login', async () => {
  deviceBehavior = 'approved';
  completionStatus = 401;
  const result = await run(['auth', 'login', '--url', fake.url.origin, '--device']);
  expect(result.code).not.toBe(0);
  expect(result.out).not.toContain('Authenticated.');
});

test('--with-token still accepts a URL with a path and stores only its origin', async () => {
  const dir = await configDir();
  const child = Bun.spawn(
    [process.execPath, cli, 'auth', 'login', '--url', fake.url.origin + '/app/', '--with-token'],
    {
      env: { ...process.env, TICKETS_CONFIG_DIR: dir },
      stdin: new Response('tkt_fake-token\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  expect(await child.exited).toBe(0);
  expect(await stored(dir)).toEqual({ url: fake.url.origin, token: 'tkt_fake-token' });
});

async function pipeTokenToRealServer(token) {
  const dir = await configDir();
  const child = Bun.spawn([process.execPath, cli, 'auth', 'login', '--url', real, '--with-token'], {
    env: { ...process.env, TICKETS_CONFIG_DIR: dir },
    stdin: new Response(token + '\n'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(await child.exited).toBe(0);
  return stored(dir);
}

test('real server, --with-token: a pending CLI token is completed, a finite personal token stays finite', async () => {
  const device = (
    await realFixture.request('POST', '/api/auth/cli/device', undefined, { anonymous: true })
  ).data;
  await realFixture.request('POST', '/api/auth/cli/device/approve', {
    user_code: device.user_code,
  });
  const pending = (
    await realFixture.request(
      'POST',
      '/api/auth/cli/token',
      { grant_type: 'device_code', device_code: device.device_code },
      { anonymous: true },
    )
  ).data;
  expect(pending.delivery_pending).toBe(true);
  expect(await pipeTokenToRealServer(pending.token)).toEqual({
    url: real,
    token: pending.token,
    id: pending.id,
    expires_at: null,
  });
  const listed = (await realFixture.request('GET', '/api/v1/tokens')).data;
  expect(listed.find((row) => row.id === pending.id).expires_at).toBeNull();

  const finite = (
    await realFixture.request('POST', '/api/v1/tokens', {
      name: 'pasted',
      scopes: ['read'],
      days: 5,
    })
  ).data;
  expect(await pipeTokenToRealServer(finite.token)).toEqual({
    url: real,
    token: finite.token,
    id: finite.id,
    expires_at: finite.expires_at,
  });
  const after = (await realFixture.request('GET', '/api/v1/tokens')).data;
  expect(after.find((row) => row.id === finite.id).expires_at).toBe(finite.expires_at);
});

test('a completion this server can never accept (403/404) stops retrying and keeps the finite credential', async () => {
  for (const status of [403, 404]) {
    const dir = await pendingConfigDir();
    completionStatus = status;
    seen.length = 0;
    const result = await run(['api', 'GET', '/api/v1/me'], { dir });
    expect(result.code).toBe(0);
    expect(result.err.trim().split('\n')).toHaveLength(1);
    expect(result.err).toStartWith('Warning:');
    const finite = pendingCredential();
    delete finite.pending_completion;
    expect(await stored(dir)).toEqual(finite);
    seen.length = 0;
    const next = await run(['api', 'GET', '/api/v1/me'], { dir });
    expect(next.code).toBe(0);
    expect(next.err).toBe('');
    expect(seen).toEqual(['GET /api/v1/me']);
  }
});

test('an authority that remains unavailable reports unconfirmed sign-in instead of missing approval', async () => {
  deviceBehavior = 'down';
  const result = await run([
    'auth',
    'login',
    '--url',
    fake.url.origin,
    '--device',
    '--login-timeout',
    '1',
  ]);
  expect(errorCode(result)).toBe('LOGIN_TIMEOUT');
  expect(result.err).toContain('Could not confirm CLI sign-in');
  expect(result.err).not.toContain('waiting for the code to be approved');
});

test('a device code that expires at the deadline reports LOGIN_TIMEOUT, not a validation error', async () => {
  deviceBehavior = 'expired';
  const result = await run(['auth', 'login', '--url', fake.url.origin, '--device']);
  expect(errorCode(result)).toBe('LOGIN_TIMEOUT');
  expect(result.code).toBe(1);
});

test('the recovery poll after a lost last poll reports a refusal other than expiry as itself', async () => {
  for (const [refusal, expected] of [
    ['invalid_grant', 'invalid_grant'],
    ['expired_token', 'LOGIN_TIMEOUT'],
  ]) {
    deviceBehavior = 'lost-then-' + refusal;
    devicePolls = 0;
    const result = await run([
      'auth',
      'login',
      '--url',
      fake.url.origin,
      '--device',
      '--login-timeout',
      '1',
    ]);
    expect(devicePolls).toBe(2);
    expect(errorCode(result)).toBe(expected);
  }
});

/** The error a promise rejects with; fails the test when it resolves instead. */
const rejection = (promise) =>
  promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error) => error,
  );
const OLD_ID = '22222222-2222-4222-8222-222222222222';
const oldPendingCredential = () => ({
  ...pendingCredential(),
  token: 'tkt_old-token',
  id: OLD_ID,
});
const exitedWithin = (child, ms) =>
  Promise.race([child.exited.then(() => true), Bun.sleep(ms).then(() => false)]);

/**
 * Completes the old pending credential with the real store, pausing after the completion has
 * re-read the file and before the real save (and its rename) runs. `duringPause` starts the
 * concurrent command and returns it.
 */
async function completionPausedBeforeRename(dir, duringPause) {
  const path = join(dir, 'config.json');
  const old = oldPendingCredential();
  await writeFile(path, JSON.stringify(old), { mode: 0o600 });
  let reads = 0;
  let concurrent;
  await completeStoredCredential({
    config: old,
    client: { request: async () => ({ id: OLD_ID, expires_at: null }) },
    load: async () => {
      reads++;
      return stored(dir);
    },
    save: async (value) => {
      expect(reads).toBe(1);
      concurrent = duringPause();
      // Give the concurrent command every chance to write; it must still be waiting for the lock.
      expect(await exitedWithin(concurrent, 2000)).toBe(false);
      expect((await stored(dir)).token).toBe('tkt_old-token');
      await saveCredential(path, value);
    },
    lock: (action) => withCredentialLock(path, action),
  });
  expect(await concurrent.exited).toBe(0);
}

test('a logout between the completion re-read and its rename ends logged out', async () => {
  const dir = await configDir();
  await completionPausedBeforeRename(dir, () => spawnCli(['auth', 'logout'], { dir }));
  expect(await stored(dir)).toEqual({});
  expect((await readdir(dir)).sort()).toEqual(['config.json']);
});

test('a replacement login between the completion re-read and its rename keeps the new credential', async () => {
  const dir = await configDir();
  await completionPausedBeforeRename(dir, () =>
    spawnCli(['auth', 'login', '--url', fake.url.origin, '--with-token'], {
      dir,
      stdin: new Response('tkt_fake-token\n'),
    }),
  );
  expect(await stored(dir)).toEqual({ url: fake.url.origin, token: 'tkt_fake-token' });
  expect((await readdir(dir)).sort()).toEqual(['config.json']);
});

/** Runs `body` with the pid of another process on this host that stays alive until it returns. */
async function withLiveProcess(body) {
  const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(120_000)']);
  try {
    return await body(child.pid);
  } finally {
    child.kill();
    await child.exited;
  }
}
const liveRecord = (pid, extra = {}) =>
  JSON.stringify({ pid, host: hostname(), at: new Date().toISOString(), nonce: 'n', ...extra });

test('the credential lock waits for a live holder and takes over one whose process is gone', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  const lockPath = path + '.lock';
  await withLiveProcess(async (pid) => {
    const live = liveRecord(pid);
    await writeFile(lockPath, live, { mode: 0o600 });
    expect(
      await rejection(withCredentialLock(path, async () => 'ran', { waitMs: 300 })),
    ).toMatchObject({ code: 'CONFIG_LOCKED' });
    expect(await readFile(lockPath, 'utf8')).toBe(live);
  });
  // A holder that no longer runs on this machine.
  const exited = Bun.spawn([process.execPath, '-e', '']);
  await exited.exited;
  await writeFile(
    lockPath,
    JSON.stringify({ pid: exited.pid, host: hostname(), at: new Date().toISOString() }),
    { mode: 0o600 },
  );
  expect(await withCredentialLock(path, async () => 'ran', { waitMs: 300 })).toBe('ran');
  // A holder on another host cannot be checked, so only age frees its lock.
  const remote = JSON.stringify({ pid: 1, host: 'another-host.invalid', at: '2000-01-01' });
  await writeFile(lockPath, remote, { mode: 0o600 });
  expect(
    await rejection(withCredentialLock(path, async () => 'ran', { waitMs: 300 })),
  ).toMatchObject({ code: 'CONFIG_LOCKED' });
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);
  expect(await withCredentialLock(path, async () => 'ran', { waitMs: 300 })).toBe('ran');
  // Released after success and after a failure, leaving nothing behind.
  const failed = await rejection(
    withCredentialLock(path, async () => {
      expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
      expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
      throw new Error('synthetic failure inside the lock');
    }),
  );
  expect(failed.message).toBe('synthetic failure inside the lock');
  expect(await readdir(dir)).toEqual([]);
});

test('a live holder on this host is never broken, however old its lock is', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  const lockPath = path + '.lock';
  await withLiveProcess(async (pid) => {
    const live = liveRecord(pid, { at: '2000-01-01T00:00:00Z' });
    await writeFile(lockPath, live, { mode: 0o600 });
    const old = new Date(Date.now() - 3_600_000);
    await utimes(lockPath, old, old);
    let ran = false;
    const busy = await rejection(
      withCredentialLock(
        path,
        async () => {
          ran = true;
        },
        { waitMs: 300, staleMs: 1 },
      ),
    );
    expect(busy.code).toBe('CONFIG_LOCKED');
    expect(busy.message).toContain(lockPath);
    expect(ran).toBe(false);
    expect(await readFile(lockPath, 'utf8')).toBe(live);
    expect(await readdir(dir)).toEqual(['config.json.lock']);
  });
});

test('a lock with this process id that this process did not write is taken over at once', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  // An earlier process with the same pid (for example pid 1 in a restarted container) crashed.
  await writeFile(path + '.lock', liveRecord(process.pid, { nonce: 'earlier-process' }), {
    mode: 0o600,
  });
  const started = Date.now();
  expect(await withCredentialLock(path, async () => 'ran', { waitMs: 300 })).toBe('ran');
  expect(Date.now() - started).toBeLessThan(250);
  expect(await readdir(dir)).toEqual([]);
});

const bootId = await readFile('/proc/sys/kernel/random/boot_id', 'utf8').then(
  (value) => value.trim(),
  () => null,
);
test.skipIf(!bootId)(
  'a lock from an earlier boot is abandoned even if its pid runs now',
  async () => {
    const dir = await configDir();
    const path = join(dir, 'config.json');
    const lockPath = path + '.lock';
    await withLiveProcess(async (pid) => {
      await writeFile(lockPath, liveRecord(pid, { boot: bootId }), { mode: 0o600 });
      expect(
        await rejection(withCredentialLock(path, async () => 'ran', { waitMs: 300 })),
      ).toMatchObject({ code: 'CONFIG_LOCKED' });
      await writeFile(lockPath, liveRecord(pid, { boot: 'an-earlier-boot' }), { mode: 0o600 });
      expect(await withCredentialLock(path, async () => 'ran', { waitMs: 300 })).toBe('ran');
    });
    // Our own record carries the boot id, so the next boot can recognise it.
    await withCredentialLock(path, async () =>
      expect(JSON.parse(await readFile(lockPath, 'utf8')).boot).toBe(bootId),
    );
    expect(await readdir(dir)).toEqual([]);
  },
);

test('a target that rename cannot replace (bind mount: EBUSY/EXDEV) is rewritten in place', async () => {
  for (const code of ['EBUSY', 'EXDEV']) {
    const dir = await configDir();
    const path = join(dir, 'config.json');
    await writeFile(path, JSON.stringify({ token: 'tkt_old-token' }), { mode: 0o644 });
    const before = await stat(path);
    const refuse = async () => {
      throw Object.assign(new Error(`synthetic ${code}`), { code, syscall: 'rename' });
    };
    await saveCredential(path, { token: 'tkt_fake-token' }, { renameFile: refuse });
    expect(await stored(dir)).toEqual({ token: 'tkt_fake-token' });
    const after = await stat(path);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(['config.json']);
  }
  // Without an existing target nothing can be rewritten, and the rename error is reported.
  const empty = await configDir();
  const missing = await rejection(
    saveCredential(
      join(empty, 'config.json'),
      { token: 'x' },
      {
        renameFile: async () => {
          throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY' });
        },
      },
    ),
  );
  expect(missing.code).toBe('EBUSY');
  expect(await readdir(empty)).toEqual([]);
});

test('login into a bind-mounted config keeps and completes the token instead of revoking it', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  await writeFile(path, '{}', { mode: 0o600 });
  deviceBehavior = 'approved';
  seen.length = 0;
  const busy = async () => {
    throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY', syscall: 'rename' });
  };
  await authLogin({
    o: { device: true, url: fake.url.origin },
    url: fake.url.origin,
    config: {},
    timeout: 15000,
    required: (value) => value,
    terminal: (value) => String(value ?? ''),
    save: (value) => saveCredential(path, value, { renameFile: busy }),
    load: () => stored(dir),
    lock: (action) => withCredentialLock(path, action),
  });
  expect(seen).not.toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
  expect(seen).toContain('POST /api/auth/cli/complete');
  const saved = await stored(dir);
  expect(saved.token).toBe('tkt_fake-token');
  expect(saved.expires_at).toBeNull();
  expect(await readdir(dir)).toEqual(['config.json']);
});

test('a symlink below a symlinked directory resolves "..", as the kernel does', async () => {
  const base = await configDir();
  // ~/.config -> ~/dotfiles/config, and config.json -> ../../shared/tasks.json
  await mkdir(join(base, 'dotfiles', 'config', 'cli'), { recursive: true });
  await mkdir(join(base, 'dotfiles', 'shared'), { recursive: true });
  await mkdir(join(base, 'home', 'shared'), { recursive: true });
  await symlink(join(base, 'dotfiles', 'config'), join(base, 'home', 'config'));
  const configDirectory = join(base, 'home', 'config', 'cli');
  await symlink('../../shared/tasks.json', join(configDirectory, 'config.json'));
  const kernelTarget = join(base, 'dotfiles', 'shared', 'tasks.json');
  await writeFile(kernelTarget, JSON.stringify({ token: 'tkt_old-token' }), { mode: 0o600 });
  await saveCredential(join(configDirectory, 'config.json'), { token: 'tkt_fake-token' });
  expect(JSON.parse(await readFile(kernelTarget, 'utf8'))).toEqual({ token: 'tkt_fake-token' });
  expect(await stored(configDirectory)).toEqual({ token: 'tkt_fake-token' });
  expect(await readdir(join(base, 'home', 'shared'))).toEqual([]);
  const logout = await run(['auth', 'logout'], { dir: configDirectory });
  expect(logout.code).toBe(0);
  expect(await readFile(kernelTarget, 'utf8')).toBe('{}');
  expect((await lstat(join(configDirectory, 'config.json'))).isSymbolicLink()).toBe(true);
  expect(await readdir(join(base, 'home', 'shared'))).toEqual([]);
});

test('a save removes only its own temporary files left over by an interrupted save', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  const old = new Date(Date.now() - 120_000);
  const leftover = '.credential-123-' + 'a'.repeat(24) + '.tmp';
  const recent = '.credential-456-' + 'b'.repeat(24) + '.tmp';
  const others = ['.credential-notes.tmp', 'keep.tmp', '.credential-1-' + 'c'.repeat(24) + '.bak'];
  for (const name of [leftover, recent, ...others]) {
    await writeFile(join(dir, name), 'x', { mode: 0o600 });
    if (name !== recent) await utimes(join(dir, name), old, old);
  }
  await saveCredential(path, { token: 'tkt_fake-token' });
  expect((await readdir(dir)).sort()).toEqual(['config.json', recent, ...others].sort());
});

test('a failed save reports the rename error and leaves no temporary file', async () => {
  const dir = await configDir();
  await mkdir(join(dir, 'config.json'));
  expect(await rejection(saveCredential(join(dir, 'config.json'), { token: 'x' }))).toMatchObject({
    syscall: 'rename',
  });
  expect(await readdir(dir)).toEqual(['config.json']);
});

test('a 403/404 whose local cleanup fails still warns once and never fails the command', async () => {
  for (const failure of ['CONFIG_LOCKED', 'EACCES']) {
    const dir = await pendingConfigDir();
    const path = join(dir, 'config.json');
    const warnings = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await completeStoredCredentialOrWarn(
        {
          config: pendingCredential(),
          client: {
            request: async () => {
              throw Object.assign(new Error('Not found'), { status: 404 });
            },
          },
          load: () => stored(dir),
          save: async (value) => {
            if (failure === 'EACCES')
              throw Object.assign(new Error('synthetic permission failure'), { code: 'EACCES' });
            await saveCredential(path, value);
          },
          lock:
            failure === 'CONFIG_LOCKED'
              ? async () => {
                  throw Object.assign(new Error('synthetic busy lock'), { code: 'CONFIG_LOCKED' });
                }
              : (action) => withCredentialLock(path, action),
        },
        (value) => String(value ?? ''),
      );
      const lines = warnings.mock.calls.map(([line]) => String(line));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith('Warning:');
      expect(lines[0]).toContain('stays marked pending');
    } finally {
      warnings.mockRestore();
    }
    expect(await stored(dir)).toEqual(pendingCredential());
  }
});

const deadPid = async () => {
  const exited = Bun.spawn([process.execPath, '-e', '']);
  await exited.exited;
  return exited.pid;
};
async function writeAbandonedLock(lockPath, kind) {
  if (kind === 'dead-holder') {
    const holder = { pid: await deadPid(), host: hostname(), at: new Date().toISOString() };
    await writeFile(lockPath, JSON.stringify({ ...holder, nonce: 'dead' }), { mode: 0o600 });
    return;
  }
  // A holder that crashed between creating the lock and writing its owner record.
  await writeFile(lockPath, '', { mode: 0o600 });
  const old = new Date(Date.now() - 3000);
  await utimes(lockPath, old, old);
}

test('a lock whose owner record cannot be written is removed, and an unwritten crashed lock does not block', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  const lockPath = path + '.lock';
  const failed = await rejection(
    withCredentialLock(path, async () => 'ran', {
      createLock: async (target) => {
        const handle = await open(target, 'wx', 0o600);
        return {
          writeFile: async () => {
            throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
          },
          close: () => handle.close(),
        };
      },
    }),
  );
  expect(failed.code).toBe('ENOSPC');
  expect(await readdir(dir)).toEqual([]);
  await writeAbandonedLock(lockPath, 'unwritten');
  const started = Date.now();
  expect(await withCredentialLock(path, async () => 'ran')).toBe('ran');
  expect(Date.now() - started).toBeLessThan(1000);
  expect(await readdir(dir)).toEqual([]);
  // A just-created lock whose holder is still writing its record is respected.
  await writeFile(lockPath, '', { mode: 0o600 });
  const busy = await rejection(withCredentialLock(path, async () => 'ran', { waitMs: 300 }));
  expect(busy.code).toBe('CONFIG_LOCKED');
  expect(await readdir(dir)).toEqual(['config.json.lock']);
});

test('async contenders taking over one abandoned lock hold it one at a time', async () => {
  for (const kind of ['dead-holder', 'unwritten']) {
    const dir = await configDir();
    const path = join(dir, 'config.json');
    await writeAbandonedLock(path + '.lock', kind);
    let inside = 0;
    let most = 0;
    let finished = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withCredentialLock(path, async () => {
          inside++;
          most = Math.max(most, inside);
          await Bun.sleep(15);
          inside--;
          finished++;
        }),
      ),
    );
    expect(most).toBe(1);
    expect(finished).toBe(8);
    expect(await readdir(dir)).toEqual([]);
  }
});

test('separate processes taking over one abandoned lock never overlap', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  const journal = join(await configDir(), 'journal');
  const contender = join(await configDir(), 'contender.mjs');
  const store = new URL('../../packages/cli/credential-store.mjs', import.meta.url).pathname;
  await writeFile(
    contender,
    `import { appendFileSync } from 'node:fs';
import { withCredentialLock } from ${JSON.stringify(store)};
for (let i = 0; i < 5; i++)
  await withCredentialLock(process.argv[2], async () => {
    appendFileSync(process.argv[3], 'enter\\n');
    await Bun.sleep(10);
    appendFileSync(process.argv[3], 'exit\\n');
  });
`,
  );
  await writeAbandonedLock(path + '.lock', 'dead-holder');
  const children = Array.from({ length: 4 }, () =>
    Bun.spawn([process.execPath, contender, path, journal], { stdout: 'pipe', stderr: 'pipe' }),
  );
  for (const child of children) expect(await child.exited).toBe(0);
  const lines = (await readFile(journal, 'utf8')).trim().split('\n');
  expect(lines).toHaveLength(40);
  lines.forEach((line, index) => expect(line).toBe(index % 2 === 0 ? 'enter' : 'exit'));
  expect(await readdir(dir)).toEqual([]);
});

/** A handle to the real target whose sync and chmod fail after the bytes were written. */
const failingAfterWrite = (code) => async (target, flags) => {
  const handle = await open(target, flags);
  return {
    writeFile: (data) => handle.writeFile(data),
    sync: async () => {
      throw Object.assign(new Error('synthetic sync failure'), { code });
    },
    chmod: async () => {
      throw Object.assign(new Error('synthetic chmod failure'), { code: 'EACCES' });
    },
    close: () => handle.close(),
  };
};
const busyRename = async () => {
  throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY', syscall: 'rename' });
};

test('an in-place save whose sync or chmod fails after the write only warns', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  await writeFile(path, '{}', { mode: 0o600 });
  const warnings = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await saveCredential(
      path,
      { token: 'tkt_fake-token' },
      { renameFile: busyRename, openTarget: failingAfterWrite('EIO') },
    );
    expect(warnings.mock.calls).toHaveLength(1);
    expect(String(warnings.mock.calls[0][0])).toStartWith('Warning: the credential was saved');
  } finally {
    warnings.mockRestore();
  }
  expect(await stored(dir)).toEqual({ token: 'tkt_fake-token' });
  expect(await readdir(dir)).toEqual(['config.json']);
});

test('login keeps a token written in place even when the later sync fails', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  await writeFile(path, '{}', { mode: 0o600 });
  deviceBehavior = 'approved';
  seen.length = 0;
  const warnings = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await authLogin({
      o: { device: true, url: fake.url.origin },
      url: fake.url.origin,
      config: {},
      timeout: 15000,
      required: (value) => value,
      terminal: (value) => String(value ?? ''),
      save: (value) =>
        saveCredential(path, value, {
          renameFile: busyRename,
          openTarget: failingAfterWrite('EIO'),
        }),
      load: () => stored(dir),
      lock: (action) => withCredentialLock(path, action),
    });
  } finally {
    warnings.mockRestore();
  }
  expect(seen).not.toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
  expect((await stored(dir)).token).toBe('tkt_fake-token');
});

test('a pasted --with-token credential is never revoked when its save fails', async () => {
  const dir = await configDir();
  // A link into a directory that does not exist: reading finds no config, but the save fails.
  await symlink(join(dir, 'missing', 'tasks.json'), join(dir, 'config.json'));
  const previous = routes['/api/v1/me'];
  // Even a token the server reports as a pending CLI delivery: it was pasted, not delivered to us.
  routes['/api/v1/me'] = () =>
    Response.json({
      id: 'u',
      token_id: '11111111-1111-4111-8111-111111111111',
      token_expires_at: '2030-01-01T00:00:00.000Z',
      delivery_pending: true,
    });
  seen.length = 0;
  try {
    const child = spawnCli(['auth', 'login', '--url', fake.url.origin, '--with-token'], {
      dir,
      stdin: new Response('tkt_fake-token\n'),
    });
    expect(await child.exited).not.toBe(0);
  } finally {
    routes['/api/v1/me'] = previous;
  }
  expect(seen).toContain('GET /api/v1/me');
  expect(seen).not.toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
});

const readOnlyDirectoryError = (code) => () => {
  throw Object.assign(new Error(`synthetic ${code} in the config directory`), { code });
};

test('a writable config in a read-only directory (non-root bind mount) logs in, completes and logs out', async () => {
  // Root ignores directory mode bits; the EROFS test below covers the same paths through seams.
  if (process.getuid?.() === 0) return;
  const dir = await configDir();
  const path = join(dir, 'config.json');
  await writeFile(path, '{}', { mode: 0o600 });
  await chmod(dir, 0o555);
  try {
    deviceBehavior = 'approved';
    completionStatus = 503;
    seen.length = 0;
    const login = await run(['auth', 'login', '--url', fake.url.origin, '--device'], { dir });
    expect(login.code).toBe(0);
    expect(login.out).toContain('Authenticated.');
    expect(seen).not.toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
    expect(await stored(dir)).toMatchObject({ token: 'tkt_fake-token', pending_completion: true });
    const warnings = login.err.split('\n').filter((line) => line.startsWith('Warning:'));
    expect(warnings.filter((line) => line.includes('not writable (EACCES)'))).toHaveLength(2);

    completionStatus = 200;
    seen.length = 0;
    const next = await run(['api', 'GET', '/api/v1/me'], { dir });
    expect(next.code).toBe(0);
    expect(JSON.parse(next.out)).toEqual({ id: 'u' });
    expect(seen).toEqual(['POST /api/auth/cli/complete', 'GET /api/v1/me']);
    const completed = await stored(dir);
    expect(completed.expires_at).toBeNull();
    expect(completed.pending_completion).toBeUndefined();

    seen.length = 0;
    const again = await run(['api', 'GET', '/api/v1/me'], { dir });
    expect(again.code).toBe(0);
    expect(again.err).toBe('');
    expect(seen).toEqual(['GET /api/v1/me']);

    const logout = await run(['auth', 'logout'], { dir });
    expect(logout.code).toBe(0);
    expect(await readFile(path, 'utf8')).toBe('{}');
    expect(await readdir(dir)).toEqual(['config.json']);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally {
    await chmod(dir, 0o755);
  }
});

test('an EROFS config directory falls back to an unlocked in-place write, and a missing file still fails', async () => {
  const dir = await configDir();
  const path = join(dir, 'config.json');
  await writeFile(path, '{}', { mode: 0o600 });
  const seams = { createTemporary: readOnlyDirectoryError('EROFS') };
  const lock = (action) =>
    withCredentialLock(path, action, { createLock: readOnlyDirectoryError('EROFS') });
  deviceBehavior = 'approved';
  seen.length = 0;
  const warnings = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await authLogin({
      o: { device: true, url: fake.url.origin },
      url: fake.url.origin,
      config: {},
      timeout: 15000,
      required: (value) => value,
      terminal: (value) => String(value ?? ''),
      save: (value) => saveCredential(path, value, seams),
      load: () => stored(dir),
      lock,
    });
    const lines = warnings.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('Warning:'));
    // Each fallback warns once although login saves and completes under the lock twice.
    expect(lines).toEqual([
      `Warning: ${dir} is not writable (EROFS); concurrent tasks-app commands are not serialized.`,
      `Warning: ${dir} is not writable (EROFS); the credential was rewritten in place instead of replaced atomically.`,
    ]);
  } finally {
    warnings.mockRestore();
  }
  expect(seen).not.toContain('DELETE /api/v1/tokens/11111111-1111-4111-8111-111111111111');
  expect(seen).toContain('POST /api/auth/cli/complete');
  const saved = await stored(dir);
  expect(saved.token).toBe('tkt_fake-token');
  expect(saved.expires_at).toBeNull();
  await lock(() => saveCredential(path, {}, seams));
  expect(await readFile(path, 'utf8')).toBe('{}');
  expect(await readdir(dir)).toEqual(['config.json']);

  // Nothing exists to rewrite: the save reports the directory error and creates nothing.
  const empty = await configDir();
  const missing = await rejection(
    saveCredential(join(empty, 'config.json'), { token: 'x' }, seams),
  );
  expect(missing.code).toBe('EROFS');
  expect(await readdir(empty)).toEqual([]);
});

test('a pending device deadline does not claim that browser approval was missing', async () => {
  const result = await run(
    ['auth', 'login', '--url', fake.url.origin, '--device', '--login-timeout', '1'],
    { env: {} },
  );
  expect(errorCode(result)).toBe('LOGIN_TIMEOUT');
  expect(result.err).toContain(
    'Could not complete CLI sign-in before the deadline. Approval may already be recorded. Run login again.',
  );
  expect(result.err).not.toContain('waiting for the code to be approved');
  expect(await absent(join(result.dir, 'config.json'))).toBe(true);
});
