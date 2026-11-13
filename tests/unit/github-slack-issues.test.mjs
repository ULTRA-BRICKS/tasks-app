import { test, expect } from 'bun:test';
import { fixture } from './helpers.mjs';
import { hmac } from '../../packages/server/core/crypto.mjs';
import { renderSlackNotification } from '../../packages/server/modules/integrations/slack-notifications.mjs';
import { runWorker } from '../../packages/server/modules/integrations/service.mjs';

const rows = (f) =>
  f.db.transaction((tx) =>
    tx.all(
      "SELECT id,event,payload FROM outbox WHERE provider='slack' AND status='pending' ORDER BY created_at,id",
    ),
  );
async function send(f, data, delivery = 'delivery-1', event = 'issues') {
  const raw = JSON.stringify(data);
  const result = await f.request('POST', '/api/webhooks/github', raw, {
    raw: true,
    anonymous: true,
    headers: {
      'x-hub-signature-256': 'sha256=' + hmac('gh-secret', raw),
      'x-github-event': event,
      'x-github-delivery': delivery,
    },
  });
  expect(result.status).toBe(202);
  await runWorker(f.db, f.env);
  return result;
}
const issue = (number, when) => ({
  action: 'opened',
  repository: { id: 1, full_name: 'example/demo' },
  sender: { login: 'octocat' },
  issue: {
    number,
    title: `Issue ${number}`,
    body: 'body',
    html_url: `https://github.com/example/demo/issues/${number}`,
    created_at: when,
    updated_at: when,
  },
});

test('signed GitHub issue is announced once via Tasks, historical and unrelated integration actors remain silent', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect(
      (
        await f.request('PATCH', '/api/v1/integrations/slack', {
          team_id: f.init.team_id,
          notify: true,
          user_map: {},
        })
      ).status,
    ).toBe(200);
    const fresh = issue(42, new Date(Date.now() + 2000).toISOString());
    await send(f, fresh);
    expect(await rows(f)).toHaveLength(1);
    const snapshot = JSON.parse((await rows(f))[0].payload);
    expect(snapshot.title).toBe('Issue 42');
    expect(snapshot.actor).toBe('octocat');
    expect((await send(f, fresh)).data.duplicate).toBe(true);
    expect(await rows(f)).toHaveLength(1);
    await send(f, issue(43, '2020-01-01T00:00:00.000Z'), 'old-delivery');
    expect(await rows(f)).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test('GitHub close and reopen are announced once, while pre-activation and undated events stay silent', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect(
      (
        await f.request('PATCH', '/api/v1/integrations/slack', {
          team_id: f.init.team_id,
          notify: true,
          user_map: {},
        })
      ).status,
    ).toBe(200);
    const data = issue(65, new Date(Date.now() + 2000).toISOString());
    await send(f, data, 'opened-65');
    data.action = 'closed';
    await send(f, data, 'closed-65');
    expect((await rows(f)).map((r) => r.event).sort()).toEqual(['created', 'status']);
    expect(JSON.parse((await rows(f)).find((r) => r.event === 'status').payload).status.name).toBe(
      'Closed',
    );
    await send(f, data, 'closed-65');
    expect(await rows(f)).toHaveLength(2);
    data.action = 'reopened';
    delete data.issue.updated_at;
    await send(f, data, 'undated-65');
    expect(await rows(f)).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('GitHub comments and edits of an unlinked existing issue are announced once without creating Tasks comments', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect(
      (
        await f.request('PATCH', '/api/v1/integrations/slack', {
          team_id: f.init.team_id,
          notify: true,
          user_map: {},
        })
      ).status,
    ).toBe(200);
    const base = issue(70, '2020-01-01T00:00:00.000Z');
    const current = new Date(Date.now() + 2000).toISOString();
    const payload = {
      ...base,
      action: 'created',
      comment: { id: 9876, body: 'Hello <world>', created_at: current, updated_at: current },
    };
    await send(f, payload, 'comment-1', 'issue_comment');
    expect(await rows(f)).toHaveLength(1);
    const row = (await rows(f))[0];
    expect(row.event).toBe('commented');
    expect(row.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(JSON.parse(row.payload).body).toBe('Hello <world>');
    const msg = JSON.stringify(renderSlackNotification(row, f.env));
    expect(msg).toContain('https://github.com/example/demo/issues/70#issuecomment-9876');
    expect(msg).toContain('Hello &lt;world&gt;');
    await send(f, payload, 'comment-replay', 'issue_comment');
    expect(await rows(f)).toHaveLength(1);
    // An edited comment must not be announced again as a new comment.
    await send(
      f,
      {
        ...payload,
        action: 'edited',
        comment: { ...payload.comment, body: 'Edited', updated_at: new Date().toISOString() },
      },
      'comment-edit',
      'issue_comment',
    );
    expect(await rows(f)).toHaveLength(1);
    expect((await f.request('GET', '/api/v1/issues')).data.data).toHaveLength(0);
    const edited = {
      ...base,
      action: 'edited',
      issue: { ...base.issue, updated_at: current },
      changes: { title: { from: 'Old title' } },
    };
    await send(f, edited, 'edit-1');
    expect((await rows(f)).map((r) => r.event).sort()).toEqual(['commented', 'updated']);
    await send(f, edited, 'edit-replay');
    expect(await rows(f)).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('GitHub PR comments and pre-activation or unsigned issue events cannot announce', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect(
      (
        await f.request('PATCH', '/api/v1/integrations/slack', {
          team_id: f.init.team_id,
          notify: true,
          user_map: {},
        })
      ).status,
    ).toBe(200);
    const base = issue(71, '2020-01-01T00:00:00.000Z');
    const payload = {
      ...base,
      action: 'created',
      issue: { ...base.issue, pull_request: {} },
      comment: { id: 9877, body: 'PR', created_at: new Date(Date.now() + 2000).toISOString() },
    };
    await send(f, payload, 'pr-comment', 'issue_comment');
    delete payload.issue.pull_request;
    payload.comment.created_at = '2020-01-01T00:00:00.000Z';
    await send(f, payload, 'old-comment', 'issue_comment');
    expect(await rows(f)).toHaveLength(0);
    const raw = JSON.stringify({ ...base, action: 'edited', changes: { title: { from: 'old' } } });
    const denied = await f.request('POST', '/api/webhooks/github', raw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-hub-signature-256': 'sha256=bad',
        'x-github-event': 'issues',
        'x-github-delivery': 'bad',
      },
    });
    expect(denied.status).toBe(401);
    expect(await rows(f)).toHaveLength(0);
    payload.comment.created_at = new Date(Date.now() + 2000).toISOString();
    await send(f, payload, 'current-issue-comment', 'issue_comment');
    expect((await rows(f)).map((row) => row.event)).toEqual(['commented']);
  } finally {
    await f.close();
  }
});

