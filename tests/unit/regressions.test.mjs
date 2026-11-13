import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';
import { id, now, hmac } from '../../packages/server/core/crypto.mjs';
import { runWorker } from '../../packages/server/modules/integrations/service.mjs';
import { CURRENT_SCHEMA_VERSION, migrate } from '../../packages/db/index.mjs';
test('token issuance rejects write-only tokens that cannot pass the read boundary', async () => {
  const f = await fixture();
  try {
    const r = await f.request('POST', '/api/v1/tokens', { name: 'bad scopes', scopes: ['write'] });
    assert.equal(r.status, 422);
    assert.equal(r.data.error.code, 'READ_SCOPE_REQUIRED');
  } finally {
    await f.close();
  }
});
test('numbered migrations include avatar metadata and reject an unknown newer schema', async () => {
  const f = await fixture();
  try {
    const current = await migrate(f.db);
    assert.equal(current.version, CURRENT_SCHEMA_VERSION);
    assert.equal(current.applied, false);
    await f.db.transaction((tx) =>
      tx.all('SELECT hash,user_id,expires_at,used_at FROM password_reset_tokens'),
    );
    await f.db.transaction((tx) => tx.all('SELECT id,status,payload FROM account_email_jobs'));
    // Exercise the migrated column directly on both supported database dialects.
    const row = await f.db.transaction((tx) => tx.one('SELECT avatar_url FROM users LIMIT 1'));
    assert(row && Object.hasOwn(row, 'avatar_url'));
    await f.db.transaction((tx) =>
      tx.exec('INSERT INTO schema_migrations(version,applied_at) VALUES(?,?)', [999, now()]),
    );
    await assert.rejects(() => migrate(f.db), /newer than this application/);
  } finally {
    await f.close();
  }
});
test('an early GitHub webhook echo of our export links the original instead of importing a duplicate', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/tickets',
    GITHUB_WEBHOOK_SECRET: 'unit-webhook-secret',
  });
  f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
  try {
    const issue = (await f.create({ title: 'Original local issue' })).data,
      outboxId = id();
    await f.db.transaction((tx) =>
      tx.exec(
        "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'github','export',?,'processing',1,?,?)",
        [
          outboxId,
          f.init.workspace_id,
          JSON.stringify({ issue_id: issue.id, key: issue.key, title: issue.title }),
          new Date(Date.now() + 3600000).toISOString(),
          now(),
        ],
      ),
    );
    const raw = JSON.stringify({
      action: 'opened',
      repository: { id: 7, full_name: 'example/tickets' },
      issue: {
        number: 42,
        title: '[TKT-1] Original local issue',
        body: `<!-- tickets-outbox:${outboxId} -->`,
        html_url: 'https://github.com/example/tickets/issues/42',
      },
    });
    const receipt = await f.request('POST', '/api/webhooks/github', raw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-github-event': 'issues',
        'x-github-delivery': 'early-export-echo',
        'x-hub-signature-256': 'sha256=' + hmac('unit-webhook-secret', raw),
      },
    });
    assert.equal(receipt.status, 202);
    const result = await runWorker(f.db, f.env);
    assert.equal(result.failed, 0);
    const rows = (await f.request('GET', '/api/v1/issues')).data.data;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, issue.id);
    const link = await f.db.transaction((tx) =>
      tx.one('SELECT issue_id FROM external_links LIMIT 1'),
    );
    assert.equal(link.issue_id, issue.id);
  } finally {
    await f.close();
  }
});
test('the echo of an exported issue whose repository differs only in letter case imports nothing', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/tickets',
    GITHUB_WEBHOOK_SECRET: 'unit-webhook-secret',
  });
  f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
  try {
    const issue = (await f.create({ title: 'Exported issue' })).data,
      outboxId = id();
    await f.db.transaction(async (tx) => {
      await tx.exec(
        "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'github','export',?,'done',1,?,?)",
        [
          outboxId,
          f.init.workspace_id,
          JSON.stringify({ issue_id: issue.id, key: issue.key, title: issue.title }),
          now(),
          now(),
        ],
      );
      await tx.exec(
        "INSERT INTO external_links(id,workspace_id,issue_id,provider,external_id,url,title) VALUES(?,?,?,'github',?,?,?)",
        [
          id(),
          f.init.workspace_id,
          issue.id,
          'issue:example/tickets:42',
          'https://github.com/example/tickets/issues/42',
          '#42',
        ],
      );
    });
    const raw = JSON.stringify({
      action: 'opened',
      repository: { id: 7, full_name: 'Example/Tickets' },
      issue: {
        number: 42,
        title: '[TKT-1] Exported issue',
        body: `<!-- tickets-outbox:${outboxId} -->`,
        html_url: 'https://github.com/Example/Tickets/issues/42',
      },
    });
    const receipt = await f.request('POST', '/api/webhooks/github', raw, {
      raw: true,
      anonymous: true,
      headers: {
        'x-github-event': 'issues',
        'x-github-delivery': 'case-export-echo',
        'x-hub-signature-256': 'sha256=' + hmac('unit-webhook-secret', raw),
      },
    });
    assert.equal(receipt.status, 202);
    assert.equal((await runWorker(f.db, f.env)).failed, 0);
    const rows = (await f.request('GET', '/api/v1/issues')).data.data;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, issue.id);
  } finally {
    await f.close();
  }
});
async function exportEcho(f, status, existingLink) {
  const issue = (await f.create({ title: 'Re-exported issue' })).data,
    outboxId = id();
  await f.db.transaction(async (tx) => {
    await tx.exec(
      "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'github','export',?,?,1,?,?)",
      [
        outboxId,
        f.init.workspace_id,
        JSON.stringify({ issue_id: issue.id, key: issue.key, title: issue.title }),
        status,
        new Date(Date.now() + 3600000).toISOString(),
        now(),
      ],
    );
    if (existingLink)
      await tx.exec(
        "INSERT INTO external_links(id,workspace_id,issue_id,provider,external_id,url,title) VALUES(?,?,?,'github','issue:example/tickets:42',?,'#42')",
        [id(), f.init.workspace_id, issue.id, 'https://github.com/example/tickets/issues/42'],
      );
  });
  const raw = JSON.stringify({
    action: 'opened',
    repository: { id: 7, full_name: 'example/tickets' },
    issue: {
      number: 43,
      title: '[TKT-1] Re-exported issue',
      body: `<!-- tickets-outbox:${outboxId} -->`,
      html_url: 'https://github.com/example/tickets/issues/43',
    },
  });
  const receipt = await f.request('POST', '/api/webhooks/github', raw, {
    raw: true,
    anonymous: true,
    headers: {
      'x-github-event': 'issues',
      'x-github-delivery': `echo-${status}`,
      'x-hub-signature-256': 'sha256=' + hmac('unit-webhook-secret', raw),
    },
  });
  assert.equal(receipt.status, 202);
  assert.equal((await runWorker(f.db, f.env)).failed, 0);
  return { issue, rows: (await f.request('GET', '/api/v1/issues')).data.data };
}
test('the early echo of a re-export of an already linked task links the original, not a duplicate', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/tickets',
    GITHUB_WEBHOOK_SECRET: 'unit-webhook-secret',
  });
  f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
  try {
    const { issue, rows } = await exportEcho(f, 'processing', true);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, issue.id);
  } finally {
    await f.close();
  }
});
test('the marker of a finished export copied into another issue imports that issue instead of linking', async () => {
  const f = await fixture({
    GITHUB_REPOSITORY: 'example/tickets',
    GITHUB_WEBHOOK_SECRET: 'unit-webhook-secret',
  });
  f.env.INTEGRATIONS_WORKSPACE_ID = f.init.workspace_id;
  try {
    const { rows } = await exportEcho(f, 'done', true);
    assert.equal(rows.length, 2);
  } finally {
    await f.close();
  }
});
test('Slack outgoing selection leaves an unconfigured workspace entirely untouched', async () => {
  const f = await fixture({
    SLACK_BOT_TOKEN: 'unit-only-token',
    SLACK_CHANNEL_ID: 'C1',
    INTEGRATIONS_WORKSPACE_ID: 'different-workspace',
  });
  try {
    await f.db.transaction((tx) =>
      tx.exec(
        "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'slack','created',?,'pending',0,?,?)",
        [
          id(),
          f.init.workspace_id,
          JSON.stringify({ issue_id: id(), key: 'TKT-1', title: 'Private title' }),
          now(),
          now(),
        ],
      ),
    );
    const before = await f.db.transaction((tx) => tx.all('SELECT * FROM outbox ORDER BY id'));
    let called = false;
    const result = await runWorker(f.db, f.env, {
      fetcher: async () => {
        called = true;
        throw new Error('Unexpected external delivery');
      },
    });
    assert.equal(called, false);
    assert.equal(result.failed, 0);
    assert.equal(result.processed, 0);
    assert.deepEqual(
      await f.db.transaction((tx) => tx.all('SELECT * FROM outbox ORDER BY id')),
      before,
    );
  } finally {
    await f.close();
  }
});

