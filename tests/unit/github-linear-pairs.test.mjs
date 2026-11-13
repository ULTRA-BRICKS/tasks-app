import { test, expect } from 'bun:test';
import { configured } from './linear-live-queue.test.mjs';
import { hmac } from '../../packages/server/core/crypto.mjs';
import { runWorker } from '../../packages/server/modules/integrations/service.mjs';
import { enqueueSyncJob } from '../../packages/server/modules/linear-live/store.mjs';
import { reconcileEntityJob } from '../../packages/server/modules/linear-live/engine.mjs';

const notifications = (f) =>
  f.db.transaction((tx) =>
    tx.all(
      "SELECT * FROM outbox WHERE provider='slack' AND event IN ('created','updated','status','commented')",
    ),
  );
test('GitHub issue flows to Linear once and Linear echo does not repeat Tasks Slack notification', async () => {
  const c = await configured(undefined, {
    GITHUB_REPOSITORY: 'example/demo',
    GITHUB_WEBHOOK_SECRET: 'gh-secret',
    SLACK_CHANNEL_ID: 'C123',
  });
  try {
    c.f.env.INTEGRATIONS_WORKSPACE_ID = c.actor.workspace_id;
    await c.f.request('PATCH', '/api/v1/integrations/slack', {
      team_id: c.f.init.team_id,
      notify: true,
      user_map: {},
    });
    const future = () => new Date(Date.now() + 5000).toISOString();
    const raw = JSON.stringify({
      action: 'opened',
      repository: { id: 1, full_name: 'example/demo' },
      sender: { login: 'octocat' },
      issue: {
        number: 42,
        title: 'GH issue',
        body: 'GH body',
        html_url: 'https://github.com/example/demo/issues/42',
        created_at: future(),
      },
    });
    const received = await c.f.request('POST', '/api/webhooks/github', raw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-hub-signature-256': 'sha256=' + hmac('gh-secret', raw),
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-linear-1',
      },
    });
    expect(received.status).toBe(202);
    await runWorker(c.f.db, c.f.env);
    expect(await notifications(c.f)).toHaveLength(1);
    const nativeJob = await c.f.db.transaction((tx) =>
      tx.one("SELECT * FROM outbox WHERE provider='linear' AND status='pending'"),
    );
    expect(nativeJob).toBeTruthy();
    const nativeId = JSON.parse(nativeJob.payload).targetId;
    let remote = null,
      creates = 0;
    const template = c.source.data.issues.find((r) => r.id === c.source.ids.issue);
    const fetcher = async (_url, options) => {
      const { query } = JSON.parse(options.body);
      if (query.includes('SyncOrganization'))
        return Response.json({ data: { organization: { id: c.source.ids.org } } });
      if (query.includes('SyncFind'))
        return Response.json({ data: { issues: { nodes: remote ? [remote] : [] } } });
      if (query.includes('issueCreate')) {
        creates++;
        remote = {
          ...template,
          id: nativeId,
          title: 'GH issue',
          description: 'GH body',
          identifier: 'SRC-99',
          number: 99,
          updatedAt: future(),
        };
        return Response.json({ data: { issueCreate: { success: true, issue: remote } } });
      }
      if (query.includes('SyncEntity')) return Response.json({ data: { issue: remote } });
      throw Error('Unexpected Linear operation: ' + query.slice(0, 60));
    };
    expect(
      (await reconcileEntityJob(c.f.db, c.env, nativeJob.id, c.config.generation, { fetcher }))
        .status,
    ).toBe('exported');
    const echo = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.actor.workspace_id,
        { kind: 'entity', collection: 'issues', sourceId: nativeId, side: 'source' },
        'github-linear-echo',
      ),
    );
    expect(
      (await reconcileEntityJob(c.f.db, c.env, echo.id, c.config.generation, { fetcher })).status,
    ).toBe('converged');
    expect(creates).toBe(1);
    expect(await notifications(c.f)).toHaveLength(1);
  } finally {
    await c.f.close();
  }
});
