import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';
import { runWorker } from '../../packages/server/modules/integrations/service.mjs';
import {
  runSlackDelivery,
  recoverSlackNotifications,
} from '../../packages/server/modules/integrations/slack-delivery.mjs';

const receipt = () => Response.json({ ok: true, channel: 'C123', ts: '1234567890.123456' });
const jobs = (f) =>
  f.db.transaction((tx) =>
    tx.all(
      "SELECT * FROM outbox WHERE provider='slack' AND status NOT IN ('state','lease') ORDER BY id",
    ),
  );
async function setup() {
  const f = await fixture({ SLACK_BOT_TOKEN: 'test-token', SLACK_CHANNEL_ID: 'C123' });
  f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
  assert.equal(
    (
      await f.request('PATCH', '/api/v1/integrations/slack', {
        team_id: f.init.team_id,
        notify: true,
        user_map: {},
      })
    ).status,
    200,
  );
  return f;
}

test('Postgres queue recovery retains pending Slack jobs without publishing a Vercel wake', async () => {
  const f = await setup();
  try {
    f.env.LINEAR_QUEUE_DRIVER = 'postgres';
    await f.create();
    let publications = 0;
    const result = await recoverSlackNotifications(f.db, f.env, {
      fetcher: async () => new Response(null, { status: 429, headers: { 'retry-after': '60' } }),
      send: async () => {
        publications++;
        throw Error('Postgres worker owns polling');
      },
    });
    assert.equal(publications, 0);
    assert.equal(result.processed, 0);
    assert.deepEqual(result.continuation, { sent: 0, pending: 1 });
    const [job] = await jobs(f);
    assert.equal(job.status, 'pending');
    assert.equal(job.attempts, 0);
    assert.equal(job.last_error, 'SLACK_RATE_LIMITED');
  } finally {
    await f.close();
  }
});

test('GitHub failure backoff uses the worker clock and cannot spend retries in the same tick', async () => {
  const f = await fixture({ GITHUB_REPOSITORY: 'example/demo', GITHUB_TOKEN: 'synthetic' });
  try {
    f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
    const issue = (await f.create()).data;
    assert(
      (await f.request('POST', '/api/v1/issues/' + issue.id + '/export/github', {})).status < 300,
    );
    const time = Date.now() + 240000;
    let calls = 0;
    const result = await runWorker(f.db, f.env, {
      clock: () => time,
      fetcher: async () => {
        calls++;
        return Response.json({}, { status: 503 });
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, { processed: 0, failed: 1 });
    const row = await f.db.transaction((tx) =>
      tx.one("SELECT status,attempts,next_attempt_at FROM outbox WHERE provider='github'"),
    );
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1);
    assert.equal(Date.parse(row.next_attempt_at), time + 30000);
  } finally {
    await f.close();
  }
});

for (const provider of ['github', 'slack']) {
  test(
    provider +
      ' defers a committed claim without an attempt when the POST budget expires before sending',
    async () => {
      const f = await setup();
      try {
        if (provider === 'github') {
          Object.assign(f.env, { GITHUB_REPOSITORY: 'example/demo', GITHUB_TOKEN: 'synthetic' });
          assert.equal(
            (await f.request('PATCH', '/api/v1/integrations/slack', { notify: false })).status,
            200,
          );
        }
        const issue = (await f.create()).data;
        if (provider === 'github')
          assert(
            (await f.request('POST', '/api/v1/issues/' + issue.id + '/export/github', {})).status <
              300,
          );
        const job = await f.db.transaction((tx) =>
          tx.one("SELECT id FROM outbox WHERE provider=? AND status='pending'", [provider]),
        );
        let time = Date.now() + 1000,
          observedClaim,
          calls = 0;
        const deadline = time + 15000;
        const db = {
          ...f.db,
          transaction: async (fn, options) => {
            const result = await f.db.transaction(fn, options);
            if (!observedClaim && result?.id === job.id && result?.lease) {
              observedClaim = await f.db.transaction((tx) =>
                tx.one('SELECT status,attempts FROM outbox WHERE id=?', [job.id]),
              );
              time = deadline - 2500;
            }
            return result;
          },
        };
        const runner = provider === 'slack' ? runSlackDelivery : runWorker;
        const result = await runner(db, f.env, {
          clock: () => time,
          deadline,
          fetcher: async () => {
            calls++;
            return receipt();
          },
        });
        assert.deepEqual(observedClaim, { status: 'processing', attempts: 1 });
        assert.equal(calls, 0);
        assert.deepEqual(result, { processed: 0, failed: 0 });
        const after = await f.db.transaction((tx) =>
          tx.one('SELECT status,attempts FROM outbox WHERE id=?', [job.id]),
        );
        assert.deepEqual(after, { status: 'pending', attempts: 0 });
      } finally {
        await f.close();
      }
    },
  );
}
