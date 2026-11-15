import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';
import { runOriginMaintenance } from '../../scripts/maintain-linear-origin.mjs';
import { canonical, digest } from '../../packages/imports/linear-source.mjs';

async function setup() {
  const f = await fixture({
    APP_URL: 'https://tasks.glide.vc',
    LINEAR_WEBHOOK_SECRET: 'test-only-origin-operator-signing-key',
  });
  f.env.LINEAR_SYNC_WORKSPACE_ID = f.init.workspace_id;
  const org = crypto.randomUUID(),
    source = crypto.randomUUID(),
    runId = crypto.randomUUID();
  const owner = await f.db.transaction((tx) =>
    tx.one('SELECT user_id FROM memberships WHERE workspace_id=? AND role=?', [
      f.init.workspace_id,
      'owner',
    ]),
  );
  const issue = (
    await f.create({
      description: 'Keep evidence https://tasks-ultrabricks.vercel.app/issues/' + source,
    })
  ).data;
  await f.db.transaction(async (tx) => {
    await tx.exec(
      'INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at) VALUES(?,?,?,?,?,?,?)',
      [runId, f.init.workspace_id, org, 'completed', '{}', owner.user_id, new Date().toISOString()],
    );
    await tx.exec(
      'INSERT INTO linear_source_map(workspace_id,source_workspace_id,collection,source_id,target_id,payload_hash,import_id) VALUES(?,?,?,?,?,?,?)',
      [f.init.workspace_id, org, 'issues', source, issue.id, digest({}), runId],
    );
  });
  const input = {
    source_workspace_id: org,
    authority_sha256: 'a'.repeat(64),
    runtime_proof_sha256: 'b'.repeat(64),
    records: [{ table: 'issues', id: issue.id }],
    original_identities: [
      { organizationId: org, sourceId: source, targetId: source, code: 'UB-7' },
    ],
  };
  const args = [
    '--postgres-env',
    'ORIGIN_TEST_DB',
    '--workspace',
    f.init.workspace_id,
    '--actor',
    owner.user_id,
    '--input',
    '/tmp/origin-test-request.json',
  ];
  const transactions = [];
  const options = {
    env: { ...f.env, ORIGIN_TEST_DB: 'postgresql://operator@localhost/synthetic' },
    readInput: async () => canonical(input),
    openDatabase: async (config) => {
      expect(config).toEqual({
        url: 'postgresql://operator@localhost/synthetic',
        production: true,
      });
      return {
        transaction: (fn, settings) => {
          transactions.push(settings);
          return f.db.transaction(fn, settings);
        },
        close: async () => {},
      };
    },
  };
  return { f, input, args, options, transactions, issue, owner, org, source };
}
async function using(fn) {
  const c = await setup();
  try {
    await fn(c);
  } finally {
    await c.f.close();
  }
}
test('native operator previews read-only and applies the same hash through verified existing membership without token issuance', async () =>
  using(async (c) => {
    const beforeTokens = await c.f.db.transaction((tx) =>
      tx.all('SELECT * FROM api_tokens ORDER BY id'),
    );
    const preview = await runOriginMaintenance(c.args, c.options);
    expect(preview.applied).toBe(false);
    expect(c.transactions[0]).toEqual({ readOnly: true });
    const applied = await runOriginMaintenance(
      [...c.args, '--apply-plan', preview.plan_hash],
      c.options,
    );
    expect(applied.applied).toBe(true);
    expect(c.transactions[1]).toEqual({ readOnly: false });
    const row = await c.f.db.transaction((tx) =>
      tx.one('SELECT description,version FROM issues WHERE id=?', [c.issue.id]),
    );
    expect(row.description).toBe(
      'Keep evidence https://tasks.glide.vc/tasks/source/linear/' + c.org + '/' + c.source,
    );
    expect(row.version).toBe(c.issue.version + 1);
    expect(
      await c.f.db.transaction((tx) => tx.all('SELECT * FROM api_tokens ORDER BY id')),
    ).toEqual(beforeTokens);
  }));
test('native operator rejects an actor without actual workspace membership', async () =>
  using(async (c) => {
    const args = [...c.args];
    args[5] = crypto.randomUUID();
    await assert.rejects(runOriginMaintenance(args, c.options), {
      code: 'FORBIDDEN',
    });
  }));
test('native operator cannot grant workspace admin capabilities to a viewer membership', async () =>
  using(async (c) => {
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE memberships SET role=? WHERE workspace_id=? AND user_id=?', [
        'viewer',
        c.f.init.workspace_id,
        c.owner.user_id,
      ]),
    );
    await assert.rejects(runOriginMaintenance(c.args, c.options), {
      code: 'FORBIDDEN',
    });
  }));
test('apply mode cannot be hidden in an input file or supplied without an exact preview hash', async () =>
  using(async (c) => {
    await assert.rejects(
      runOriginMaintenance(c.args, {
        ...c.options,
        readInput: async () => canonical({ ...c.input, plan_hash: 'a'.repeat(64) }),
      }),
      { message: /explicit --apply-plan/ },
    );
    await assert.rejects(runOriginMaintenance([...c.args, '--apply-plan', 'anything'], c.options), {
      message: /Usage:/,
    });
    await assert.rejects(
      runOriginMaintenance([...c.args, '--apply-plan', '0'.repeat(64)], c.options),
      { code: 'ORIGIN_PLAN_CHANGED' },
    );
  }));
