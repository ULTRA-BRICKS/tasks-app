import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { fixture } from './helpers.mjs';
import { browserLogin } from '../../packages/cli/browser-login.mjs';
import { sha256 } from '../../packages/server/core/crypto.mjs';
import { resetPassword } from '../../packages/server/modules/identity/password-reset.mjs';
import { migrate, CURRENT_SCHEMA_VERSION } from '../../packages/db/index.mjs';
import { startDevice } from '../../packages/server/modules/identity/cli-auth.mjs';

let f;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  setSystemTime();
  await f.close();
});
const anon = { anonymous: true, headers: { origin: '' } };
const bearer = (token) => ({ anonymous: true, headers: { authorization: `Bearer ${token}` } });

test('an explicitly nonexpiring personal token remains valid past one year and can still be revoked', async () => {
  const created = await f.request('POST', '/api/v1/tokens', {
    name: 'durable CLI',
    scopes: ['read', 'write'],
    never_expires: true,
  });
  expect(created.status).toBe(201);
  expect(created.data.expires_at).toBeNull();
  setSystemTime(new Date(Date.now() + 400 * 86400000));
  expect((await f.request('GET', '/api/v1/me', undefined, bearer(created.data.token))).status).toBe(
    200,
  );
  setSystemTime();
  const listed = await f.request('GET', '/api/v1/tokens');
  expect(listed.data.find((row) => row.id === created.data.id).expires_at).toBeNull();
  expect((await f.request('DELETE', '/api/v1/tokens/' + created.data.id)).status).toBe(200);
  expect((await f.request('GET', '/api/v1/me', undefined, bearer(created.data.token))).status).toBe(
    401,
  );
});

test('an explicitly expiring personal token still expires and conflicting lifetime options are rejected', async () => {
  const created = await f.request('POST', '/api/v1/tokens', {
    name: 'short job',
    scopes: ['read'],
    days: 1,
  });
  expect(created.status).toBe(201);
  setSystemTime(new Date(Date.now() + 2 * 86400000));
  expect((await f.request('GET', '/api/v1/me', undefined, bearer(created.data.token))).status).toBe(
    401,
  );
  setSystemTime();
  expect(
    (
      await f.request('POST', '/api/v1/tokens', {
        name: 'conflicting',
        scopes: ['read'],
        days: 1,
        never_expires: true,
      })
    ).status,
  ).toBe(422);
});

test('approval rejects an expired device request instead of showing a false success', async () => {
  const started = await f.request('POST', '/api/auth/cli/device', undefined, anon);
  expect(started.status).toBe(200);
  setSystemTime(new Date(Date.now() + 601000));
  const result = await f.request('POST', '/api/auth/cli/device/approve', {
    user_code: started.data.user_code,
  });
  expect(result.status).toBe(400);
  expect(result.data.error.code).toBe('expired_token');
});

test('approval rejects a checksum-valid code that was never registered by the device endpoint', async () => {
  const unissued = startDevice({ signingKey: f.env.AUTH_SECRET, origin: f.env.APP_URL });
  const result = await f.request('POST', '/api/auth/cli/device/approve', {
    user_code: unissued.user_code,
  });
  expect(result.status).toBe(400);
  expect(result.data.error.code).toBe('expired_token');
});

test('a nonexpiring token immediately follows a reduced membership role', async () => {
  const created = await f.request('POST', '/api/v1/tokens', {
    name: 'membership-bound',
    scopes: ['read', 'write'],
    never_expires: true,
  });
  expect(created.status).toBe(201);
  const me = await f.request('GET', '/api/v1/me');
  await f.db.transaction((tx) =>
    tx.exec('UPDATE memberships SET role=? WHERE user_id=? AND workspace_id=?', [
      'viewer',
      me.data.id,
      me.data.workspace_id,
    ]),
  );
  const result = await f.request('GET', '/api/v1/me', undefined, bearer(created.data.token));
  expect(result.status).toBe(200);
  expect(result.data.scopes).toEqual(['read']);
});

