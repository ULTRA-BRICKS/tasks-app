import { rejection } from './rejection.mjs';
import { test, expect, setSystemTime } from 'bun:test';
import { createHash } from 'node:crypto';
import { sharedFixture, SUBJECT, SESSION } from './glide-session-fixture.mjs';
import {
  glideAuthSettings,
  requestCredentials,
  sealGlideApproval,
  validateGlideApproval,
} from '../../packages/server/modules/identity/glide-session.mjs';

test('immutable shared identity works in REST, GraphQL and CLI with current membership permissions', async () => {
  const f = await sharedFixture();
  try {
    const me = await f.request('/api/v1/me');
    expect(me.response.status).toBe(200);
    expect(me.body).toMatchObject({
      id: f.init.user_id,
      email: 'owner@example.test',
      auth_type: 'session',
    });
    expect(me.body.token_hash).toBeUndefined();
    const graph = await f.request('/graphql', {
      method: 'POST',
      data: { query: '{ viewer { id email } }' },
    });
    expect(graph.body.data.viewer).toMatchObject({
      id: f.init.user_id,
      email: 'owner@example.test',
    });
    const device = await f.request('/api/auth/cli/device', { method: 'POST', data: {} });
    expect(device.response.status).toBe(200);
    const approval = await f.request('/api/auth/cli/device/approve', {
      method: 'POST',
      data: { user_code: device.body.user_code },
    });
    expect(approval.response.status).toBe(200);
    await f.db.transaction((tx) =>
      tx.exec('UPDATE memberships SET role=? WHERE user_id=?', ['viewer', f.init.user_id]),
    );
    expect((await f.request('/api/v1/me')).body.scopes).toEqual(['read']);
  } finally {
    await f.close();
  }
});

test('revoked and unknown central sessions never use legacy cookies or mutable email matching', async () => {
  const f = await sharedFixture();
  try {
    expect(
      (await f.request('/api/v1/me', { extraHeaders: { cookie: f.session } })).response.status,
    ).toBe(401);
    expect(f.native.calls).toHaveLength(0);
    f.native.status = 401;
    expect(
      (
        await f.request('/api/v1/me', {
          extraHeaders: { cookie: 'MMAUTHTOKEN=' + SESSION + '; ' + f.session },
        })
      ).response.status,
    ).toBe(401);
    f.native.status = 200;
    f.native.user = { ...f.native.user, id: 'd'.repeat(26), email: 'owner@example.test' };
    expect((await f.request('/api/v1/me')).body.error.code).toBe('GLIDE_NOT_A_MEMBER');
    f.native.status = 503;
    expect((await f.request('/api/v1/me')).response.status).toBe(503);
    expect((await f.request('/api/health')).response.status).toBe(200);
    expect((await f.request('/api/auth/options')).response.status).toBe(200);
  } finally {
    await f.close();
  }
});

test('global logout revokes the authority and preserves exact origin checks', async () => {
  const f = await sharedFixture();
  try {
    expect(
      (
        await f.request('/api/auth/logout', {
          method: 'POST',
          extraHeaders: { origin: 'https://unknown.glide.vc' },
        })
      ).response.status,
    ).toBe(403);
    expect(f.native.calls).toHaveLength(0);
    f.native.status = 503;
    const failed = await f.request('/api/auth/logout', { method: 'POST' });
    expect(failed.response.status).toBe(503);
    expect(failed.response.headers.getSetCookie()).toEqual([]);
    f.native.status = 200;
    const loggedOut = await f.request('/api/auth/logout', { method: 'POST' });
    expect(loggedOut.response.status).toBe(200);
    expect(
      loggedOut.response.headers
        .getSetCookie()
        .some((line) =>
          /^(MMAUTHTOKEN|MMUSERID|MMCSRF|GLIDE_AUTH_HANDOFF|GLIDE_AUTH_READY)=/.test(line),
        ),
    ).toBe(false);
    expect((await f.request('/api/v1/me')).response.status).toBe(401);
  } finally {
    await f.close();
  }
});

