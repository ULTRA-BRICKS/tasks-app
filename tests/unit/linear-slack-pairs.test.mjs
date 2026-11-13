// Linear <-> Tasks Slack pairing, driven through the real domain paths: signed-source reconciliation
// (reconcileEntityJob), HTTP mutations and the transactional outbox. Only the Linear and Slack
// transports are substituted. Every mirrored change must yield exactly one Tasks Slack notification;
// the Linear echo of a Tasks-origin change must be a no-op (no notification, no Linear job).
import { test, expect } from 'bun:test';
import * as linearConsumer from '../../api/linear-consumer.mjs';
import { configured } from './linear-live-queue.test.mjs';
import { sourceFixture } from './linear-import-fixture.mjs';
import { enqueueSyncJob } from '../../packages/server/modules/linear-live/store.mjs';
import { reconcileEntityJob } from '../../packages/server/modules/linear-live/engine.mjs';
import { renderSlackNotification } from '../../packages/server/modules/integrations/slack-notifications.mjs';
import { targetId } from '../../packages/imports/linear-source.mjs';

const CANONICAL = 'https://tasks.glide.vc';
const EVENTS = "('created','updated','status','commented')";

function withDoneState() {
  const source = sourceFixture();
  source.ids.done = crypto.randomUUID();
  source.data.workflowStates.push({
    ...source.data.workflowStates[0],
    id: source.ids.done,
    name: 'Done',
    type: 'completed',
    position: 2,
  });
  source.manifest.counts.workflowStates = source.data.workflowStates.length;
  return source;
}
async function armed(source = withDoneState()) {
  const c = await configured(source, {
    APP_URL: CANONICAL,
    SLACK_CHANNEL_ID: 'C123',
    SLACK_BOT_TOKEN: 'test-token',
  });
  c.f.env.INTEGRATIONS_WORKSPACE_ID = c.actor.workspace_id;
  expect(
    (
      await c.f.request('PATCH', '/api/v1/integrations/slack', {
        team_id: c.f.init.team_id,
        notify: true,
        user_map: {},
      })
    ).status,
  ).toBe(200);
  return c;
}
const slackRows = (f) =>
  f.db.transaction((tx) =>
    tx.all(
      `SELECT id,event,payload FROM outbox WHERE provider='slack' AND event IN ${EVENTS} ORDER BY created_at,id`,
    ),
  );
const linearJobs = (f, status) =>
  f.db.transaction((tx) =>
    tx.all(
      `SELECT id,event,payload,status FROM outbox WHERE provider='linear'${status ? ' AND status=?' : ''} ORDER BY created_at,id`,
      status ? [status] : [],
    ),
  );
const future = () => new Date(Date.now() + 5000).toISOString();

/** Linear stand-in: one mutable record per collection and a log of accepted writes. */
function linear(source, records) {
  const writes = [];
  const fetcher = async (_url, options) => {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('SyncOrganization'))
      return Response.json({ data: { organization: { id: source.ids.org } } });
    for (const [one, record] of Object.entries(records)) {
      if (query.includes(`${one}Update`)) {
        writes.push({ one, input: variables.input });
        Object.assign(record, variables.input, { updatedAt: future() });
        return Response.json({ data: { [`${one}Update`]: { success: true, [one]: record } } });
      }
      if (query.includes(`SyncEntity($id:String!){${one}(`))
        return Response.json({ data: { [one]: record } });
    }
    throw Error('Unexpected Linear operation: ' + query.slice(0, 60));
  };
  return { fetcher, writes };
}
async function sourceJob(c, collection, sourceId, key) {
  return c.f.db.transaction((tx) =>
    enqueueSyncJob(
      tx,
      c.actor.workspace_id,
      { kind: 'entity', collection, sourceId, side: 'source' },
      key,
    ),
  );
}
async function reconcile(c, api, collection, sourceId, key) {
  const job = await sourceJob(c, collection, sourceId, key);
  return reconcileEntityJob(c.f.db, c.env, job.id, c.config.generation, { fetcher: api.fetcher });
}
const issueRecord = (c, id = c.source.ids.issue) => c.source.data.issues.find((r) => r.id === id);

