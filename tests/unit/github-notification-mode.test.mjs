import { test, expect } from 'bun:test';
import { fixture } from './helpers.mjs';
import { configured } from './linear-live-queue.test.mjs';
import { hmac } from '../../packages/server/core/crypto.mjs';
import {
  runGithubInboxOnly,
  runWorker,
} from '../../packages/server/modules/integrations/service.mjs';

const sourceIssue = (when) => ({
  action: 'opened',
  repository: { id: 1, full_name: 'example/demo' },
  sender: { login: 'octocat' },
  issue: {
    number: 91,
    title: 'Source issue',
    body: 'Source body',
    state: 'open',
    created_at: when,
    updated_at: when,
    html_url: 'https://github.com/example/demo/issues/91',
  },
});
async function receive(f, data, delivery, event = 'issues') {
  const raw = JSON.stringify(data);
  return f.request('POST', '/api/webhooks/github', raw, {
    raw: true,
    anonymous: true,
    headers: {
      'x-hub-signature-256': 'sha256=' + hmac('gh-secret', raw),
      'x-github-event': event,
      'x-github-delivery': delivery,
    },
  });
}
const environment = {
  GITHUB_REPOSITORY: 'example/demo',
  GITHUB_WEBHOOK_SECRET: 'gh-secret',
  GITHUB_DELIVERY_MODE: 'notifications',
  SLACK_CHANNEL_ID: 'C123',
};
const domainCounts = (f) =>
  f.db.transaction(async (tx) => ({
    issues: await tx.one('SELECT COUNT(*) AS count FROM issues'),
    comments: await tx.one('SELECT COUNT(*) AS count FROM comments'),
    links: await tx.one('SELECT COUNT(*) AS count FROM external_links'),
    linear: await tx.one("SELECT COUNT(*) AS count FROM outbox WHERE provider='linear'"),
  }));