test('GitHub close and reopen for existing unlinked issues are announced without creating a Tasks record', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    await f.request('PATCH', '/api/v1/integrations/slack', {
      team_id: f.init.team_id,
      notify: true,
      user_map: {},
    });
    const data = issue(72, '2020-01-01T00:00:00.000Z');
    data.action = 'closed';
    data.issue.updated_at = new Date(Date.now() + 2000).toISOString();
    await send(f, data, 'closed-unlinked');
    expect((await rows(f)).map((r) => r.event)).toEqual(['status']);
    expect(JSON.parse((await rows(f))[0].payload).status.name).toBe('Closed');
    expect((await send(f, data, 'closed-unlinked')).data.duplicate).toBe(true);
    expect(await rows(f)).toHaveLength(1);
    expect((await f.request('GET', '/api/v1/issues')).data.data).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('multiple explicit GitHub repositories are matched exactly and scoped to the configured workspace', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_REPOSITORIES: 'example/demo, conloca/private',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    await f.request('PATCH', '/api/v1/integrations/slack', {
      team_id: f.init.team_id,
      notify: true,
      user_map: {},
    });
    const data = issue(91, new Date(Date.now() + 2000).toISOString());
    data.repository = { id: 2, full_name: 'Conloca/Private' };
    await send(f, data, 'second-repo');
    expect(await rows(f)).toHaveLength(1);
    data.repository = { id: 3, full_name: 'conloca/private-extra' };
    const raw = JSON.stringify(data);
    const denied = await f.request('POST', '/api/webhooks/github', raw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-hub-signature-256': 'sha256=' + hmac('gh-secret', raw),
        'x-github-event': 'issues',
        'x-github-delivery': 'unlisted',
      },
    });
    expect(denied.status).toBe(403);
    expect(await rows(f)).toHaveLength(1);
    f.env.GITHUB_REPOSITORIES = 'example/demo,invalid-repository';
    data.repository = { id: 1, full_name: 'example/demo' };
    const malformedRaw = JSON.stringify(data);
    const bad = await f.request('POST', '/api/webhooks/github', malformedRaw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-hub-signature-256': 'sha256=' + hmac('gh-secret', malformedRaw),
        'x-github-event': 'issues',
        'x-github-delivery': 'malformed-scope',
      },
    });
    expect(bad.status).toBe(503);
    expect(await rows(f)).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test('GitHub comment job can pass through Slack queue and persist a receipt', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    await f.request('PATCH', '/api/v1/integrations/slack', {
      team_id: f.init.team_id,
      notify: true,
      user_map: {},
    });
    const current = new Date(Date.now() + 2000).toISOString();
    const payload = {
      ...issue(71, current),
      action: 'created',
      comment: { id: 9876, body: 'Message', created_at: current },
    };
    await send(f, payload, 'github-comment-queue', 'issue_comment');
    const [job] = await rows(f);
    expect(job.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    let delivered;
    const { processSlackMessage } =
      await import('../../packages/server/modules/integrations/slack-delivery.mjs');
    await processSlackMessage(
      f.db,
      { ...f.env, SLACK_BOT_TOKEN: 'synthetic' },
      { jobId: job.id },
      {
        fetcher: async (_url, request) => {
          delivered = JSON.parse(request.body);
          return Response.json({ ok: true, channel: 'C123', ts: '1234567890.123456' });
        },
        send: async () => {},
      },
    );
    expect(JSON.stringify(delivered)).toContain(
      'https://github.com/example/demo/issues/71#issuecomment-9876',
    );
    const result = await f.db.transaction((tx) =>
      tx.one('SELECT status,payload FROM outbox WHERE id=?', [job.id]),
    );
    expect(result.status).toBe('done');
    expect(JSON.parse(result.payload).receipt.ts).toBe('1234567890.123456');
  } finally {
    await f.close();
  }
});