test('history stays silent: imported records and pre-activation Linear changes publish nothing', async () => {
  const c = await armed();
  try {
    expect(await slackRows(c.f)).toHaveLength(0);
    const old = {
      ...issueRecord(c),
      title: 'Edited long before activation',
      updatedAt: '2024-03-01T00:00:00.000Z',
    };
    const api = linear(c.source, { issue: old });
    expect((await reconcile(c, api, 'issues', old.id, 'old-edit')).status).toBe('converged');
    const before = {
      ...issueRecord(c),
      id: crypto.randomUUID(),
      number: 40,
      identifier: 'SRC-40',
      title: 'Created long before activation',
      createdAt: '2024-03-01T00:00:00.000Z',
      updatedAt: '2024-03-01T00:00:00.000Z',
    };
    const created = linear(c.source, { issue: before });
    expect((await reconcile(c, created, 'issues', before.id, 'old-create')).status).toBe('created');
    expect(await slackRows(c.f)).toHaveLength(0);
  } finally {
    await c.f.close();
  }
});

test('Linear-origin issue creation yields exactly one Tasks notification with Linear attribution and the canonical link', async () => {
  const c = await armed();
  try {
    const created = {
      ...issueRecord(c),
      id: crypto.randomUUID(),
      number: 41,
      identifier: 'SRC-41',
      title: 'Created in Linear',
      description: 'Body from Linear',
      createdAt: future(),
      updatedAt: future(),
    };
    const api = linear(c.source, { issue: created });
    expect((await reconcile(c, api, 'issues', created.id, 'create-1')).status).toBe('created');
    const rows = await slackRows(c.f);
    expect(rows).toHaveLength(1);
    expect(rows[0].event).toBe('created');
    const data = JSON.parse(rows[0].payload);
    expect(data.key).toBe('SRC-41');
    expect(data.title).toBe('Created in Linear');
    // The synchronization actor is the configuring administrator, never the author.
    expect(data.actor).toBe('Source author');
    const text = JSON.stringify(renderSlackNotification(rows[0], c.f.env));
    expect(text).toContain(`${CANONICAL}/tasks/`);
    expect(text).not.toContain('vercel.app');
    expect(text).not.toContain('Owner');
    // The inbound create queues no outbound Linear job and a redelivery adds no notification.
    expect(await linearJobs(c.f, 'pending')).toHaveLength(0);
    expect((await reconcile(c, api, 'issues', created.id, 'create-redelivery')).status).toBe(
      'converged',
    );
    expect(await slackRows(c.f)).toHaveLength(1);
    expect(await linearJobs(c.f, 'pending')).toHaveLength(0);
  } finally {
    await c.f.close();
  }
});

test('Linear-origin field update yields exactly one notification and no replay on redelivery', async () => {
  const c = await armed();
  try {
    const remote = { ...issueRecord(c), title: 'Renamed in Linear', updatedAt: future() };
    const api = linear(c.source, { issue: remote });
    expect((await reconcile(c, api, 'issues', remote.id, 'update-1')).status).toBe('converged');
    const rows = await slackRows(c.f);
    expect(rows.map((row) => row.event)).toEqual(['updated']);
    expect(JSON.parse(rows[0].payload).title).toBe('Renamed in Linear');
    expect(await linearJobs(c.f, 'pending')).toHaveLength(0);
    expect((await reconcile(c, api, 'issues', remote.id, 'update-redelivery')).status).toBe(
      'converged',
    );
    expect(await slackRows(c.f)).toHaveLength(1);
  } finally {
    await c.f.close();
  }
});

test('Linear-origin status change yields exactly one status notification', async () => {
  const c = await armed();
  try {
    const remote = { ...issueRecord(c), state: { id: c.source.ids.done }, updatedAt: future() };
    const api = linear(c.source, { issue: remote });
    expect((await reconcile(c, api, 'issues', remote.id, 'status-1')).status).toBe('converged');
    const rows = await slackRows(c.f);
    expect(rows.map((row) => row.event)).toEqual(['status']);
    expect(JSON.parse(rows[0].payload).status.name).toBe('Done');
    expect(await linearJobs(c.f, 'pending')).toHaveLength(0);
  } finally {
    await c.f.close();
  }
});

