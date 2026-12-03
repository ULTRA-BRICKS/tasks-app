import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { fixture } from './helpers.mjs';
import { canonical, digest } from '../../packages/imports/linear-source.mjs';
import { originMaintenance } from '../../packages/server/modules/linear-origin/service.mjs';
import { mappedOriginUrls } from '../../packages/server/modules/linear-origin/graph.mjs';

const OLD = 'https://tasks-ultrabricks.vercel.app';
const NEW = 'https://tasks.glide.vc';
const secret = 'origin-maintenance-synthetic-signing-key';
const org = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sourceId = '11111111-1111-4111-8111-111111111111';
const oldTarget = '22222222-2222-4222-8222-222222222222';
const original = { organizationId: org, sourceId, targetId: oldTarget, code: 'UB-7' };
const business =
  '## Business\n\nKeep **bold**, image ![proof](https://uploads.linear.app/proof.png), and new work.';
function notice(identity = original) {
  const hash = createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'tasks-linear-migration',
        1,
        OLD,
        identity.organizationId,
        identity.sourceId,
        identity.targetId,
        identity.code,
      ]),
    )
    .digest('hex');
  const url = OLD + '/tasks/' + identity.code;
  return (
    '> **Managed in Tasks-app** — [' +
    identity.code +
    '](' +
    url +
    ')\n>\n> Continue work in Tasks-app. [Migration record](' +
    url +
    '#tasks-linear-migration-v1.' +
    [identity.organizationId, identity.sourceId, identity.targetId, identity.code, hash].join('.') +
    ')\n\n---\n\n' +
    business
  );
}
async function setup() {
  const f = await fixture({ APP_URL: NEW, LINEAR_WEBHOOK_SECRET: secret });
  f.env.LINEAR_SYNC_WORKSPACE_ID = f.init.workspace_id;
  const created = await f.create({ title: 'Preserve user title', description: '', priority: 3 });
  expect(created.status).toBe(201);
  const row = { ...created.data, description: notice() };
  const actor = await f.db.transaction(async (tx) => ({
    ...(await tx.one(
      'SELECT u.id,m.role FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.workspace_id=?',
      [f.init.workspace_id],
    )),
    workspace_id: f.init.workspace_id,
    scopes: ['read', 'write', 'admin'],
  }));
  const importId = crypto.randomUUID();
  await f.db.transaction(async (tx) => {
    // This is historical imported content, not a newly authored external image.
    await tx.exec('UPDATE issues SET description=? WHERE id=?', [row.description, row.id]);
    await tx.exec(
      'INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at) VALUES(?,?,?,?,?,?,?)',
      [
        importId,
        actor.workspace_id,
        org,
        'completed',
        canonical({ organization: { id: org } }),
        actor.id,
        new Date().toISOString(),
      ],
    );
    await tx.exec(
      'INSERT INTO linear_source_map(workspace_id,source_workspace_id,collection,source_id,target_id,payload_hash,import_id) VALUES(?,?,?,?,?,?,?)',
      [actor.workspace_id, org, 'issues', sourceId, row.id, digest({}), importId],
    );
    await tx.exec(
      "UPDATE module_settings SET enabled=1,config=? WHERE workspace_id=? AND module='slack'",
      [canonical({ notify: true }), actor.workspace_id],
    );
  });
  const input = {
    source_workspace_id: org,
    authority_sha256: 'a'.repeat(64),
    runtime_proof_sha256: 'b'.repeat(64),
    records: [{ table: 'issues', id: row.id }],
    original_identities: [original],
    asset_receipts: [],
  };
  const call = (request = input, a = actor) =>
    f.db.transaction((tx) => originMaintenance(tx, a, request, f.env), {
      readOnly: !request.plan_hash,
    });
  const read = () => f.db.transaction((tx) => tx.one('SELECT * FROM issues WHERE id=?', [row.id]));
  return { f, row, actor, input, call, read };
}
async function withFixture(fn) {
  const context = await setup();
  try {
    await fn(context);
  } finally {
    await context.f.close();
  }
}
test('preview is read-only and exact apply removes only verified native primary header, including deleted records', async () =>
  withFixture(async (c) => {
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET deleted_at=?,archived_at=? WHERE id=?', [
        '2026-11-12T00:00:00Z',
        '2026-11-10T00:00:00Z',
        c.row.id,
      ]),
    );
    const before = await c.read();
    const outboxBefore = await c.f.db.transaction((tx) =>
      tx.all("SELECT * FROM outbox WHERE status!='state' ORDER BY id"),
    );
    const preview = await c.call();
    expect(preview.applied).toBe(false);
    expect(preview.changes[0].after).toBe(business);
    expect(await c.read()).toEqual(before);
    const applied = await c.call({ ...c.input, plan_hash: preview.plan_hash });
    expect(applied.applied).toBe(true);
    const after = await c.read();
    expect(after).toEqual({
      ...before,
      description: business,
      version: before.version + 1,
      updated_at: after.updated_at,
    });
    expect(after.deleted_at).toBe(before.deleted_at);
    expect(after.archived_at).toBe(before.archived_at);
    expect(
      await c.f.db.transaction((tx) =>
        tx.all("SELECT * FROM outbox WHERE status!='state' ORDER BY id"),
      ),
    ).toEqual(outboxBefore);
    expect((await c.call({ ...c.input, plan_hash: preview.plan_hash })).unchanged).toBe(true);
  }));