test('two GitHub edits of different fields in the same second are both announced', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    await f.request('PATCH', '/api/v1/integrations/slack', {
      team_id: f.init.team_id,
      notify: true,
      user_map: {},
    });
    const base = issue(80, '2020-01-01T00:00:00.000Z');
    const current = new Date(Date.now() + 2000).toISOString();
    const edit = (changes) => ({
      ...base,
      action: 'edited',
      issue: { ...base.issue, updated_at: current },
      changes,
    });
    await send(f, edit({ title: { from: 'Old' } }), 'edit-title');
    await send(f, edit({ body: { from: 'Old' } }), 'edit-body');
    expect(await rows(f)).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('GitHub status reflects the multi-repository allowlist and rejects a malformed one', async () => {
  const f = await fixture({
    GITHUB_REPOSITORIES: 'example/demo,Conloca/Private',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    const status = async () => (await f.request('GET', '/api/v1/integrations')).data.github;
    expect((await status()).configured).toBe(true);
    f.env.GITHUB_REPOSITORIES = 'example/demo,';
    expect((await status()).configured).toBe(false);
  } finally {
    await f.close();
  }
});

test('a blank GITHUB_REPOSITORIES falls back to GITHUB_REPOSITORY', async () => {
  const f = await fixture({
    GITHUB_REPOSITORIES: '',
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect((await f.request('GET', '/api/v1/integrations')).data.github.configured).toBe(true);
    f.env.GITHUB_REPOSITORIES = '   ';
    expect((await f.request('GET', '/api/v1/integrations')).data.github.configured).toBe(true);
    delete f.env.GITHUB_REPOSITORY;
    expect((await f.request('GET', '/api/v1/integrations')).data.github.configured).toBe(false);
  } finally {
    await f.close();
  }
});

test('distinct GitHub title edits at one timestamp remain distinct while replays deduplicate', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect(
      (
        await f.request('PATCH', '/api/v1/integrations/slack', {
          team_id: f.init.team_id,
          notify: true,
          user_map: {},
        })
      ).status,
    ).toBe(200);
    const current = new Date(Date.now() + 2000).toISOString();
    const first = {
      ...issue(77, current),
      action: 'edited',
      changes: { title: { from: 'Original' } },
    };
    first.issue.title = 'First title';
    const second = structuredClone(first);
    second.issue.title = 'Second title';
    second.changes.title.from = 'First title';
    await send(f, first, 'tied-first');
    await send(f, second, 'tied-second');
    expect((await rows(f)).map((row) => JSON.parse(row.payload).title)).toEqual([
      'First title',
      'Second title',
    ]);
    await send(f, first, 'tied-first-replay');
    await send(f, second, 'tied-second-replay');
    expect(await rows(f)).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('distinct GitHub status transitions in one timestamp keep order and same-delivery retries deduplicate', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_DELIVERY_MODE: 'notifications',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect(
      (
        await f.request('PATCH', '/api/v1/integrations/slack', {
          team_id: f.init.team_id,
          notify: true,
          user_map: {},
        })
      ).status,
    ).toBe(200);
    const data = issue(96, '2020-01-01T00:00:00.000Z');
    data.issue.updated_at = new Date(Date.now() + 2000).toISOString();
    for (const [action, delivery] of [
      ['closed', 'transition-close-a'],
      ['reopened', 'transition-open'],
      ['closed', 'transition-close-b'],
    ]) {
      data.action = action;
      await send(f, data, delivery);
      expect((await send(f, data, delivery)).data.duplicate).toBe(true);
    }
    expect((await rows(f)).map((r) => JSON.parse(r.payload).status.name)).toEqual([
      'Closed',
      'Open',
      'Closed',
    ]);
    expect((await f.request('GET', '/api/v1/issues')).data.data).toHaveLength(0);
  } finally {
    await f.close();
  }
});
