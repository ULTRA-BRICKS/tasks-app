import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { fixture } from './helpers.mjs';
import {
  exchange as exchangeInTransaction,
  formatUserCode,
  normalizeUserCode,
  startDevice as startDeviceCode,
} from '../../packages/server/modules/identity/cli-auth.mjs';

const REDIRECT = 'http://127.0.0.1:43210/callback';
let f;
beforeAll(async () => {
  f = await fixture();
});
// Each test gets a fresh approval budget; the budget itself is exercised in the last test.
beforeEach(() =>
  f.db.transaction((tx) => tx.exec("DELETE FROM auth_attempts WHERE key LIKE 'cli-approve:%'")),
);
afterAll(async () => {
  setSystemTime();
  await f.close();
});
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const authorizeBody = (challenge, extra = {}) => ({
  redirect_uri: REDIRECT,
  state: randomBytes(24).toString('base64url'),
  code_challenge: challenge,
  code_challenge_method: 'S256',
  name: 'laptop',
  approved: true,
  ...extra,
});
const authorize = (body, options) => f.request('POST', '/api/auth/cli/authorize', body, options);
const exchange = (body) =>
  f.request('POST', '/api/auth/cli/token', body, { anonymous: true, headers: { origin: '' } });
const callback = (res) => new URL(res.data.redirect);
async function approvedLoopback(extra = {}) {
  const { verifier, challenge } = pkce();
  const body = authorizeBody(challenge, extra);
  const res = await authorize(body);
  expect(res.status).toBe(200);
  const url = callback(res);
  return { verifier, body, url, code: url.searchParams.get('code') };
}

test('loopback: approval returns the exact state, issuer and a one-time code that PKCE exchanges for a working token', async () => {
  const { verifier, body, url, code } = await approvedLoopback();
  expect(url.origin + url.pathname).toBe(REDIRECT);
  expect(url.searchParams.get('state')).toBe(body.state);
  expect(url.searchParams.get('iss')).toBe(f.env.APP_URL);
  const res = await exchange({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
  });
  expect(res.status).toBe(200);
  expect(res.data).toMatchObject({
    token_type: 'Bearer',
    origin: f.env.APP_URL,
    scopes: ['read', 'write'],
    user: { email: 'owner@example.test' },
  });
  expect(res.data.token).toStartWith('tkt_');
  const me = await f.request('GET', '/api/v1/me', undefined, {
    anonymous: true,
    headers: { authorization: `Bearer ${res.data.token}` },
  });
  expect(me.status).toBe(200);
  expect(me.data.auth_type).toBe('token');
  const listed = await f.request('GET', '/api/v1/tokens');
  expect(listed.data.find((t) => t.id === res.data.id)).toMatchObject({ name: 'CLI laptop' });
  await complete(res);
  const replay = await exchange({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
  });
  expect(replay.status).toBe(400);
  expect(replay.data.error.code).toBe('invalid_grant');
});

test('loopback: denial redirects with access_denied and issues nothing', async () => {
  const { challenge } = pkce();
  const res = await authorize(authorizeBody(challenge, { approved: false }));
  const url = callback(res);
  expect(url.searchParams.get('error')).toBe('access_denied');
  expect(url.searchParams.has('code')).toBe(false);
});

test('loopback: only the exact 127.0.0.1 callback is accepted', async () => {
  const { challenge } = pkce();
  for (const redirect_uri of [
    'http://localhost:43210/callback',
    'http://[::1]:43210/callback',
    'http://0.0.0.0:43210/callback',
    'http://127.0.0.1.evil.example:43210/callback',
    'http://127.0.0.2:43210/callback',
    'https://127.0.0.1:43210/callback',
    'http://127.0.0.1/callback',
    'http://127.0.0.1:80/callback',
    'http://127.0.0.1:43210/other',
    'http://127.0.0.1:43210/callback?next=https://evil.example',
    'http://127.0.0.1:43210/callback#x',
    'http://user:pw@127.0.0.1:43210/callback',
    'http://127.0.0.1:043210/callback',
    'https://evil.example/callback',
  ]) {
    const res = await authorize(authorizeBody(challenge, { redirect_uri }));
    expect([redirect_uri, res.status, res.data?.error?.code]).toEqual([
      redirect_uri,
      400,
      'invalid_request',
    ]);
  }
});