async function arm(f) {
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
}
for (const consumer of ['dedicated', 'general']) {
  test(
    'notification-only GitHub intake stays notification-only in the ' +
      consumer +
      ' consumer after runtime mode changes',
    async () => {
      const c = await configured(undefined, environment);
      const f = c.f;
      try {
        await arm(f);
        const integrationStatus = (await f.request('GET', '/api/v1/integrations')).data;
        expect(integrationStatus.outbox.filter((row) => row.provider === 'slack')).toEqual([]);
        const status = integrationStatus.github;
        expect(status.configured).toBe(true);
        expect(status.delivery_mode).toBe('notifications');
        expect(status.repositories).toEqual(['example/demo']);
        const before = await domainCounts(f);
        const current = new Date(Date.now() + 5000).toISOString();
        const base = sourceIssue(current);
        const events = [
          [base, 'opened', 'issues'],
          [
            { ...base, action: 'edited', changes: { title: { from: 'Old title' } } },
            'edited',
            'issues',
          ],
          [{ ...base, action: 'closed' }, 'closed', 'issues'],
          [{ ...base, action: 'reopened' }, 'reopened', 'issues'],
          [
            {
              ...base,
              action: 'created',
              comment: { id: 321, body: 'A source comment', created_at: current },
            },
            'comment',
            'issue_comment',
          ],
        ];
        for (const [payload, delivery, event] of events)
          expect((await receive(f, payload, delivery, event)).status).toBe(202);
        const commentEdit = {
          ...events[4][0],
          action: 'edited',
          comment: { ...events[4][0].comment, body: 'Edited comment', updated_at: current },
        };
        expect((await receive(f, commentEdit, 'comment-edit', 'issue_comment')).status).toBe(202);
        const prComment = { ...events[4][0], issue: { ...base.issue, pull_request: {} } };
        expect((await receive(f, prComment, 'pr-comment', 'issue_comment')).status).toBe(202);
        expect((await receive(f, sourceIssue('2020-01-01T00:00:00Z'), 'historical')).status).toBe(
          202,
        );
        f.env.GITHUB_DELIVERY_MODE = 'integration';
        const runner = consumer === 'dedicated' ? runGithubInboxOnly : runWorker;
        const result = await runner(f.db, f.env, {
          fetcher: async () => {
            throw Error('No outgoing request is expected');
          },
        });
        expect(result.failed).toBe(0);
        expect(await domainCounts(f)).toEqual(before);
        const rows = await f.db.transaction((tx) =>
          tx.all(
            "SELECT event,payload FROM outbox WHERE provider='slack' AND event NOT IN ('activation','ordering')",
          ),
        );
        expect(rows.map((row) => row.event).sort()).toEqual([
          'commented',
          'created',
          'status',
          'status',
          'updated',
        ]);
        expect(
          rows.every((row) =>
            JSON.parse(row.payload).source_url?.startsWith(
              'https://github.com/example/demo/issues/91',
            ),
          ),
        ).toBe(true);
        expect(await domainCounts(f)).toEqual(before);
        expect((await receive(f, base, 'opened')).data.duplicate).toBe(true);
        await runner(f.db, f.env);
        expect(await domainCounts(f)).toEqual(before);
        expect(
          await f.db.transaction((tx) =>
            tx.all(
              "SELECT id FROM outbox WHERE provider='slack' AND event NOT IN ('activation','ordering')",
            ),
          ),
        ).toHaveLength(5);
      } finally {
        await f.close();
      }
    },
  );
}
test('notification-only consumer leaves ordinary integration jobs for the general worker', async () => {
  const f = await fixture({ ...environment, GITHUB_DELIVERY_MODE: 'integration' });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    expect((await receive(f, sourceIssue(new Date().toISOString()), 'ordinary')).status).toBe(202);
    f.env.GITHUB_DELIVERY_MODE = 'notifications';
    expect((await runGithubInboxOnly(f.db, f.env)).processed).toBe(0);
    expect((await f.request('GET', '/api/v1/issues')).data.data).toHaveLength(0);
    expect((await runWorker(f.db, f.env)).processed).toBe(1);
    expect((await f.request('GET', '/api/v1/issues')).data.data).toHaveLength(1);
  } finally {
    await f.close();
  }
});
test('notification-only rollout rejects an unrecognized delivery mode before queueing', async () => {
  const f = await fixture({ ...environment, GITHUB_DELIVERY_MODE: 'notification' });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    const response = await receive(f, sourceIssue(new Date().toISOString()), 'bad-mode');
    expect(response.status).toBe(503);
    expect(response.data.error.code).toBe('GITHUB_DELIVERY_MODE_INVALID');
    const status = (await f.request('GET', '/api/v1/integrations')).data.github;
    expect(status.configured).toBe(false);
    expect(status.delivery_mode).toBe(null);
    expect(
      await f.db.transaction((tx) =>
        tx.all("SELECT id FROM webhook_deliveries WHERE provider='github'"),
      ),
    ).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('notification-only intake ignores PR events only after signature and repository validation', async () => {
  const f = await fixture(environment);
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    const payload = {
      action: 'opened',
      repository: { id: 1, full_name: 'example/demo' },
      pull_request: { number: 12 },
    };
    const accepted = await receive(f, payload, 'only-pr', 'pull_request');
    expect(accepted.status).toBe(202);
    expect(accepted.data).toEqual({ accepted: true, ignored: true });
    expect(
      (
        await receive(
          f,
          { ...payload, repository: { id: 2, full_name: 'unrelated/repo' } },
          'wrong-repo',
          'pull_request',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request('POST', '/api/webhooks/github', JSON.stringify(payload), {
          raw: true,
          anonymous: true,
          headers: {
            'x-hub-signature-256': 'sha256=invalid',
            'x-github-event': 'pull_request',
            'x-github-delivery': 'unsigned-pr',
          },
        })
      ).status,
    ).toBe(401);
    expect(
      await f.db.transaction((tx) =>
        tx.all("SELECT id FROM webhook_deliveries WHERE provider='github'"),
      ),
    ).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('notification-only recovery finalizes expired fifth claims within its own inbox scope', async () => {
  const f = await fixture(environment);
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    const payload = sourceIssue(new Date().toISOString());
    expect((await receive(f, payload, 'expired-notification')).status).toBe(202);
    expect((await receive(f, payload, 'future-notification')).status).toBe(202);
    f.env.GITHUB_DELIVERY_MODE = 'integration';
    expect((await receive(f, payload, 'expired-integration')).status).toBe(202);
    const issue = (await f.create()).data;
    expect(
      (await f.request('POST', '/api/v1/issues/' + issue.id + '/export/github', {})).status,
    ).toBe(202);
    await f.db.transaction(async (tx) => {
      await tx.exec(
        "UPDATE webhook_deliveries SET status='processing',attempts=5,next_attempt_at='2000-01-01T00:00:00.000Z'",
      );
      await tx.exec(
        "UPDATE webhook_deliveries SET next_attempt_at='2100-01-01T00:00:00.000Z' WHERE delivery_id='future-notification'",
      );
      await tx.exec(
        "UPDATE outbox SET status='processing',attempts=5,next_attempt_at='2000-01-01T00:00:00.000Z' WHERE provider='github'",
      );
    });
    const state = () =>
      f.db.transaction(async (tx) => ({
        incoming: await tx.all(
          'SELECT delivery_id,status,last_error FROM webhook_deliveries ORDER BY delivery_id',
        ),
        outgoing: await tx.one("SELECT status,last_error FROM outbox WHERE provider='github'"),
      }));
    const before = await state();
    await runGithubInboxOnly(f.db, f.env);
    const afterDedicated = await state();
    expect(afterDedicated.incoming).toEqual([
      before.incoming[0],
      {
        delivery_id: 'expired-notification',
        status: 'failed',
        last_error: 'DELIVERY_ATTEMPTS_EXHAUSTED',
      },
      before.incoming[2],
    ]);
    expect(afterDedicated.outgoing).toEqual(before.outgoing);
    await runWorker(f.db, f.env);
    const afterGeneral = await state();
    expect(afterGeneral.incoming[0]).toEqual({
      delivery_id: 'expired-integration',
      status: 'failed',
      last_error: 'DELIVERY_ATTEMPTS_EXHAUSTED',
    });
    expect(afterGeneral.incoming[2]).toEqual(before.incoming[2]);
    expect(afterGeneral.outgoing).toEqual({
      status: 'failed',
      last_error: 'DELIVERY_ATTEMPTS_EXHAUSTED',
    });
  } finally {
    await f.close();
  }
});
