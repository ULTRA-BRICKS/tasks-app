import { test, expect } from 'bun:test';
import { fixture } from './helpers.mjs';
import { hmac } from '../../packages/server/core/crypto.mjs';
import { runGithubInboxOnly } from '../../packages/server/modules/integrations/service.mjs';

test('GitHub inbox worker runs only the configured workspace incoming GitHub jobs', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_DELIVERY_MODE: 'notifications',
    GITHUB_WEBHOOK_SECRET: 'secret',
    SLACK_CHANNEL_ID: 'C123',
    SLACK_BOT_TOKEN: 'test-token',
  });
  try {
    const workspace = f.init.workspace_id;
    f.env.INTEGRATIONS_WORKSPACE_ID = workspace;
    await f.request('PATCH', '/api/v1/integrations/slack', {
      team_id: f.init.team_id,
      notify: true,
      user_map: {},
    });
    const raw = JSON.stringify({
      action: 'opened',
      repository: { id: 1, full_name: 'example/demo' },
      issue: {
        number: 8,
        title: 'Only GH',
        body: '',
        created_at: new Date(Date.now() + 1000).toISOString(),
        html_url: 'https://github.com/example/demo/issues/8',
      },
    });
    const req = await f.request('POST', '/api/webhooks/github', raw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-hub-signature-256': 'sha256=' + hmac('secret', raw),
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-inbox-only',
      },
    });
    expect(req.status).toBe(202);
    await f.db.transaction(async (tx) => {
      const t = '2020-01-01T00:00:00.000Z';
      await tx.exec(
        "INSERT INTO workspaces(id,name,slug,created_at) VALUES('other-workspace','Other','other',?)",
        [t],
      );
      await tx.exec(
        "INSERT INTO webhook_deliveries(id,workspace_id,provider,delivery_id,payload,event,status,attempts,next_attempt_at,created_at) VALUES('foreign-gh','other-workspace','github','foreign-delivery','{}','slack:issues','pending',0,?,?)",
        [t, t],
      );
      await tx.exec(
        "INSERT INTO webhook_deliveries(id,workspace_id,provider,delivery_id,payload,event,status,attempts,next_attempt_at,created_at) VALUES(?,?,'slack',?,'{}','slash_command','pending',0,?,?)",
        ['not-gh', workspace, 'not-gh-delivery', t, t],
      );
      await tx.exec(
        "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'github','export','{}','pending',0,?,?)",
        ['not-outbound-gh', workspace, t, t],
      );
      await tx.exec(
        "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'linear','sync','{}','pending',0,?,?)",
        ['not-linear', workspace, t, t],
      );
    });
    let calls = 0;
    const result = await runGithubInboxOnly(f.db, f.env, {
      fetcher: async () => {
        calls++;
        throw Error('must not send');
      },
    });
    expect(result.processed).toBe(1);
    expect(result.failed).toBe(0);
    expect(calls).toBe(0);
    const states = await f.db.transaction(async (tx) => ({
      incoming: await tx.all(
        'SELECT provider,status FROM webhook_deliveries ORDER BY provider,status',
      ),
      outgoing: await tx.all(
        "SELECT provider,status FROM outbox WHERE id IN ('not-outbound-gh','not-linear') ORDER BY provider",
      ),
      slack: await tx.all("SELECT status FROM outbox WHERE provider='slack' AND event='created'"),
    }));
    expect(states.incoming).toEqual([
      { provider: 'github', status: 'done' },
      { provider: 'github', status: 'pending' },
      { provider: 'slack', status: 'pending' },
    ]);
    expect(states.outgoing).toEqual([
      { provider: 'github', status: 'pending' },
      { provider: 'linear', status: 'pending' },
    ]);
    expect(states.slack).toEqual([{ status: 'pending' }]);
    expect((await f.request('GET', '/api/v1/issues')).data.data).toHaveLength(0);
    expect(
      (await runGithubInboxOnly(f.db, { ...f.env, INTEGRATIONS_WORKSPACE_ID: '' })).processed,
    ).toBe(0);
  } finally {
    await f.close();
  }
});