test('GitHub export rejects a foreign workspace before using deployment credentials', async () => {
  const f = await fixture({
    GITHUB_TOKEN: 'unit-only-configured-token',
    GITHUB_REPOSITORY: 'synthetic/configured-repository',
    INTEGRATIONS_WORKSPACE_ID: id(),
  });
  const jobId = id();
  try {
    await f.db.transaction((tx) =>
      tx.exec(
        "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'github','export',?,'pending',0,?,?)",
        [
          jobId,
          f.init.workspace_id,
          JSON.stringify({
            issue_id: id(),
            key: 'TKT-1',
            title: 'Private title from another workspace',
            description: 'Private description from another workspace',
          }),
          now(),
          now(),
        ],
      ),
    );
    let calls = 0;
    const result = await runWorker(f.db, f.env, {
      fetcher: async () => {
        calls++;
        throw new Error('Unexpected external delivery');
      },
    });
    assert.equal(
      calls,
      0,
      'foreign workspace data must never reach the configured GitHub transport',
    );
    assert.equal(result.processed, 0);
    assert.equal(result.failed, 1);
    const row = await f.db.transaction((tx) =>
      tx.one('SELECT workspace_id,status,attempts,last_error FROM outbox WHERE id=?', [jobId]),
    );
    assert.deepEqual(row, {
      workspace_id: f.init.workspace_id,
      status: 'pending',
      attempts: 1,
      last_error: 'WORKSPACE_NOT_CONFIGURED',
    });
  } finally {
    await f.close();
  }
});