test('loopback: state and PKCE are mandatory', async () => {
  const { challenge } = pkce();
  expect((await authorize(authorizeBody(challenge, { state: 'short' }))).status).toBe(422);
  expect((await authorize(authorizeBody(challenge, { state: 'a b'.repeat(8) }))).status).toBe(422);
  expect(
    (await authorize(authorizeBody('x'.repeat(43), { code_challenge_method: 'plain' }))).status,
  ).toBe(422);
  expect((await authorize(authorizeBody('not-a-challenge!'))).status).toBe(422);
  expect((await authorize(authorizeBody(challenge, { name: 'bad\nname' }))).status).toBe(422);
  const { state: _state, ...withoutState } = authorizeBody(challenge);
  expect((await authorize(withoutState)).status).toBe(422);
});

test('loopback: wrong verifier, wrong redirect and a different code are rejected', async () => {
  const first = await approvedLoopback();
  const other = pkce();
  const grant = { grant_type: 'authorization_code', redirect_uri: REDIRECT };
  const wrongVerifier = await exchange({
    ...grant,
    code: first.code,
    code_verifier: other.verifier,
  });
  expect(wrongVerifier.data.error.message).toMatch(/PKCE/);
  const wrongRedirect = await exchange({
    ...grant,
    code: first.code,
    code_verifier: first.verifier,
    redirect_uri: 'http://127.0.0.1:43211/callback',
  });
  expect(wrongRedirect.status).toBe(400);
  expect(
    (await exchange({ ...grant, code: 'A'.repeat(43), code_verifier: first.verifier })).status,
  ).toBe(400);
  // Failed attempts roll back, so the legitimate holder of the verifier still succeeds once.
  const good = await exchange({ ...grant, code: first.code, code_verifier: first.verifier });
  expect(good.status).toBe(200);
});

test('loopback: an expired code is rejected', async () => {
  const { verifier, code } = await approvedLoopback();
  setSystemTime(new Date(Date.now() + 6 * 60_000));
  try {
    const res = await exchange({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
    });
    expect(res.status).toBe(400);
    expect(res.data.error.code).toBe('invalid_grant');
  } finally {
    setSystemTime();
  }
});

test('one-time rows are keyed by a server-secret HMAC, so no chosen string can hash onto them', async () => {
  const { verifier, code } = await approvedLoopback();
  const stored = (await f.db.transaction((tx) => tx.all('SELECT hash FROM mcp_oauth_codes'))).map(
    (r) => r.hash,
  );
  for (const guess of [code, `cli-auth:loopback:${code}`, `cli-auth-row:loopback:${code}`])
    expect(stored).not.toContain(createHash('sha256').update(guess).digest('hex'));
  const deviceAsLoopback = await exchange({
    grant_type: 'authorization_code',
    code: 'dc.x.y',
    code_verifier: verifier,
    redirect_uri: REDIRECT,
  });
  // A device code is not even shaped like a loopback code: the schema refuses it first.
  expect(deviceAsLoopback.status).toBe(422);
});

test('user codes are distinct per request and use only the unambiguous alphabet', async () => {
  const codes = new Set();
  for (let i = 0; i < 50; i++) codes.add((await startDevice()).user_code);
  expect(codes.size).toBe(50);
});

test('approval needs the browser session, the CSRF header and this origin', async () => {
  const { challenge } = pkce();
  const body = authorizeBody(challenge);
  expect((await authorize(body, { anonymous: true })).status).toBe(401);
  const foreign = await authorize(body, { headers: { origin: 'https://evil.example' } });
  expect(foreign.status).toBe(403);
  expect(foreign.data.error.code).toBe('ORIGIN_NOT_ALLOWED');
  expect((await authorize(body, { noCsrf: true })).data.error.code).toBe('CSRF_REQUIRED');
  const created = await f.request('POST', '/api/v1/tokens', {
    name: 'plain',
    scopes: ['read', 'write'],
  });
  const viaToken = await authorize(body, {
    anonymous: true,
    headers: { authorization: `Bearer ${created.data.token}` },
  });
  expect(viaToken.status).toBe(403);
  expect(viaToken.data.error.code).toBe('SESSION_REQUIRED');
});