test('HTTP/domain admin scope is mandatory even for an owner role', async () =>
  withFixture(async (c) => {
    await assert.rejects(c.call(c.input, { ...c.actor, scopes: ['read', 'write'] }), {
      code: 'INSUFFICIENT_SCOPE',
    });
  }));
test('cannot run against a different workspace, origin or source organization', async () =>
  withFixture(async (c) => {
    await assert.rejects(
      c.call({ ...c.input, source_workspace_id: crypto.randomUUID(), original_identities: [] }),
      { code: 'ORIGIN_SOURCE_MISMATCH' },
    );
    await assert.rejects(c.call(c.input, { ...c.actor, workspace_id: crypto.randomUUID() }), {
      code: 'ORIGIN_WORKSPACE_MISMATCH',
    });
    c.f.env.APP_URL = OLD;
    await assert.rejects(c.call(), { code: 'ORIGIN_RUNTIME_MISMATCH' });
  }));
test('concurrent text, version, metadata or mapping change invalidates preview before any writes', async () =>
  withFixture(async (c) => {
    const preview = await c.call();
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET title=? WHERE id=?', ['Newer title', c.row.id]),
    );
    await assert.rejects(c.call({ ...c.input, plan_hash: preview.plan_hash }), {
      code: 'ORIGIN_PLAN_CHANGED',
    });
    expect((await c.read()).description).toBe(notice());
    const next = await c.call();
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE linear_source_map SET payload_hash=? WHERE target_id=?', [
        'f'.repeat(64),
        c.row.id,
      ]),
    );
    await assert.rejects(c.call({ ...c.input, plan_hash: next.plan_hash }), {
      code: 'ORIGIN_PLAN_CHANGED',
    });
  }));
test('rejects tampered signatures and a valid banner belonging to another canonical container', async () =>
  withFixture(async (c) => {
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE id=?', [
        notice().replace(/UB-7\.[a-f0-9]{64}/, 'UB-7.' + '0'.repeat(64)),
        c.row.id,
      ]),
    );
    await assert.rejects(c.call(), { code: 'ORIGIN_TRANSFORM_REJECTED' });
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE id=?', [notice(), c.row.id]),
    );
    const created = await c.f.create({ description: '' });
    expect(created.status).toBe(201);
    const other = created.data;
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE id=?', [notice(), other.id]),
    );
    await assert.rejects(c.call({ ...c.input, records: [{ table: 'issues', id: other.id }] }), {
      code: 'ORIGIN_CONTAINER_MISMATCH',
    });
  }));
test('requires a paused local writer and no claimed Linear jobs', async () =>
  withFixture(async (c) => {
    await c.f.db.transaction((tx) =>
      tx.exec(
        "INSERT INTO module_settings(workspace_id,module,enabled,config) VALUES(?,'linear',1,?)",
        [c.actor.workspace_id, canonical({ enabled: true })],
      ),
    );
    await assert.rejects(c.call(), { code: 'ORIGIN_WRITER_ACTIVE' });
  }));