test('migration upgrades existing finite credentials without extending or deleting them', async () => {
  const token = await f.request('POST', '/api/v1/tokens', {
    name: 'existing credential',
    scopes: ['read'],
    days: 1,
  });
  expect(token.status).toBe(201);
  await f.db.transaction(async (tx) => {
    await tx.exec('DROP TABLE cli_credential_deliveries');
    await tx.exec('DROP TABLE cli_device_requests');
    await tx.exec('ALTER TABLE api_tokens DROP COLUMN cli_delivery');
    await tx.exec('ALTER TABLE api_tokens DROP COLUMN never_expires');
    await tx.exec('DELETE FROM schema_migrations WHERE version=10');
  });
  expect(await migrate(f.db)).toEqual({ applied: true, version: CURRENT_SCHEMA_VERSION });
  const row = await f.db.transaction((tx) =>
    tx.one('SELECT expires_at,never_expires FROM api_tokens WHERE id=?', [token.data.id]),
  );
  expect(row).toEqual({ expires_at: token.data.expires_at, never_expires: 0 });
  expect((await f.request('GET', '/api/v1/me', undefined, bearer(token.data.token))).status).toBe(
    200,
  );
  setSystemTime(new Date(Date.now() + 2 * 86400000));
  expect((await f.request('GET', '/api/v1/me', undefined, bearer(token.data.token))).status).toBe(
    401,
  );
});

test('an undelivered CLI token stays finite and the same proof recovers exactly the same grant', async () => {
  const started = await f.request('POST', '/api/auth/cli/device', undefined, anon);
  const device = started.data;
  expect(
    (await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code }))
      .status,
  ).toBe(200);
  const input = { grant_type: 'device_code', device_code: device.device_code };
  const delivered = await f.request('POST', '/api/auth/cli/token', input, anon);
  expect(delivered.status).toBe(200);
  expect(delivered.data.expires_at).not.toBeNull();
  expect(delivered.data.delivery_pending).toBe(true);
  const recovered = await f.request('POST', '/api/auth/cli/token', input, anon);
  expect(recovered.status).toBe(200);
  expect(recovered.data.token).toBe(delivered.data.token);
  const listed = await f.request('GET', '/api/v1/tokens');
  expect(listed.data).toHaveLength(1);
  const completed = await f.request(
    'POST',
    '/api/auth/cli/complete',
    { id: delivered.data.id },
    bearer(delivered.data.token),
  );
  expect(completed.status).toBe(200);
  expect(completed.data.expires_at).toBeNull();
  expect(
    (
      await f.request(
        'POST',
        '/api/auth/cli/complete',
        { id: delivered.data.id },
        bearer(delivered.data.token),
      )
    ).status,
  ).toBe(200);
  expect((await f.request('POST', '/api/auth/cli/token', input, anon)).status).toBe(400);
});

test('grant delivery recovery expires and does not make an unacknowledged token permanent', async () => {
  const device = (await f.request('POST', '/api/auth/cli/device', undefined, anon)).data;
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const input = { grant_type: 'device_code', device_code: device.device_code };
  const token = (await f.request('POST', '/api/auth/cli/token', input, anon)).data;
  expect(token.expires_at).not.toBeNull();
  setSystemTime(new Date(Date.now() + 61000));
  expect((await f.request('POST', '/api/auth/cli/token', input, anon)).status).toBe(400);
  setSystemTime(new Date(Date.now() + 31 * 86400000));
  expect((await f.request('GET', '/api/v1/me', undefined, bearer(token.token))).status).toBe(401);
});