test('password and MFA use native identity and preserve the native session lifetime', async () => {
  const f = await sharedFixture();
  try {
    f.native.expectedLogin = { login_id: 'username', password: 'native-password' };
    f.native.loginError = 'mfa.validate_token.authenticate.app_error';
    const challenge = await f.request('/api/auth/login', {
      method: 'POST',
      data: { email: 'username', password: 'native-password' },
    });
    expect(challenge.body.error.code).toBe('GLIDE_MFA_REQUIRED');
    expect(challenge.response.headers.getSetCookie()).toEqual([]);
    delete f.native.loginError;
    f.native.expectedMfaToken = '123456';
    const rejected = await f.request('/api/auth/login', {
      method: 'POST',
      data: { email: 'username', password: 'native-password', mfa_token: '000000' },
    });
    expect(rejected.body.error.code).toBe('GLIDE_MFA_REJECTED');
    const accepted = await f.request('/api/auth/login', {
      method: 'POST',
      data: { email: 'username', password: 'native-password', mfa_token: '123456' },
    });
    expect(accepted.response.status).toBe(200);
    expect(f.native.loginInputs).toEqual([
      { login_id: 'username', password: 'native-password' },
      { login_id: 'username', password: 'native-password', token: '000000' },
      { login_id: 'username', password: 'native-password', token: '123456' },
    ]);
    expect(accepted.body.user.id).toBe(f.init.user_id);
    expect(accepted.body.sharedReturnUrl).toBe('https://chat.glide.vc/glide/auth/continue');
    const cookies = accepted.response.headers.getSetCookie();
    expect(cookies.filter((line) => line.includes('Domain=glide.vc'))).toHaveLength(4);
    const marker = cookies.find((line) => line.startsWith('GLIDE_AUTH_HANDOFF='));
    expect(marker).toContain(createHash('sha256').update(SESSION).digest('hex'));
    expect(marker).toContain('Max-Age=60');
    expect(marker).toContain('HttpOnly');
    expect(cookies.find((line) => line.startsWith('MMAUTHTOKEN='))).toContain('Max-Age=2592000');
    expect(cookies.find((line) => line.startsWith('MMAUTHTOKEN='))).toContain('HttpOnly');
    expect(JSON.stringify(accepted.body)).not.toContain(SESSION);
    expect(
      (await f.request('/api/auth/reset-password', { method: 'POST', data: {} })).body.error.code,
    ).toBe('SHARED_SIGNIN_ENABLED');
  } finally {
    await f.close();
  }
});

test('an old tab cannot mutate as the new account and explicit API tokens stay independent', async () => {
  const f = await sharedFixture();
  try {
    const stale = await f.request('/api/v1/tokens', {
      method: 'POST',
      data: { name: 'old tab', scopes: ['read'] },
      extraHeaders: { 'x-tickets-actor': 'different:workspace' },
    });
    expect(stale.response.status).toBe(409);
    expect(stale.body.error.code).toBe('ACCOUNT_CHANGED');
    const issued = await f.request('/api/v1/tokens', {
      method: 'POST',
      data: { name: 'existing CLI', scopes: ['read'] },
    });
    expect(issued.response.status).toBe(201);
    const before = f.native.calls.length;
    const me = await f.request('/api/v1/me', {
      extraHeaders: { authorization: 'Bearer ' + issued.body.token },
    });
    expect(me.body.scopes).toEqual(['read']);
    expect(me.body.auth_type).toBe('token');
    expect(
      (await f.request('/api/v1/me', { extraHeaders: { authorization: 'Bearer invalid' } }))
        .response.status,
    ).toBe(401);
    const raw = await f.request('/graphql', {
      method: 'POST',
      data: { query: '{ viewer { id } }' },
      extraHeaders: { authorization: issued.body.token, cookie: '' },
    });
    expect(raw.body.data.viewer.id).toBe(f.init.user_id);
    expect(f.native.calls).toHaveLength(before);
  } finally {
    await f.close();
  }
});