test('updates mapped URLs in comments and external resources in place with exact author/ID preservation', async () =>
  withFixture(async (c) => {
    const oldUrl = OLD + '/issues/' + oldTarget;
    const comment = (
      await c.f.request('POST', '/api/v1/issues/' + c.row.id + '/comments', {
        body: 'Original ' + oldUrl + '?proof=1#part',
      })
    ).data;
    const linkId = crypto.randomUUID();
    await c.f.db.transaction((tx) =>
      tx.exec(
        'INSERT INTO external_links(id,workspace_id,issue_id,provider,external_id,url,title) VALUES(?,?,?,?,?,?,?)',
        [linkId, c.actor.workspace_id, c.row.id, 'linear', 'old-resource', oldUrl, 'Keep caption'],
      ),
    );
    const before = await c.f.db.transaction(async (tx) => ({
      comment: await tx.one('SELECT * FROM comments WHERE id=?', [comment.id]),
      link: await tx.one('SELECT * FROM external_links WHERE id=?', [linkId]),
    }));
    const input = {
      ...c.input,
      records: [
        { table: 'comments', id: comment.id },
        { table: 'external_links', id: linkId },
      ],
    };
    const preview = await c.call(input);
    await c.call({ ...input, plan_hash: preview.plan_hash });
    const after = await c.f.db.transaction(async (tx) => ({
      comment: await tx.one('SELECT * FROM comments WHERE id=?', [comment.id]),
      link: await tx.one('SELECT * FROM external_links WHERE id=?', [linkId]),
    }));
    const url = NEW + '/tasks/source/linear/' + org + '/' + sourceId;
    expect(after.comment).toEqual({
      ...before.comment,
      body: 'Original ' + url + '?proof=1#part',
      version: before.comment.version + 1,
      updated_at: after.comment.updated_at,
    });
    expect(after.link).toEqual({ ...before.link, url });
  }));
test('request cannot nominate unrelated fields or arbitrary canonical replacements', async () =>
  withFixture(async (c) => {
    await assert.rejects(
      c.call({ ...c.input, records: [{ table: 'issues', id: c.row.id, field: 'title' }] }),
      { code: 'INVALID_ORIGIN_REQUEST' },
    );
    await assert.rejects(
      c.call({ ...c.input, businessUrlMap: { [OLD]: 'https://evil.example' } }),
      { code: 'INVALID_ORIGIN_REQUEST' },
    );
  }));

test('canonicalizes the verified retired application homepage without inventing an entity identity', async () =>
  withFixture(async (c) => {
    const body = 'Home ' + OLD + ' and HTTP://TASKS-ULTRABRICKS.VERCEL.APP/?view=all#saved.';
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE id=?', [body, c.row.id]),
    );
    const preview = await c.call();
    expect(preview.changes[0].after).toBe('Home ' + NEW + ' and ' + NEW + '/?view=all#saved.');
    expect((await c.read()).description).toBe(body);
  }));
test('a coincidental source UUID cannot authorize an old native issue URL', async () =>
  withFixture(async (c) => {
    const body = 'Unproven original target ' + OLD + '/issues/' + sourceId;
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE id=?', [body, c.row.id]),
    );
    await assert.rejects(c.call(), { code: 'ORIGIN_TRANSFORM_REJECTED' });
    expect((await c.read()).description).toBe(body);
  }));
test('a coincidental project source UUID cannot authorize an old native project URL', () => {
  const mapping = {
    collection: 'projects',
    source_workspace_id: org,
    source_id: sourceId,
    target_id: oldTarget,
  };
  const result = mappedOriginUrls([mapping], []);
  expect(result.urls[OLD + '/projects/' + sourceId]).toBeUndefined();
});

test('native maintenance rechecks current membership instead of trusting a stale owner role', async () =>
  withFixture(async (c) => {
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE memberships SET role=? WHERE workspace_id=? AND user_id=?', [
        'viewer',
        c.actor.workspace_id,
        c.actor.id,
      ]),
    );
    await assert.rejects(c.call(), { code: 'FORBIDDEN' });
    expect((await c.read()).description).toBe(notice());
  }));
test('inherited object-property names are not valid table selectors', async () =>
  withFixture(async (c) => {
    for (const table of ['constructor', '__proto__', 'toString'])
      await assert.rejects(c.call({ ...c.input, records: [{ table, id: c.row.id }] }), {
        code: 'INVALID_ORIGIN_REQUEST',
      });
  }));