test('completion refuses a generic personal token and another CLI token identity', async () => {
  const generic = (
    await f.request('POST', '/api/v1/tokens', { name: 'ordinary', scopes: ['read'] })
  ).data;
  expect(
    (await f.request('POST', '/api/auth/cli/complete', { id: generic.id }, bearer(generic.token)))
      .status,
  ).toBe(403);
  const device = (await f.request('POST', '/api/auth/cli/device', undefined, anon)).data;
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const cli = (
    await f.request(
      'POST',
      '/api/auth/cli/token',
      { grant_type: 'device_code', device_code: device.device_code },
      anon,
    )
  ).data;
  expect(
    (await f.request('POST', '/api/auth/cli/complete', { id: cli.id }, bearer(generic.token)))
      .status,
  ).toBe(403);
  await f.request('DELETE', '/api/v1/tokens/' + cli.id);
  expect(
    (await f.request('POST', '/api/auth/cli/complete', { id: cli.id }, bearer(cli.token))).status,
  ).toBe(401);
});

test('the CLI recovers a lost successful exchange response without minting a second token', async () => {
  let lostResponse;
  const login = await browserLogin({
    url: f.env.APP_URL,
    device: true,
    waitMs: 20000,
    say: () => {},
    delay: async () => {},
    fetcher: async (url, init) => {
      const response = await f.app.fetch(new Request(url, init));
      if (new URL(url).pathname === '/api/auth/cli/device') {
        const device = await response.clone().json();
        await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
      }
      if (new URL(url).pathname === '/api/auth/cli/token' && response.ok && !lostResponse) {
        lostResponse = await response.clone().json();
        throw new Error('synthetic network loss after the committed exchange');
      }
      return response;
    },
  });
  expect(login.token).toBe(lostResponse.token);
  expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(1);
  const saved = await f.db.transaction((tx) =>
    tx.one('SELECT payload FROM cli_credential_deliveries WHERE token_id=?', [login.id]),
  );
  expect(saved.payload).not.toContain(login.token);
  expect(
    (await f.request('POST', '/api/auth/cli/complete', { id: login.id }, bearer(login.token)))
      .status,
  ).toBe(200);
});