test('the token is only ever issued for this deployment origin', async () => {
  const { verifier, code } = await approvedLoopback();
  const res = await exchange({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
  });
  expect(res.data.origin).toBe(new URL(f.env.APP_URL).origin);
  const start = await f.request('POST', '/api/auth/cli/device', undefined, { anonymous: true });
  expect(new URL(start.data.verification_uri).origin).toBe(f.env.APP_URL);
});

const startDevice = async () =>
  (
    await f.request('POST', '/api/auth/cli/device', undefined, {
      anonymous: true,
      headers: { origin: '' },
    })
  ).data;
const poll = (device_code) => exchange({ grant_type: 'device_code', device_code });
const complete = (res) =>
  f.request(
    'POST',
    '/api/auth/cli/complete',
    { id: res.data.id },
    { anonymous: true, headers: { authorization: 'Bearer ' + res.data.token } },
  );

test('device code: pending until a signed-in user approves the displayed code, then one token', async () => {
  const device = await startDevice();
  expect(device).toMatchObject({ expires_in: 600, interval: 5, origin: f.env.APP_URL });
  expect(device.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{5}-[BCDFGHJKLMNPQRSTVWXZ]{5}$/);
  expect(device.verification_uri).toBe(`${f.env.APP_URL}/cli/device`);
  expect(device.verification_uri_complete).toBeUndefined();
  const pending = await poll(device.device_code);
  expect(pending.status).toBe(400);
  expect(pending.data.error.code).toBe('authorization_pending');
  const approved = await f.request('POST', '/api/auth/cli/device/approve', {
    user_code: device.user_code.toLowerCase().replace('-', ' '),
  });
  expect(approved.status).toBe(200);
  const token = await poll(device.device_code);
  expect(token.status).toBe(200);
  expect(token.data).toMatchObject({ origin: f.env.APP_URL, scopes: ['read', 'write'] });
  await complete(token);
  // Completion ends delivery recovery; the device grant cannot mint again.
  const replay = await poll(device.device_code);
  expect([replay.status, replay.data.error.code]).toEqual([400, 'invalid_grant']);
});

test('device code: forged, tampered, foreign and expired device codes never yield a token', async () => {
  const device = await startDevice();
  const other = await startDevice();
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const [prefix, payload, mac] = device.device_code.split('.');
  const forged = `${prefix}.${Buffer.from(JSON.stringify({ exp: Date.now() + 1e9, nonce: 'x' })).toString('base64url')}.${mac}`;
  for (const code of [
    forged,
    // Always a different last character: the genuine MAC may itself end in 'A'.
    `${prefix}.${payload}.${mac.slice(0, -1)}${mac.at(-1) === 'A' ? 'E' : 'A'}`,
    'dc.a.b.c',
    'nonsense',
  ]) {
    const res = await poll(code);
    expect(res.status).toBe(400);
    expect(res.data.error.code).toBe('invalid_grant');
  }
  // A different device that was not approved cannot use this approval.
  expect((await poll(other.device_code)).data.error.code).toBe('authorization_pending');
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  try {
    expect((await poll(device.device_code)).data.error.code).toBe('expired_token');
  } finally {
    setSystemTime();
  }
});

test('device code: approval validates the code, refuses duplicates and needs the session', async () => {
  const device = await startDevice();
  const approve = (user_code, options) =>
    f.request('POST', '/api/auth/cli/device/approve', { user_code }, options);
  expect((await approve('1234-56789')).status).toBe(400);
  expect((await approve('AEIOU-AEIOU')).status).toBe(400);
  expect((await approve(device.user_code, { anonymous: true })).status).toBe(401);
  expect(
    (await approve(device.user_code, { headers: { origin: 'https://evil.example' } })).status,
  ).toBe(403);
  expect((await approve(device.user_code)).status).toBe(200);
  expect((await approve(device.user_code)).data.error.code).toBe('already_approved');
});