test('Linear-origin comment yields exactly one notification attributed to its Linear author', async () => {
  const c = await armed();
  try {
    const comment = {
      ...c.source.data.comments[0],
      id: crypto.randomUUID(),
      body: 'Fresh comment from Linear',
      createdAt: future(),
      updatedAt: future(),
    };
    const api = linear(c.source, { issue: issueRecord(c), comment });
    expect((await reconcile(c, api, 'comments', comment.id, 'comment-1')).status).toBe('created');
    const rows = await slackRows(c.f);
    expect(rows.map((row) => row.event)).toEqual(['commented']);
    const data = JSON.parse(rows[0].payload);
    expect(data.body).toBe('Fresh comment from Linear');
    expect(data.actor).toBe('Source author');
    expect(data.key).toBe('SRC-7');
    expect(await linearJobs(c.f, 'pending')).toHaveLength(0);
    expect((await reconcile(c, api, 'comments', comment.id, 'comment-redelivery')).status).toBe(
      'converged',
    );
    expect(await slackRows(c.f)).toHaveLength(1);
  } finally {
    await c.f.close();
  }
});

test('Tasks-origin change yields one Tasks notification and one Linear change; the Linear echo is a no-op', async () => {
  const c = await armed();
  try {
    const sid = c.source.ids.issue,
      tid = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', sid);
    const remote = issueRecord(c);
    const api = linear(c.source, { issue: remote });
    expect(
      (
        await c.f.request('PATCH', `/api/v1/issues/${tid}`, {
          version: 1,
          title: 'Edited in Tasks',
        })
      ).status,
    ).toBe(200);
    const rows = await slackRows(c.f);
    expect(rows.map((row) => row.event)).toEqual(['updated']);
    const pending = await linearJobs(c.f, 'pending');
    expect(pending).toHaveLength(1);
    // Deliver the single outbound Linear change.
    expect(
      (await reconcileEntityJob(c.f.db, c.env, pending[0].id, c.config.generation, api)).status,
    ).toBe('converged');
    expect(api.writes).toHaveLength(1);
    expect(api.writes[0].input.title).toBe('Edited in Tasks');
    // The Linear webhook echoes the change: nothing differs, so nothing is written or announced.
    const activity = (await c.f.request('GET', `/api/v1/issues/${tid}`)).data;
    expect((await reconcile(c, api, 'issues', sid, 'echo-1')).status).toBe('converged');
    expect((await reconcile(c, api, 'issues', sid, 'echo-2')).status).toBe('converged');
    expect(await slackRows(c.f)).toHaveLength(1);
    expect(await linearJobs(c.f, 'pending')).toHaveLength(0);
    expect(api.writes).toHaveLength(1);
    expect((await c.f.request('GET', `/api/v1/issues/${tid}`)).data.version).toBe(activity.version);
  } finally {
    await c.f.close();
  }
});

test('Tasks-origin comment yields one Tasks notification and one outbound Linear job', async () => {
  const c = await armed();
  try {
    const sid = c.source.ids.issue,
      tid = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', sid);
    expect(
      (await c.f.request('POST', `/api/v1/issues/${tid}/comments`, { body: 'Native comment' }))
        .status,
    ).toBe(201);
    expect((await slackRows(c.f)).map((row) => row.event)).toEqual(['commented']);
    const pending = await linearJobs(c.f, 'pending');
    expect(pending).toHaveLength(1);
    expect(JSON.parse(pending[0].payload).collection).toBe('comments');
  } finally {
    await c.f.close();
  }
});