for (const path of ['/tasks/' + oldTarget, '/issues/' + original.code]) {
  test('review verified native authority repairs alias ' + path, async () =>
    withFixture(async (c) => {
      const body = 'Copied ' + OLD + path + '?proof=1#part';
      await c.f.db.transaction((tx) =>
        tx.exec('UPDATE issues SET description=? WHERE id=?', [body, c.row.id]),
      );
      const before = await c.read();
      const preview = await c.call();
      const expected =
        'Copied ' + NEW + '/tasks/source/linear/' + org + '/' + sourceId + '?proof=1#part';
      expect(preview.changes[0].after).toBe(expected);
      expect(await c.read()).toEqual(before);
      await c.call({ ...c.input, plan_hash: preview.plan_hash });
      const after = await c.read();
      expect(after).toEqual({
        ...before,
        description: expected,
        version: before.version + 1,
        updated_at: after.updated_at,
      });
    }),
  );
}

test('review native authority aliases stay ambiguous when two sources claim the same old identity', () => {
  const other = { ...original, sourceId: '44444444-4444-4444-8444-444444444444' };
  const mappings = [original, other].map((row, index) => ({
    collection: 'issues',
    source_workspace_id: org,
    source_id: row.sourceId,
    target_id:
      index === 0 ? '55555555-5555-4555-8555-555555555555' : '66666666-6666-4666-8666-666666666666',
  }));
  const result = mappedOriginUrls(mappings, [original, other]);
  for (const path of ['/tasks/' + oldTarget, '/issues/' + original.code]) {
    expect(result.urls[OLD + path]).toBeUndefined();
    expect(result.ambiguous).toContain(OLD + path);
  }
});

for (const path of ['/tasks/' + sourceId, '/issues/UB-999']) {
  test('review unproven native authority alias stays refused: ' + path, async () =>
    withFixture(async (c) => {
      const body = 'Unknown ' + OLD + path;
      await c.f.db.transaction((tx) =>
        tx.exec('UPDATE issues SET description=? WHERE id=?', [body, c.row.id]),
      );
      await assert.rejects(c.call(), { code: 'ORIGIN_TRANSFORM_REJECTED' });
      expect((await c.read()).description).toBe(body);
    }),
  );
}

test('review exact webhook destination maintenance preserves comment attribution without activity or notifications', async () =>
  withFixture(async (c) => {
    const body = 'Webhook endpoint: ' + OLD + '/api/webhooks/linear\nKeep this explanation.';
    const comment = (
      await c.f.request('POST', '/api/v1/issues/' + c.row.id + '/comments', { body })
    ).data;
    const readRows = () =>
      c.f.db.transaction(async (tx) => ({
        comment: await tx.one('SELECT * FROM comments WHERE id=?', [comment.id]),
        issue: await tx.one('SELECT * FROM issues WHERE id=?', [c.row.id]),
        activity: await tx.all('SELECT * FROM activity WHERE issue_id=? ORDER BY id', [c.row.id]),
        notifications: await tx.all('SELECT * FROM notifications WHERE issue_id=? ORDER BY id', [
          c.row.id,
        ]),
        outbound: await tx.all("SELECT * FROM outbox WHERE status!='state' ORDER BY id"),
      }));
    const before = await readRows();
    const input = { ...c.input, records: [{ table: 'comments', id: comment.id }] };
    const preview = await c.call(input);
    const expected = 'Webhook endpoint: ' + NEW + '/api/webhooks/linear\nKeep this explanation.';
    expect(preview.changes[0].after).toBe(expected);
    expect(await readRows()).toEqual(before);
    await c.call({ ...input, plan_hash: preview.plan_hash });
    const after = await readRows();
    expect(after.comment).toEqual({
      ...before.comment,
      body: expected,
      version: before.comment.version + 1,
      updated_at: after.comment.updated_at,
    });
    expect(after.issue).toEqual(before.issue);
    expect(after.activity).toEqual(before.activity);
    expect(after.notifications).toEqual(before.notifications);
    expect(after.outbound).toEqual(before.outbound);
  }));

for (const path of [
  '/api/webhooks/linear/extra',
  '/api/webhooks/other?next=/api/webhooks/linear',
]) {
  test(
    'review unknown webhook API path cannot borrow exact endpoint authority: ' + path,
    async () =>
      withFixture(async (c) => {
        const body = 'Unrelated endpoint ' + OLD + path;
        await c.f.db.transaction((tx) =>
          tx.exec('UPDATE issues SET description=? WHERE id=?', [body, c.row.id]),
        );
        await assert.rejects(c.call(), { code: 'ORIGIN_TRANSFORM_REJECTED' });
        expect((await c.read()).description).toBe(body);
      }),
  );
}