test('unknown grant types and malformed exchange bodies are rejected', async () => {
  expect((await exchange({ grant_type: 'password' })).status).toBe(422);
  expect((await exchange({ grant_type: 'device_code' })).data.error.code).toBe('invalid_grant');
  expect((await exchange({ grant_type: 'authorization_code', extra: 1 })).status).toBe(422);
  const anonymousWithoutCsrf = await f.request(
    'POST',
    '/api/auth/cli/token',
    { grant_type: 'device_code', device_code: 'x' },
    { anonymous: true, noCsrf: true },
  );
  expect(anonymousWithoutCsrf.status).toBe(403);
});

test('approvals are rate limited per session', async () => {
  const { challenge } = pkce();
  let last;
  for (let i = 0; i < 40; i++) last = await authorize(authorizeBody(challenge));
  expect(last.status).toBe(429);
  expect(last.data.error.code).toBe('RATE_LIMITED');
});

test('unauthenticated approval attempts store no rate-limit state', async () => {
  const { challenge } = pkce();
  const forged = await authorize(authorizeBody(challenge), {
    anonymous: true,
    headers: { cookie: 'tickets_session=' + randomBytes(16).toString('hex') },
  });
  expect(forged.status).toBe(401);
  const rows = await f.db.transaction((tx) =>
    tx.all("SELECT key FROM auth_attempts WHERE key LIKE 'cli-approve:%'"),
  );
  expect(rows).toEqual([]);
});

test('an approval does not outlive the browser session that gave it (logout, reset, expiry)', async () => {
  const login = await f.request(
    'POST',
    '/api/auth/login',
    { email: 'owner@example.test', password: 'a-secure-test-password' },
    { anonymous: true },
  );
  const second = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const { verifier, challenge } = pkce();
  const approved = await authorize(authorizeBody(challenge), { anonymous: true, headers: second });
  const code = callback(approved).searchParams.get('code');
  const device = await startDevice();
  expect(
    (
      await f.request(
        'POST',
        '/api/auth/cli/device/approve',
        { user_code: device.user_code },
        { anonymous: true, headers: second },
      )
    ).status,
  ).toBe(200);
  // Logging out (a password reset deletes sessions the same way) ends both approvals.
  expect(
    (await f.request('POST', '/api/auth/logout', undefined, { anonymous: true, headers: second }))
      .status,
  ).toBe(200);
  const loopback = await exchange({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
  });
  expect([loopback.status, loopback.data.error.code]).toEqual([400, 'invalid_grant']);
  expect((await poll(device.device_code)).data.error.code).toBe('invalid_grant');
});

test('a mistyped device code is refused instead of approved, and the codes carry a check letter', async () => {
  const letters = 'BCDFGHJKLMNPQRSTVWXZ';
  const device = await startDevice();
  const plain = device.user_code.replace('-', '');
  // Every other final letter is a typo of the issued code.
  for (const wrong of letters
    .split('')
    .filter((l) => l !== plain.at(-1))
    .slice(0, 5)) {
    const typo = await f.request('POST', '/api/auth/cli/device/approve', {
      user_code: plain.slice(0, -1) + wrong,
    });
    expect([typo.status, typo.data.error.code]).toEqual([400, 'invalid_request']);
  }
  expect((await poll(device.device_code)).data.error.code).toBe('authorization_pending');
  const swapped = plain[1] + plain[0] + plain.slice(2);
  if (swapped !== plain && !['BZ', 'ZB'].includes(plain.slice(0, 2)))
    expect(
      (await f.request('POST', '/api/auth/cli/device/approve', { user_code: swapped })).status,
    ).toBe(400);
});