test('Tasks-origin creation yields one Tasks notification and one Linear create; the create echo adds nothing', async () => {
  const c = await armed();
  try {
    const team = targetId(c.actor.workspace_id, c.source.ids.org, 'teams', c.source.ids.team);
    const native = (
      await c.f.request('POST', '/api/v1/issues', {
        team_id: team,
        title: 'Created in Tasks',
        description: 'Native body',
      })
    ).data;
    expect((await slackRows(c.f)).map((row) => row.event)).toEqual(['created']);
    const pending = await linearJobs(c.f, 'pending');
    expect(pending).toHaveLength(1);
    let remote = null,
      creates = 0;
    const fetcher = async (_url, options) => {
      const { query } = JSON.parse(options.body);
      if (query.includes('SyncOrganization'))
        return Response.json({ data: { organization: { id: c.source.ids.org } } });
      if (query.includes('SyncFind'))
        return Response.json({ data: { issues: { nodes: remote ? [remote] : [] } } });
      if (query.includes('issueCreate')) {
        creates++;
        remote = {
          ...issueRecord(c),
          id: native.id,
          title: 'Created in Tasks',
          description: 'Native body',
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
      (await reconcileEntityJob(c.f.db, c.env, pending[0].id, c.config.generation, { fetcher }))
        .status,
    ).toBe('exported');
    expect(creates).toBe(1);
    expect((await reconcile(c, { fetcher }, 'issues', native.id, 'create-echo')).status).toBe(
      'converged',
    );
    expect(creates).toBe(1);
    expect(await slackRows(c.f)).toHaveLength(1);
    expect(await linearJobs(c.f, 'pending')).toHaveLength(0);
  } finally {
    await c.f.close();
  }
});

test('Linear queue callback wakes a committed Slack notification', async () => {
  const c = await armed();
  try {
    const remote = { ...issueRecord(c), title: 'Queue update', updatedAt: future() };
    const api = linear(c.source, { issue: remote });
    const job = await sourceJob(c, 'issues', remote.id, 'consumer-wake');
    const sent = [];
    const result = await linearConsumer.processLinearWithSlackWake(
      c.f.db,
      { ...c.env, INTEGRATIONS_WORKSPACE_ID: c.actor.workspace_id },
      { jobId: job.id, generation: c.config.generation },
      {
        fetcher: api.fetcher,
        send: async () => {},
        slackQueueSend: async (topic, message) => sent.push({ topic, message }),
      },
    );
    expect(result.status).toBe('converged');
    const rows = await slackRows(c.f);
    expect(rows).toHaveLength(1);
    expect(sent).toEqual([{ topic: 'tasks-slack-notifications', message: { jobId: rows[0].id } }]);
  } finally {
    await c.f.close();
  }
});

test('a failing Slack wake does not fail a finished Linear queue callback', async () => {
  const c = await armed();
  try {
    const remote = { ...issueRecord(c), title: 'Wake failure', updatedAt: future() };
    const api = linear(c.source, { issue: remote });
    const job = await sourceJob(c, 'issues', remote.id, 'consumer-wake-failure');
    const errors = [];
    const original = console.error;
    console.error = (entry) => errors.push(entry);
    let result;
    try {
      result = await linearConsumer.processLinearWithSlackWake(
        c.f.db,
        { ...c.env, INTEGRATIONS_WORKSPACE_ID: c.actor.workspace_id },
        { jobId: job.id, generation: c.config.generation },
        {
          fetcher: api.fetcher,
          send: async () => {},
          slackQueueSend: async () => {
            throw Error('queue down');
          },
        },
      );
    } finally {
      console.error = original;
    }
    expect(result.status).toBe('converged');
    expect(errors).toEqual([{ code: 'SLACK_QUEUE_UNAVAILABLE' }]);
    expect(await slackRows(c.f)).toHaveLength(1);
  } finally {
    await c.f.close();
  }
});

test('Linear callback preserves a separate Slack wake budget after its work deadline expires', async () => {
  const c = await armed();
  const originalNow = Date.now;
  try {
    const remote = { ...issueRecord(c), title: 'Slow completed callback', updatedAt: future() };
    const api = linear(c.source, { issue: remote });
    const job = await sourceJob(c, 'issues', remote.id, 'consumer-wake-budget');
    const deadline = Date.now() + 45000;
    let advanced = false;
    const db = {
      ...c.f.db,
      async transaction(fn, options) {
        const result = await c.f.db.transaction(fn, options);
        if (!advanced) {
          const completed = await c.f.db.transaction((tx) =>
            tx.one("SELECT id FROM outbox WHERE id=? AND status='done'", [job.id]),
          );
          if (completed) {
            advanced = true;
            Date.now = () => deadline + 1;
          }
        }
        return result;
      },
    };
    const sent = [];
    const result = await linearConsumer.processLinearWithSlackWake(
      db,
      { ...c.env, INTEGRATIONS_WORKSPACE_ID: c.actor.workspace_id },
      { jobId: job.id, generation: c.config.generation },
      {
        deadline,
        slackDeadline: deadline + 10000,
        fetcher: api.fetcher,
        send: async () => {},
        slackQueueSend: async (topic, message) => sent.push({ topic, message }),
      },
    );
    expect(advanced).toBe(true);
    expect(result.status).toBe('converged');
    const rows = await slackRows(c.f);
    expect(rows).toHaveLength(1);
    expect(sent).toEqual([{ topic: 'tasks-slack-notifications', message: { jobId: rows[0].id } }]);
  } finally {
    Date.now = originalNow;
    await c.f.close();
  }
});