test('concurrent delivery retries return one credential and completion consumes the recovery window', async () => {
  const device = (await f.request('POST', '/api/auth/cli/device', undefined, anon)).data;
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const input = { grant_type: 'device_code', device_code: device.device_code };
  const delivered = await Promise.all(
    Array.from({ length: 4 }, () => f.request('POST', '/api/auth/cli/token', input, anon)),
  );
  expect(delivered.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  expect(new Set(delivered.map((r) => r.data.token)).size).toBe(1);
  expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(1);
  const token = delivered[0].data;
  const completed = await Promise.all(
    Array.from({ length: 2 }, () =>
      f.request('POST', '/api/auth/cli/complete', { id: token.id }, bearer(token.token)),
    ),
  );
  expect(completed.map((r) => r.status)).toEqual([200, 200]);
});

test('password reset revokes pending and completed CLI credentials and their delivery recovery', async () => {
  const grants = [];
  for (let i = 0; i < 2; i++) {
    const device = (await f.request('POST', '/api/auth/cli/device', undefined, anon)).data;
    await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
    const input = { grant_type: 'device_code', device_code: device.device_code };
    const token = (await f.request('POST', '/api/auth/cli/token', input, anon)).data;
    grants.push({ token, input });
  }
  await f.request(
    'POST',
    '/api/auth/cli/complete',
    { id: grants[0].token.id },
    bearer(grants[0].token.token),
  );
  const resetToken = 'r'.repeat(43);
  await f.db.transaction(async (tx) => {
    const user = await tx.one('SELECT id,password_hash FROM users WHERE email=?', [
      'owner@example.test',
    ]);
    await tx.exec(
      'INSERT INTO password_reset_tokens(hash,user_id,password_fingerprint,expires_at,created_at) VALUES(?,?,?,?,?)',
      [
        sha256(resetToken),
        user.id,
        sha256(user.password_hash),
        new Date(Date.now() + 60000).toISOString(),
        new Date().toISOString(),
      ],
    );
  });
  await resetPassword(
    f.db,
    { ...f.env, RESEND_API_KEY: 'synthetic-test-key', MAIL_FROM: 'Tasks <tasks@example.test>' },
    {
      token: resetToken,
      password: 'a-new-secure-test-password',
    },
    'unit-test',
  );
  for (const grant of grants) {
    expect(
      (await f.request('GET', '/api/v1/me', undefined, bearer(grant.token.token))).status,
    ).toBe(401);
    expect(
      (
        await f.request(
          'POST',
          '/api/auth/cli/complete',
          { id: grant.token.id },
          bearer(grant.token.token),
        )
      ).status,
    ).toBe(401);
    expect((await f.request('POST', '/api/auth/cli/token', grant.input, anon)).status).toBe(400);
  }
});

test('completion remains idempotent after the original finite expiry when the first acknowledgement was saved server-side', async () => {
  const device = (await f.request('POST', '/api/auth/cli/device', undefined, anon)).data;
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const token = (
    await f.request(
      'POST',
      '/api/auth/cli/token',
      { grant_type: 'device_code', device_code: device.device_code },
      anon,
    )
  ).data;
  expect(
    (await f.request('POST', '/api/auth/cli/complete', { id: token.id }, bearer(token.token)))
      .status,
  ).toBe(200);
  setSystemTime(new Date(Date.now() + 400 * 86400000));
  expect(
    (await f.request('POST', '/api/auth/cli/complete', { id: token.id }, bearer(token.token)))
      .status,
  ).toBe(200);
  expect((await f.request('GET', '/api/v1/me', undefined, bearer(token.token))).status).toBe(200);
});

test('an empty streamed legacy device POST keeps the no-body API contract', async () => {
  const response = await f.app.fetch(
    new Request(f.env.APP_URL + '/api/auth/cli/device', {
      method: 'POST',
      headers: { 'x-tickets-csrf': '1' },
      body: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.user_code).toBeString();
  expect(result.expires_in).toBe(600);
});

test('a nonempty device start still requires valid JSON and bounded options', async () => {
  for (const [contentType, body, status] of [
    ['text/plain', '{}', 415],
    ['application/json', '{', 400],
    ['application/json', '{"expires_in":601}', 422],
  ]) {
    const response = await f.app.fetch(
      new Request(f.env.APP_URL + '/api/auth/cli/device', {
        method: 'POST',
        headers: { 'x-tickets-csrf': '1', 'content-type': contentType },
        body,
      }),
    );
    expect(response.status).toBe(status);
  }
});

test('anonymous device starts beyond a shared per-minute bucket still succeed', async () => {
  for (let i = 0; i < 125; i++)
    expect((await f.request('POST', '/api/auth/cli/device', undefined, anon)).status).toBe(200);
  const next = await f.request('POST', '/api/auth/cli/device', undefined, anon);
  expect(next.status).toBe(200);
  expect(next.data.user_code).toBeString();
});

async function pendingDeviceGrant() {
  const device = (await f.request('POST', '/api/auth/cli/device', undefined, anon)).data;
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  const input = { grant_type: 'device_code', device_code: device.device_code };
  const delivered = await f.request('POST', '/api/auth/cli/token', input, anon);
  expect(delivered.status).toBe(200);
  const row = await f.db.transaction((tx) =>
    tx.one('SELECT hash,payload FROM cli_credential_deliveries WHERE token_id=?', [
      delivered.data.id,
    ]),
  );
  return { input, delivered: delivered.data, row };
}
// Mirrors the server's key construction (cli-credential-delivery.mjs). An attacker with a database
// dump and AUTH_SECRET knows the origin and grant type but not the device code.
const deliveryKey = (input) =>
  createHmac('sha256', f.env.AUTH_SECRET)
    .update(
      JSON.stringify([
        'cli-delivery-key:v2',
        f.env.APP_URL,
        input.grant_type,
        input.code ?? '',
        input.code_verifier ?? '',
        input.redirect_uri ?? '',
        input.device_code ?? '',
      ]),
    )
    .digest();
function decrypt(row, key) {
  const bytes = Buffer.from(row.payload, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(row.hash));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'),
  );
}

test('a delivery record decrypts only with its own proof, never with the server secret alone', async () => {
  const first = await pendingDeviceGrant();
  const second = await pendingDeviceGrant();
  // Control: the construction above is the real one, so the own proof opens the record.
  expect(decrypt(first.row, deliveryKey(first.input))).toEqual(first.delivered);
  // Every key derivable from AUTH_SECRET plus stored fields (no device code) fails.
  for (const known of [
    { grant_type: first.input.grant_type },
    { grant_type: first.input.grant_type, device_code: first.row.hash },
  ])
    expect(() => decrypt(first.row, deliveryKey(known))).toThrow();
  // Another proof's key fails even with this record's own AAD.
  expect(() => decrypt(first.row, deliveryKey(second.input))).toThrow();
  for (const grant of [first, second]) {
    const recovered = await f.request('POST', '/api/auth/cli/token', grant.input, anon);
    expect(recovered.status).toBe(200);
    expect(recovered.data).toEqual(grant.delivered);
  }
  expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(2);
});

test('the browser loopback login recovers a lost exchange response without minting a second token', async () => {
  let lostResponse;
  let exchanges = 0;
  const login = await browserLogin({
    url: f.env.APP_URL,
    waitMs: 20000,
    say: () => {},
    delay: async () => {},
    opener: async (href) => {
      const query = new URL(href).searchParams;
      const approved = await f.request('POST', '/api/auth/cli/authorize', {
        redirect_uri: query.get('redirect_uri'),
        state: query.get('state'),
        code_challenge: query.get('code_challenge'),
        code_challenge_method: query.get('code_challenge_method'),
        name: query.get('name'),
        approved: true,
      });
      expect(approved.status).toBe(200);
      await fetch(approved.data.redirect);
      return true;
    },
    fetcher: async (url, init) => {
      const response = await f.app.fetch(new Request(url, init));
      if (new URL(url).pathname === '/api/auth/cli/token') {
        exchanges++;
        if (response.ok && !lostResponse) {
          lostResponse = await response.clone().json();
          throw new Error('synthetic network loss after the committed exchange');
        }
      }
      return response;
    },
  });
  expect(exchanges).toBe(2);
  expect(login.token).toBe(lostResponse.token);
  expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(1);
});

test('a device poll whose response is lost at the deadline is recovered instead of timing out', async () => {
  let lostResponse;
  const login = await browserLogin({
    url: f.env.APP_URL,
    device: true,
    // Shorter than one poll interval: the first lost poll is already the last one.
    waitMs: 2000,
    say: () => {},
    delay: async () => {},
    fetcher: async (url, init) => {
      const response = await f.app.fetch(new Request(url, init));
      if (new URL(url).pathname === '/api/auth/cli/device') {
        const device = await response.clone().json();
        await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
      }
      if (new URL(url).pathname === '/api/auth/cli/token' && response.ok && !lostResponse) {
        lostResponse = await response.clone().json();
        throw new Error('synthetic network loss on the last poll');
      }
      return response;
    },
  });
  expect(login.token).toBe(lostResponse.token);
  expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(1);
});

const DAY_MS = 86400000;
async function approvedLoopbackGrant() {
  const verifier = randomBytes(32).toString('base64url');
  const redirect = 'http://127.0.0.1:49152/callback';
  const approved = await f.request('POST', '/api/auth/cli/authorize', {
    redirect_uri: redirect,
    state: randomBytes(24).toString('base64url'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    name: 'laptop',
    approved: true,
  });
  expect(approved.status).toBe(200);
  return {
    grant_type: 'authorization_code',
    code: new URL(approved.data.redirect).searchParams.get('code'),
    code_verifier: verifier,
    redirect_uri: redirect,
  };
}

test('a pending loopback credential expires after 90 days and a pending device credential after 30', async () => {
  const device = (await f.request('POST', '/api/auth/cli/device', undefined, anon)).data;
  await f.request('POST', '/api/auth/cli/device/approve', { user_code: device.user_code });
  for (const [input, days] of [
    [await approvedLoopbackGrant(), 90],
    [{ grant_type: 'device_code', device_code: device.device_code }, 30],
  ]) {
    const issuedAt = Date.now();
    const delivered = await f.request('POST', '/api/auth/cli/token', input, anon);
    expect(delivered.status).toBe(200);
    expect(delivered.data.delivery_pending).toBe(true);
    const lifetime = Date.parse(delivered.data.expires_at) - issuedAt;
    expect(Math.abs(lifetime - days * DAY_MS)).toBeLessThan(60000);
    const me = await f.request('GET', '/api/v1/me', undefined, bearer(delivered.data.token));
    expect(me.data.token_expires_at).toBe(delivered.data.expires_at);
    expect(me.data.delivery_pending).toBe(true);
    setSystemTime(new Date(issuedAt + (days - 1) * DAY_MS));
    expect(
      (await f.request('GET', '/api/v1/me', undefined, bearer(delivered.data.token))).status,
    ).toBe(200);
    setSystemTime(new Date(issuedAt + (days + 1) * DAY_MS));
    expect(
      (await f.request('GET', '/api/v1/me', undefined, bearer(delivered.data.token))).status,
    ).toBe(401);
    setSystemTime();
  }
});

test('only a browser session or a workspace owner can create a token without expiry', async () => {
  const durable = { name: 'durable', scopes: ['read'], never_expires: true };
  const ownerBearer = (
    await f.request('POST', '/api/v1/tokens', { name: 'owner job', scopes: ['read'], days: 1 })
  ).data;
  const fromOwner = await f.request('POST', '/api/v1/tokens', durable, bearer(ownerBearer.token));
  expect(fromOwner.status).toBe(201);
  expect(fromOwner.data.expires_at).toBeNull();
  const me = await f.request('GET', '/api/v1/me');
  await f.db.transaction((tx) =>
    tx.exec('UPDATE memberships SET role=? WHERE user_id=? AND workspace_id=?', [
      'member',
      me.data.id,
      me.data.workspace_id,
    ]),
  );
  const refused = await f.request('POST', '/api/v1/tokens', durable, bearer(ownerBearer.token));
  expect(refused.status).toBe(403);
  expect(refused.data.error.code).toBe('NEVER_EXPIRES_FORBIDDEN');
  const finite = await f.request(
    'POST',
    '/api/v1/tokens',
    { name: 'member job', scopes: ['read'], days: 1 },
    bearer(ownerBearer.token),
  );
  expect(finite.status).toBe(201);
  expect(finite.data.expires_at).not.toBeNull();
  const fromSession = await f.request('POST', '/api/v1/tokens', durable);
  expect(fromSession.status).toBe(201);
  expect(fromSession.data.expires_at).toBeNull();
  expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(4);
});

test('a response body lost after the headers is retried and recovers the same credential', async () => {
  for (const device of [false, true]) {
    const before = (await f.request('GET', '/api/v1/tokens')).data.length;
    let lostResponse;
    const login = await browserLogin({
      url: f.env.APP_URL,
      device,
      waitMs: device ? 2000 : 20000,
      say: () => {},
      delay: async () => {},
      opener: async (href) => {
        const query = new URL(href).searchParams;
        const approved = await f.request('POST', '/api/auth/cli/authorize', {
          redirect_uri: query.get('redirect_uri'),
          state: query.get('state'),
          code_challenge: query.get('code_challenge'),
          code_challenge_method: query.get('code_challenge_method'),
          name: query.get('name'),
          approved: true,
        });
        await fetch(approved.data.redirect);
        return true;
      },
      fetcher: async (url, init) => {
        const response = await f.app.fetch(new Request(url, init));
        if (new URL(url).pathname === '/api/auth/cli/device') {
          const started = await response.clone().json();
          await f.request('POST', '/api/auth/cli/device/approve', { user_code: started.user_code });
        }
        if (new URL(url).pathname === '/api/auth/cli/token' && response.ok && !lostResponse) {
          lostResponse = await response.json();
          // Headers arrived, then the connection reset while the body streamed.
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('synthetic connection reset in the body'));
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return response;
      },
    });
    expect(login.token).toBe(lostResponse.token);
    expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(before + 1);
  }
});

test('a loopback replay inside the recovery window with another verifier or redirect recovers nothing and mints nothing', async () => {
  const input = await approvedLoopbackGrant();
  const delivered = await f.request('POST', '/api/auth/cli/token', input, anon);
  expect(delivered.status).toBe(200);
  for (const changed of [
    { code_verifier: randomBytes(32).toString('base64url') },
    { redirect_uri: 'http://127.0.0.1:49153/callback' },
  ]) {
    const replay = await f.request('POST', '/api/auth/cli/token', { ...input, ...changed }, anon);
    expect(replay.status).toBe(400);
    expect(replay.data.error.code).toBe('invalid_grant');
    expect(JSON.stringify(replay.data)).not.toContain(delivered.data.token);
  }
  expect((await f.request('GET', '/api/v1/tokens')).data).toHaveLength(1);
  const recovered = await f.request('POST', '/api/auth/cli/token', input, anon);
  expect(recovered.data).toEqual(delivered.data);
});

test('delivery records are indexed by token so revocation and reset cascades do not scan', async () => {
  const definition = await f.db.transaction((tx) =>
    tx.dialect === 'postgres'
      ? tx.one(
          'SELECT indexdef AS sql FROM pg_indexes WHERE schemaname=current_schema() AND indexname=?',
          ['cli_credential_deliveries_token'],
        )
      : tx.one("SELECT sql FROM sqlite_master WHERE type='index' AND name=?", [
          'cli_credential_deliveries_token',
        ]),
  );
  expect(definition?.sql).toMatch(/cli_credential_deliveries.*\(\s*token_id\s*\)/i);
});

test('a device code started with a short lifetime cannot be approved once that lifetime lapses', async () => {
  const started = await f.request('POST', '/api/auth/cli/device', { expires_in: 5 }, anon);
  expect(started.status).toBe(200);
  expect(started.data.expires_in).toBe(5);
  const live = await f.request('POST', '/api/auth/cli/device', { expires_in: 5 }, anon);
  setSystemTime(new Date(Date.now() + 3000));
  expect(
    (await f.request('POST', '/api/auth/cli/device/approve', { user_code: live.data.user_code }))
      .status,
  ).toBe(200);
  setSystemTime(new Date(Date.now() + 6000));
  const late = await f.request('POST', '/api/auth/cli/device/approve', {
    user_code: started.data.user_code,
  });
  expect(late.status).toBe(400);
  expect(late.data.error.code).toBe('expired_token');
});

test('an admin bearer token that is not an owner cannot create a token without expiry', async () => {
  const me = await f.request('GET', '/api/v1/me');
  await f.db.transaction((tx) =>
    tx.exec('UPDATE memberships SET role=? WHERE user_id=? AND workspace_id=?', [
      'admin',
      me.data.id,
      me.data.workspace_id,
    ]),
  );
  const adminBearer = (
    await f.request('POST', '/api/v1/tokens', {
      name: 'admin job',
      scopes: ['read', 'write', 'admin'],
      days: 1,
    })
  ).data;
  const refused = await f.request(
    'POST',
    '/api/v1/tokens',
    { name: 'durable', scopes: ['read'], never_expires: true },
    bearer(adminBearer.token),
  );
  expect(refused.status).toBe(403);
  expect(refused.data.error.code).toBe('NEVER_EXPIRES_FORBIDDEN');
  const finite = await f.request(
    'POST',
    '/api/v1/tokens',
    { name: 'admin finite', scopes: ['read'], days: 1 },
    bearer(adminBearer.token),
  );
  expect(finite.status).toBe(201);
});