test('shared configuration requires secure controlled origins and unique explicit subjects', async () => {
  const env = {
    APP_URL: 'https://tasks.glide.vc',
    GLIDE_AUTH_URL: 'http://127.0.0.1:8065',
    GLIDE_AUTH_PUBLIC_URL: 'https://chat.glide.vc',
    GLIDE_AUTH_COOKIE_DOMAIN: 'glide.vc',
    GLIDE_AUTH_USER_MAP: JSON.stringify({ [SUBJECT]: 'member-id' }),
    AUTH_SECRET: 'test-secret'.repeat(5),
    GLIDE_AUTH_WORKSPACE_ID: 'workspace-id',
  };
  expect(glideAuthSettings(env).members.get(SUBJECT)).toBe('member-id');
  expect(() => glideAuthSettings({ ...env, GLIDE_AUTH_WORKSPACE_ID: undefined })).toThrow();
  expect(() => glideAuthSettings({ ...env, GLIDE_AUTH_URL: 'http://chat.glide.vc' })).toThrow();
  expect(() => glideAuthSettings({ ...env, APP_URL: 'https://notglide.vc' })).toThrow();
  expect(() =>
    glideAuthSettings({
      ...env,
      GLIDE_AUTH_USER_MAP: JSON.stringify({
        [SUBJECT]: 'member-id',
        ['d'.repeat(26)]: 'member-id',
      }),
    }),
  ).toThrow();
  let nativeCalls = 0;
  const resolve = requestCredentials(env, () => {
    nativeCalls++;
    throw new Error('No native call expected');
  });
  expect(
    await rejection(
      resolve(
        new Request(env.APP_URL, {
          headers: { cookie: 'MMAUTHTOKEN=' + SESSION + '; MMAUTHTOKEN=' + 'd'.repeat(26) },
        }),
      ),
    ),
  ).toMatchObject({ status: 401, code: 'GLIDE_SESSION_INVALID' });
  expect(nativeCalls).toBe(0);
});

test('MCP consent uses the shared browser session and rejects stale-account approval', async () => {
  const f = await sharedFixture();
  try {
    const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const registered = await f.request('/api/oauth/register', {
      method: 'POST',
      data: { redirect_uris: [callback], token_endpoint_auth_method: 'none' },
    });
    expect(registered.response.status).toBe(201);
    const auth = {
      client_id: registered.body.client_id,
      redirect_uri: callback,
      response_type: 'code',
      resource: f.env.APP_URL + '/api/mcp',
      state: 'shared-consent-test',
      scope: 'read',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update('v'.repeat(64)).digest('base64url'),
    };
    const prompt = await f.request('/api/oauth/authorize?' + new URLSearchParams(auth));
    expect(prompt.response.status).toBe(200);
    expect(prompt.body).toContain('owner@example.test');
    expect(prompt.body).toContain('x-tickets-actor');
    const stale = await f.request('/api/oauth/authorize', {
      method: 'POST',
      data: { ...auth, approved: true },
      extraHeaders: { 'x-tickets-actor': 'different:workspace' },
    });
    expect(stale.response.status).toBe(409);
    const consent = await f.request('/api/oauth/authorize', {
      method: 'POST',
      data: { ...auth, approved: true },
    });
    expect(consent.response.status).toBe(200);
    expect(new URL(consent.body.redirect).searchParams.has('code')).toBe(true);
    await f.db.transaction((tx) =>
      tx.exec('UPDATE memberships SET role=? WHERE user_id=?', ['viewer', f.init.user_id]),
    );
    const denied = await f.request(
      '/api/oauth/authorize?' + new URLSearchParams({ ...auth, scope: 'read write' }),
    );
    expect(denied.body).toContain('Test workspace');
    expect(denied.body).toContain('disabled aria-describedby="permission-warning"');
    f.native.status = 503;
    const unavailable = await f.request('/api/oauth/authorize?' + new URLSearchParams(auth));
    expect(unavailable.response.status).toBe(503);
    expect(unavailable.response.headers.get('content-type')).toContain('text/html');
    expect(unavailable.body).toContain('role="alert"');
  } finally {
    await f.close();
  }
});