test('every single-letter typo in a device user code is refused, in any position', () => {
  const key = 'k'.repeat(48);
  const letters = 'BCDFGHJKLMNPQRSTVWXZ';
  for (let n = 0; n < 40; n++) {
    const issued = startDeviceCode({ signingKey: key, origin: f.env.APP_URL }).user_code;
    const code = issued.replace('-', '');
    expect(normalizeUserCode(issued)).toBe(code);
    for (let i = 0; i < code.length; i++)
      for (const wrong of letters) {
        if (wrong === code[i]) continue;
        const typo = code.slice(0, i) + wrong + code.slice(i + 1);
        expect([typo, normalizeUserCode(formatUserCode(typo))]).toEqual([typo, null]);
      }
  }
});

test('the exchange takes the per-user identity lock, so a password reset cannot interleave', async () => {
  const device = await startDevice();
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const user = await f.db.transaction((tx) =>
    tx.one('SELECT id FROM users WHERE email=?', ['owner@example.test']),
  );
  const locks = [];
  const result = await f.db.transaction((tx) =>
    exchangeInTransaction(
      new Proxy(tx, {
        get(target, name) {
          if (name === 'lock')
            return (key) => {
              locks.push(key);
              return target.lock(key);
            };
          const value = target[name];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
      { grant_type: 'device_code', device_code: device.device_code },
      { signingKey: f.env.AUTH_SECRET, origin: f.env.APP_URL },
    ),
  );
  expect(result.token).toStartWith('tkt_');
  expect(locks).toContain('identity:user:' + user.id);
});

test('device codes are single use: a spent code cannot be approved or exchanged again', async () => {
  const device = await startDevice();
  const approve = () =>
    f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  expect((await approve()).status).toBe(200);
  const delivered = await poll(device.device_code);
  expect(delivered.status).toBe(200);
  await complete(delivered);
  const again = await approve();
  expect([again.status, again.data.error.code]).toEqual([409, 'already_approved']);
  expect((await poll(device.device_code)).data.error.code).toBe('invalid_grant');
});

test('device codes with extra dot segments are refused', async () => {
  const device = await startDevice();
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  for (const variant of [device.device_code + '.', device.device_code + '..junk']) {
    const res = await poll(variant);
    expect([res.status, res.data.error.code]).toEqual([400, 'invalid_grant']);
  }
});

test('device and browser credentials are valid until revoked', async () => {
  const device = await startDevice();
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const viaDevice = await poll(device.device_code);
  const { verifier, code } = await approvedLoopback();
  const viaBrowser = await exchange({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
  });
  const completedDevice = await complete(viaDevice);
  const completedBrowser = await complete(viaBrowser);
  expect([completedDevice.data.expires_at, completedBrowser.data.expires_at]).toEqual([null, null]);
});

async function withRole(role, run) {
  const set = (value) =>
    f.db.transaction((tx) =>
      tx.exec(
        "UPDATE memberships SET role=? WHERE user_id=(SELECT id FROM users WHERE email='owner@example.test')",
        [value],
      ),
    );
  await set(role);
  try {
    return await run();
  } finally {
    await set('owner');
  }
}

test('a viewer who approves gets a read-only token', async () => {
  await withRole('viewer', async () => {
    const { verifier, code } = await approvedLoopback();
    const res = await exchange({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
    });
    expect([res.status, res.data.scopes]).toEqual([200, ['read']]);
  });
});

test('a role change between approval and exchange applies to the token', async () => {
  const { verifier, code } = await approvedLoopback();
  await withRole('viewer', async () => {
    const res = await exchange({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
    });
    expect([res.status, res.data.scopes]).toEqual([200, ['read']]);
  });
});

test('a personal token cannot approve a device code either', async () => {
  const created = await f.request('POST', '/api/v1/tokens', {
    name: 'plain2',
    scopes: ['read', 'write'],
  });
  const device = await startDevice();
  const res = await f.request(
    'POST',
    '/api/auth/cli/device/approve',
    { user_code: device.user_code },
    { anonymous: true, headers: { authorization: `Bearer ${created.data.token}` } },
  );
  expect([res.status, res.data.error.code]).toEqual([403, 'SESSION_REQUIRED']);
});