test('GitHub-only inbox preserves retry state and resumes a previously failed incoming job', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_DELIVERY_MODE: 'notifications',
    GITHUB_WEBHOOK_SECRET: 'secret',
  });
  try {
    const w = f.init.workspace_id;
    f.env.INTEGRATIONS_WORKSPACE_ID = w;
    const raw = JSON.stringify({
      action: 'opened',
      repository: { id: 1, full_name: 'example/demo' },
      issue: {
        number: 9,
        title: 'Retry',
        body: '',
        html_url: 'https://github.com/example/demo/issues/9',
      },
    });
    const r = await f.request('POST', '/api/webhooks/github', raw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-hub-signature-256': 'sha256=' + hmac('secret', raw),
        'x-github-event': 'issues',
        'x-github-delivery': 'retry-job',
      },
    });
    expect(r.status).toBe(202);
    await f.request('PATCH', '/api/v1/modules/github', { enabled: false });
    expect((await runGithubInboxOnly(f.db, f.env)).failed).toBe(1);
    let row = await f.db.transaction((tx) =>
      tx.one("SELECT status,attempts FROM webhook_deliveries WHERE delivery_id='retry-job'"),
    );
    expect(row).toEqual({ status: 'pending', attempts: 1 });
    await f.request('PATCH', '/api/v1/modules/github', { enabled: true });
    await f.db.transaction((tx) =>
      tx.exec(
        "UPDATE webhook_deliveries SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE delivery_id='retry-job'",
      ),
    );
    expect((await runGithubInboxOnly(f.db, f.env)).processed).toBe(1);
    row = await f.db.transaction((tx) =>
      tx.one("SELECT status,attempts FROM webhook_deliveries WHERE delivery_id='retry-job'"),
    );
    expect(row).toEqual({ status: 'done', attempts: 2 });
  } finally {
    await f.close();
  }
});

test('GitHub inbox worker leaves a durable job untouched until the schema is ready', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_DELIVERY_MODE: 'notifications',
    GITHUB_WEBHOOK_SECRET: 'secret',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    const raw = JSON.stringify({
      action: 'opened',
      repository: { id: 1, full_name: 'example/demo' },
      issue: { number: 19, title: 'Wait for schema', created_at: new Date().toISOString() },
    });
    expect(
      (
        await f.request('POST', '/api/webhooks/github', raw, {
          raw: true,
          anonymous: true,
          headers: {
            'x-hub-signature-256': 'sha256=' + hmac('secret', raw),
            'x-github-event': 'issues',
            'x-github-delivery': 'schema-wait',
          },
        })
      ).status,
    ).toBe(202);
    const migration = await f.db.transaction(async (tx) => {
      const latest = await tx.one(
        'SELECT version,applied_at FROM schema_migrations ORDER BY version DESC LIMIT 1',
      );
      await tx.exec('DELETE FROM schema_migrations WHERE version=?', [latest.version]);
      return latest;
    });
    expect(await runGithubInboxOnly(f.db, f.env)).toEqual({
      status: 'not_ready',
      code: 'MIGRATION_REQUIRED',
    });
    expect(
      await f.db.transaction((tx) =>
        tx.one("SELECT status,attempts FROM webhook_deliveries WHERE delivery_id='schema-wait'"),
      ),
    ).toEqual({ status: 'pending', attempts: 0 });
    await f.db.transaction((tx) =>
      tx.exec('INSERT INTO schema_migrations(version,applied_at) VALUES(?,?)', [
        migration.version,
        migration.applied_at,
      ]),
    );
    expect((await runGithubInboxOnly(f.db, f.env)).processed).toBe(1);
  } finally {
    await f.close();
  }
});