for (const mode of ['authorization_code', 'device_code'])
  test(`shared CLI ${mode} delivers once and rejects a revoked approving session`, async () => {
    const f = await sharedFixture();
    try {
      const approve = async () => {
        if (mode === 'device_code') {
          const device = await f.request('/api/auth/cli/device', { method: 'POST', data: {} });
          const approved = await f.request('/api/auth/cli/device/approve', {
            method: 'POST',
            data: { user_code: device.body.user_code },
          });
          expect(approved.response.status).toBe(200);
          return { grant_type: mode, device_code: device.body.device_code };
        }
        const verifier = crypto.randomUUID().replaceAll('-', '') + 'v'.repeat(32);
        const redirect = 'http://127.0.0.1:43210/callback';
        const approved = await f.request('/api/auth/cli/authorize', {
          method: 'POST',
          data: {
            approved: true,
            redirect_uri: redirect,
            state: 'state'.repeat(8),
            code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          },
        });
        expect(approved.response.status).toBe(200);
        return {
          grant_type: mode,
          code: new URL(approved.body.redirect).searchParams.get('code'),
          code_verifier: verifier,
          redirect_uri: redirect,
        };
      };
      const exchange = (data) =>
        f.request('/api/auth/cli/token', {
          method: 'POST',
          data,
          extraHeaders: { cookie: '', 'x-tickets-actor': '' },
        });
      const grant = await approve();
      const persisted = await f.db.transaction((tx) =>
        tx.all('SELECT payload FROM mcp_oauth_codes'),
      );
      expect(JSON.stringify(persisted)).not.toContain(SESSION);
      expect(JSON.parse(persisted[0].payload).glide_session).toBeString();
      const minted = await exchange(grant);
      expect(minted.response.status).toBe(200);
      expect(minted.body.scopes).toEqual(['read', 'write']);
      expect(JSON.stringify(minted.body)).not.toContain(SESSION);
      expect(
        (
          await f.request('/api/v1/me', {
            extraHeaders: { cookie: '', authorization: 'Bearer ' + minted.body.token },
          })
        ).body.auth_type,
      ).toBe('token');
      const complete = await f.request('/api/auth/cli/complete', {
        method: 'POST',
        data: { id: minted.body.id },
        extraHeaders: { cookie: '', authorization: 'Bearer ' + minted.body.token },
      });
      expect(complete.response.status).toBe(200);
      expect(complete.body.expires_at).toBeNull();
      expect((await exchange(grant)).response.status).toBe(400);
      const second = await approve();
      f.native.status = 401;
      const revoked = await exchange(second);
      expect(revoked.response.status).toBe(400);
      expect(revoked.body.error.code).toBe('invalid_grant');
    } finally {
      await f.close();
    }
  });

test('shared mode refuses unusable invitations, missing membership and actorless writes', async () => {
  const f = await sharedFixture();
  try {
    const legacyInvite = await f.standaloneRequest('POST', '/api/v1/invitations', {
      email: 'future@example.test',
      role: 'member',
    });
    expect(legacyInvite.status).toBe(201);
    expect(
      (await f.request('/api/v1/invitations')).body.find((item) => item.id === legacyInvite.data.id)
        .status,
    ).toBe('unavailable');
    const before = await f.db.transaction((tx) => tx.one('SELECT COUNT(*) AS count FROM users'));
    for (const path of ['/api/auth/accept-invite', '/api/v1/invitations']) {
      const denied = await f.request(path, { method: 'POST', data: {} });
      expect(denied.body.error.code).toBe('SHARED_SIGNIN_ENABLED');
    }
    expect((await f.request('/api/auth/options')).body.invitations).toBe(false);
    expect(await f.db.transaction((tx) => tx.one('SELECT COUNT(*) AS count FROM users'))).toEqual(
      before,
    );
    for (const path of ['/api/auth/logout', '/api/v1/imports/linear/abc/files/def/content']) {
      const denied = await f.request(path, {
        method: path.endsWith('content') ? 'PUT' : 'POST',
        data: {},
        extraHeaders: { 'x-tickets-actor': '' },
      });
      expect(denied.body.error.code).toBe('ACCOUNT_CHANGED');
    }
    const foreign = await f.request('/api/auth/login', {
      method: 'POST',
      data: {},
      extraHeaders: { authorization: 'Bearer ignored', origin: 'https://unknown.glide.vc' },
    });
    expect(foreign.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
    await f.db.transaction(async (tx) => {
      await tx.exec('DELETE FROM sessions');
      await tx.exec('DELETE FROM api_tokens');
      await tx.exec('DELETE FROM workspace_policies');
      await tx.exec('DELETE FROM memberships WHERE user_id=? AND workspace_id=?', [
        f.init.user_id,
        f.init.workspace_id,
      ]);
    });
    const deniedMember = await f.request('/api/v1/me');
    expect(deniedMember.body.error.code).toBe('GLIDE_NOT_A_MEMBER');
    const logout = await f.request('/api/auth/logout', {
      method: 'POST',
      data: { logout_proof: deniedMember.body.error.details.glide_logout_proof },
      extraHeaders: { 'x-tickets-actor': '' },
    });
    expect(logout.response.status).toBe(200);
  } finally {
    await f.close();
  }
});

test('CLI native proof is randomized and authenticated to its exact grant and actor', async () => {
  const f = await sharedFixture();
  try {
    const binding = {
      hash: 'grant-one',
      userId: f.init.user_id,
      workspaceId: f.init.workspace_id,
      tokenHash: createHash('sha256').update(SESSION).digest('hex'),
    };
    const ciphertext = sealGlideApproval(SESSION, f.env.AUTH_SECRET, binding);
    expect(ciphertext).not.toBe(sealGlideApproval(SESSION, f.env.AUTH_SECRET, binding));
    const before = f.native.calls.length;
    for (const override of [
      { hash: 'other-grant' },
      { userId: 'other-user' },
      { workspaceId: 'other-workspace' },
    ]) {
      expect(
        await rejection(
          validateGlideApproval(
            { ...binding, ...override, ciphertext },
            glideAuthSettings(f.env),
            f.env.AUTH_SECRET,
            f.glideFetch,
          ),
        ),
      ).toMatchObject({ code: 'invalid_grant' });
    }
    expect(
      await rejection(
        validateGlideApproval(
          { ...binding, ciphertext },
          glideAuthSettings(f.env),
          'changed-signing-secret',
          f.glideFetch,
        ),
      ),
    ).toMatchObject({ code: 'invalid_grant' });
    expect(f.native.calls).toHaveLength(before);
    const valid = await validateGlideApproval(
      { ...binding, ciphertext },
      glideAuthSettings(f.env),
      f.env.AUTH_SECRET,
      f.glideFetch,
    );
    expect(valid.userId).toBe(f.init.user_id);
    expect(JSON.stringify(valid)).not.toContain(SESSION);
  } finally {
    await f.close();
  }
});

test('a device approval arriving after preparation keeps polling and is validated on the next poll', async () => {
  const f = await sharedFixture();
  const transaction = f.db.transaction.bind(f.db);
  try {
    const device = await f.request('/api/auth/cli/device', { method: 'POST', data: {} });
    let approveAfterRead = true;
    f.db.transaction = async (fn, options) => {
      const value = await transaction(fn, options);
      if (approveAfterRead && options?.readOnly) {
        approveAfterRead = false;
        expect(
          (
            await f.request('/api/auth/cli/device/approve', {
              method: 'POST',
              data: { user_code: device.body.user_code },
            })
          ).response.status,
        ).toBe(200);
      }
      return value;
    };
    const data = { grant_type: 'device_code', device_code: device.body.device_code };
    const pending = await f.request('/api/auth/cli/token', {
      method: 'POST',
      data,
      extraHeaders: { cookie: '' },
    });
    expect(pending.body.error.code).toBe('authorization_pending');
    expect(
      (
        await f.request('/api/auth/cli/token', {
          method: 'POST',
          data,
          extraHeaders: { cookie: '' },
        })
      ).response.status,
    ).toBe(200);
  } finally {
    f.db.transaction = transaction;
    await f.close();
  }
});

test('an already-minted device credential remains recoverable after its device code expires', async () => {
  const f = await sharedFixture();
  const started = Date.now();
  try {
    setSystemTime(new Date(started));
    const device = await f.request('/api/auth/cli/device', {
      method: 'POST',
      data: { expires_in: 1 },
    });
    expect(
      (
        await f.request('/api/auth/cli/device/approve', {
          method: 'POST',
          data: { user_code: device.body.user_code },
        })
      ).response.status,
    ).toBe(200);
    const data = { grant_type: 'device_code', device_code: device.body.device_code };
    const first = await f.request('/api/auth/cli/token', {
      method: 'POST',
      data,
      extraHeaders: { cookie: '' },
    });
    expect(first.response.status).toBe(200);
    setSystemTime(new Date(started + 1500));
    const recovered = await f.request('/api/auth/cli/token', {
      method: 'POST',
      data,
      extraHeaders: { cookie: '' },
    });
    expect(recovered.response.status).toBe(200);
    expect(recovered.body.token).toBe(first.body.token);
  } finally {
    setSystemTime();
    await f.close();
  }
});

test('a local approval made before cutover cannot mint a new shared-mode credential', async () => {
  const f = await sharedFixture();
  try {
    const verifier = 'v'.repeat(64),
      redirect = 'http://127.0.0.1:43210/callback';
    const approved = await f.standaloneRequest('POST', '/api/auth/cli/authorize', {
      approved: true,
      redirect_uri: redirect,
      state: 'state'.repeat(8),
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    expect(approved.status).toBe(200);
    const exchanged = await f.request('/api/auth/cli/token', {
      method: 'POST',
      extraHeaders: { cookie: '' },
      data: {
        grant_type: 'authorization_code',
        code: new URL(approved.data.redirect).searchParams.get('code'),
        code_verifier: verifier,
        redirect_uri: redirect,
      },
    });
    expect(exchanged.response.status).toBe(400);
    expect(exchanged.body.error.code).toBe('invalid_grant');
    const pat = await f.request('/api/v1/tokens', {
      method: 'POST',
      data: { name: 'existing API client', scopes: ['read'] },
    });
    const logout = await f.request('/api/auth/logout', {
      method: 'POST',
      extraHeaders: { authorization: 'Bearer ' + pat.body.token },
    });
    expect(logout.response.status).toBe(401);
    expect(f.native.status).toBe(200);
  } finally {
    await f.close();
  }
});

test('a stale access-denied page cannot revoke another denied native session', async () => {
  const f = await sharedFixture();
  try {
    f.native.user.id = 'd'.repeat(26);
    const denied = await f.request('/api/v1/me');
    const proof = denied.body.error.details.glide_logout_proof;
    expect(proof).toBeString();
    expect(proof).not.toContain(SESSION);
    f.native.token = 'e'.repeat(26);
    f.native.user.id = 'f'.repeat(26);
    const headers = { cookie: 'MMAUTHTOKEN=' + f.native.token, 'x-tickets-actor': '' };
    const stale = await f.request('/api/auth/logout', {
      method: 'POST',
      data: { logout_proof: proof },
      extraHeaders: headers,
    });
    expect(stale.body.error.code).toBe('ACCOUNT_CHANGED');
    expect(f.native.status).toBe(200);
    const current = await f.request('/api/v1/me', { extraHeaders: headers });
    expect(
      (
        await f.request('/api/auth/logout', {
          method: 'POST',
          data: { logout_proof: current.body.error.details.glide_logout_proof },
          extraHeaders: headers,
        })
      ).response.status,
    ).toBe(200);
    expect(f.native.status).toBe(401);
  } finally {
    await f.close();
  }
});

test('handoff resumes from cookie state after a lost login body and old clients fail before issuance', async () => {
  const f = await sharedFixture();
  try {
    const loginCalls = () => f.native.calls.filter((c) => c.url.endsWith('/login')).length;
    const before = loginCalls();
    const old = await f.request('/api/auth/login', {
      method: 'POST',
      data: { email: 'owner', password: 'synthetic' },
      extraHeaders: { 'x-tickets-client': '' },
    });
    expect(old.response.status).toBe(426);
    expect(old.response.headers.get('set-cookie')).toBeNull();
    expect(loginCalls()).toBe(before);
    expect(
      (await f.request('/api/v1/me', { extraHeaders: { 'x-tickets-client': '' } })).response.status,
    ).toBe(426);
    for (const suffix of ['', '; GLIDE_AUTH_READY=' + '0'.repeat(64)]) {
      const resumed = await f.request('/api/v1/me', {
        extraHeaders: { cookie: 'MMAUTHTOKEN=' + SESSION + suffix },
      });
      expect(resumed.response.status).toBe(409);
      expect(resumed.body.error).toMatchObject({
        code: 'GLIDE_HANDOFF_REQUIRED',
        details: { continuation_url: 'https://chat.glide.vc/glide/auth/continue' },
      });
      expect(resumed.response.headers.get('set-cookie')).toContain(
        'GLIDE_AUTH_HANDOFF=' + createHash('sha256').update(SESSION).digest('hex'),
      );
      expect(resumed.body.id).toBeUndefined();
    }
    expect((await f.request('/api/v1/me')).response.status).toBe(200);
  } finally {
    await f.close();
  }
});

test('an exchange which prepared before a concurrent mint recovers its exact delivery after native logout', async () => {
  const f = await sharedFixture();
  const original = f.db.transaction.bind(f.db);
  try {
    const device = await f.request('/api/auth/cli/device', { method: 'POST', data: {} });
    await f.request('/api/auth/cli/device/approve', {
      method: 'POST',
      data: { user_code: device.body.user_code },
    });
    const data = { grant_type: 'device_code', device_code: device.body.device_code };
    let intercept = true,
      issued;
    f.db.transaction = async (fn, options) => {
      const value = await original(fn, options);
      if (intercept && options?.readOnly && value?.ciphertext) {
        intercept = false;
        issued = await f.request('/api/auth/cli/token', {
          method: 'POST',
          data,
          extraHeaders: { cookie: '' },
        });
        f.native.status = 401;
      }
      return value;
    };
    const retry = await f.request('/api/auth/cli/token', {
      method: 'POST',
      data,
      extraHeaders: { cookie: '' },
    });
    expect(issued.response.status).toBe(200);
    expect(retry.response.status).toBe(200);
    expect(retry.body.token).toBe(issued.body.token);
  } finally {
    f.db.transaction = original;
    await f.close();
  }
});

test('stale approval does not debit the current account and the registered deadline is the signed deadline', async () => {
  const f = await sharedFixture();
  const started = Date.now();
  try {
    setSystemTime(new Date(started));
    const { startDeviceRequest } =
      await import('../../packages/server/modules/identity/cli-auth.mjs');
    const device = await f.db.transaction(async (tx) => {
      const execute = tx.exec.bind(tx);
      tx.exec = async (...args) => {
        setSystemTime(new Date(started + 200));
        return execute(...args);
      };
      return startDeviceRequest(tx, {
        signingKey: f.env.AUTH_SECRET,
        origin: f.env.APP_URL,
        expires_in: 1,
      });
    });
    const signed = JSON.parse(
      Buffer.from(device.device_code.split('.')[1], 'base64url').toString(),
    );
    const row = await f.db.transaction((tx) =>
      tx.one('SELECT expires_at FROM cli_device_requests'),
    );
    expect(new Date(row.expires_at).getTime()).toBe(signed.exp);
    const rejected = await f.request('/api/auth/cli/device/approve', {
      method: 'POST',
      data: { user_code: device.user_code },
      extraHeaders: { 'x-tickets-actor': 'other:workspace' },
    });
    expect(rejected.response.status).toBe(409);
    expect(
      await f.db.transaction((tx) =>
        tx.one('SELECT attempts FROM auth_attempts WHERE key=?', ['cli-approve:' + f.init.user_id]),
      ),
    ).toBeNull();
    setSystemTime(new Date(started + 1500));
    f.native.status = 503;
    const before = f.native.calls.length;
    const expired = await f.request('/api/auth/cli/token', {
      method: 'POST',
      data: { grant_type: 'device_code', device_code: device.device_code },
      extraHeaders: { cookie: '' },
    });
    expect(expired.body.error.code).toBe('expired_token');
    expect(f.native.calls.length).toBe(before);
  } finally {
    setSystemTime();
    await f.close();
  }
});

test('operator provisioning is dry-run first, explicit-ID only, and preserves existing roles', async () => {
  const f = await sharedFixture();
  const { provisionGlideMember } =
    await import('../../packages/server/modules/identity/glide-members.mjs');
  try {
    const input = {
      workspaceId: f.init.workspace_id,
      userId: 'new-native-member',
      subject: 'z'.repeat(26),
      email: 'new@example.test',
      name: 'New member',
    };
    expect((await provisionGlideMember(f.db, input)).action).toBe('create-member');
    expect(
      await f.db.transaction((tx) => tx.one('SELECT id FROM users WHERE id=?', [input.userId])),
    ).toBeNull();
    expect((await provisionGlideMember(f.db, { ...input, apply: true })).proposedBinding).toEqual({
      [input.subject]: input.userId,
    });
    expect(
      await rejection(provisionGlideMember(f.db, { ...input, userId: 'another-id', apply: true })),
    ).toMatchObject({ code: 'EMAIL_IN_USE' });
    expect(
      await rejection(
        provisionGlideMember(f.db, { ...input, bindings: { [input.subject]: f.init.user_id } }),
      ),
    ).toMatchObject({ code: 'BINDING_CONFLICT' });
    expect(
      (await provisionGlideMember(f.db, { ...input, userId: f.init.user_id, apply: true })).role,
    ).toBe('owner');
  } finally {
    await f.close();
  }
});

test('ordinary attachment GETs use live workspace authorization without the JavaScript actor hint', async () => {
  const f = await sharedFixture();
  try {
    const input = { extraHeaders: { 'x-tickets-actor': '' } };
    const path = '/api/v1/attachments/not-present/content';
    expect((await f.request(path, input)).response.status).toBe(404);
    f.native.status = 401;
    expect((await f.request(path, input)).response.status).toBe(401);
    f.native.status = 200;
    f.native.user.id = 'z'.repeat(26);
    expect((await f.request(path, input)).response.status).toBe(403);
  } finally {
    await f.close();
  }
});
