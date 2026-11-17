import assert from 'node:assert/strict';
import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { fixture as migratedFixture } from './helpers.mjs';
import { canonical, digest, targetId, collections } from '../../packages/imports/linear-source.mjs';
import { requirePermission, AppError } from '../../packages/server/core/errors.mjs';
import { assertModule } from '../../packages/server/core/modules.mjs';
import { insertSourceRows } from '../../packages/server/modules/linear-import/rows.mjs';
import {
  handoffResources,
  verifyCurrentResources,
} from '../../scripts/lib/linear-resource-handoff.mjs';

const workspace = 'bcf5e8a9-74ca-4552-af51-6a94220fe09b';
const organization = 'b16c196e-0f55-4143-94b1-20565df6a468';
const oldWorkspace = 'a5af9d58-47ce-4a80-9579-17c5c79f5f4c';
const viewer = 'a86fc7e7-d6e5-45b2-a516-68242026551c';
const uuid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const stamp = '2026-11-13T20:00:00.000Z';
const actor = { id: uuid(1), workspace_id: workspace, scopes: ['admin'], role: 'owner' };
const schemas = [
  'CREATE TABLE memberships(workspace_id TEXT,user_id TEXT,role TEXT)',
  'CREATE TABLE module_settings(workspace_id TEXT,module TEXT,enabled INTEGER,config TEXT)',
  'CREATE TABLE linear_imports(id TEXT PRIMARY KEY,workspace_id TEXT,source_workspace_id TEXT,status TEXT,manifest TEXT,plan_hash TEXT,result TEXT,created_by TEXT,created_at TEXT,completed_at TEXT)',
  'CREATE TABLE linear_import_records(workspace_id TEXT,import_id TEXT,collection TEXT,source_id TEXT,payload TEXT,payload_hash TEXT,PRIMARY KEY(import_id,collection,source_id))',
  'CREATE TABLE linear_source_map(workspace_id TEXT,source_workspace_id TEXT,collection TEXT,source_id TEXT,target_id TEXT,payload_hash TEXT,import_id TEXT,PRIMARY KEY(workspace_id,source_workspace_id,collection,source_id))',
  'CREATE TABLE issues(id TEXT PRIMARY KEY,workspace_id TEXT,key TEXT,version INTEGER,created_at TEXT,updated_at TEXT,title TEXT,description TEXT,deleted_at TEXT,archived_at TEXT)',
  'CREATE TABLE external_links(id TEXT PRIMARY KEY,workspace_id TEXT,issue_id TEXT,provider TEXT,external_id TEXT,url TEXT,title TEXT,UNIQUE(workspace_id,provider,external_id,issue_id))',
  'CREATE TABLE outbox(id TEXT PRIMARY KEY,workspace_id TEXT,provider TEXT,event TEXT,status TEXT,payload TEXT)',
];
function fixture() {
  const db = new Database(':memory:');
  for (const sql of schemas) db.run(sql);
  const put = (table, row) => {
    const keys = Object.keys(row);
    db.query(
      'INSERT INTO ' +
        table +
        '(' +
        keys.join(',') +
        ') VALUES(' +
        keys.map(() => '?').join(',') +
        ')',
    ).run(...Object.values(row));
  };
  const tx = {
    dialect: 'sqlite',
    lock: async () => {},
    one: async (sql, args = []) => db.query(sql).get(...args),
    all: async (sql, args = []) => db.query(sql).all(...args),
    exec: async (sql, args = []) => db.query(sql).run(...args),
  };
  put('memberships', { workspace_id: workspace, user_id: actor.id, role: 'owner' });
  put('linear_imports', {
    id: uuid(2),
    workspace_id: workspace,
    source_workspace_id: organization,
    status: 'completed',
    manifest: '{}',
    plan_hash: null,
    result: '{}',
    created_by: actor.id,
    created_at: stamp,
    completed_at: stamp,
  });
  const parent = {
    id: uuid(3),
    workspace_id: workspace,
    key: 'GL-901',
    version: 9,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: stamp,
    title: 'Native authority',
    description: 'Keep newer native business body and images.',
    deleted_at: null,
    archived_at: null,
  };
  put('issues', parent);
  const oldSource = {
    id: uuid(4),
    title: 'Tasks GL-23',
    subtitle: null,
    url: 'https://tasks-ultrabricks.vercel.app/issues/' + uuid(5),
    metadata: {
      tasksId: uuid(5),
      tasksKey: 'GL-23',
      direction: 'tasks-to-linear',
      tasksVersion: 2,
      tasksCreatedAt: '2026-09-01T00:00:00.000Z',
      tasksWorkspace: oldWorkspace,
    },
    source: null,
    sourceType: 'unknown',
    groupBySource: false,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    archivedAt: null,
    creator: { id: viewer },
    issue: { id: uuid(6) },
    bodyData: null,
    externalUserCreator: null,
    originalIssue: null,
  };
  const newSource = {
    ...structuredClone(oldSource),
    id: uuid(7),
    title: 'Open task in Tasks-app',
    url: 'https://tasks.glide.vc/tasks/source/linear/' + organization + '/' + oldSource.issue.id,
    createdAt: stamp,
    updatedAt: stamp,
    metadata: {
      tasksId: parent.id,
      tasksKey: parent.key,
      direction: 'tasks-to-linear',
      tasksVersion: parent.version,
      tasksCreatedAt: parent.created_at,
      tasksWorkspace: workspace,
    },
  };
  const native = {
    id: uuid(8),
    workspace_id: workspace,
    issue_id: parent.id,
    provider: 'linear_attachment',
    external_id: oldSource.id,
    url: newSource.url,
    title: oldSource.title,
  };
  put('external_links', native);
  const oldMap = {
    workspace_id: workspace,
    source_workspace_id: organization,
    collection: 'attachments',
    source_id: oldSource.id,
    target_id: native.id,
    payload_hash: digest(oldSource),
    import_id: uuid(2),
  };
  const issueMap = {
    workspace_id: workspace,
    source_workspace_id: organization,
    collection: 'issues',
    source_id: oldSource.issue.id,
    target_id: parent.id,
    payload_hash: digest({ id: oldSource.issue.id }),
    import_id: uuid(2),
  };
  put('linear_source_map', oldMap);
  put('linear_source_map', issueMap);
  put('linear_import_records', {
    workspace_id: workspace,
    import_id: uuid(2),
    collection: 'attachments',
    source_id: oldSource.id,
    payload: canonical(oldSource),
    payload_hash: digest(oldSource),
  });
  const input = {
    format: 'ub132-resource-handoff-v1',
    source_workspace_id: organization,
    authority_sha256: 'a'.repeat(64),
    runtime_proof_sha256: 'b'.repeat(64),
    handoffs: [
      {
        oldSource,
        newSource,
        nativeBefore: native,
        parentBefore: parent,
        sourceMapBefore: oldMap,
        issueMapBefore: issueMap,
        originalAuthority: {
          organizationId: organization,
          sourceId: oldSource.issue.id,
          targetId: uuid(5),
          code: 'GL-23',
          workspaceId: oldWorkspace,
        },
        providerReceiptSha256: 'c'.repeat(64),
      },
    ],
  };
  const provider = {
    viewer: { id: viewer, admin: true, active: true, organization: { id: organization } },
    attachments: { nodes: [structuredClone(newSource)], pageInfo: { hasNextPage: false } },
  };
  const providerCalls = [];
  const published = {
    canonical,
    digest,
    targetId,
    collections,
    requirePermission,
    assertModule,
    insertSourceRows,
    AppError,
    requestLinear: async (_env, query, variables) => {
      providerCalls.push({ query, variables: structuredClone(variables) });
      return provider;
    },
  };
  const run = async (selected = input, selectedActor = actor) => {
    db.run('BEGIN');
    try {
      const result = await handoffResources(tx, selectedActor, selected, published);
      db.run('COMMIT');
      return result;
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    }
  };
  const verify = () =>
    verifyCurrentResources(input, published, { LINEAR_API_TOKEN: 'fixture-credential' });
  return {
    db,
    tx,
    input,
    published,
    provider,
    providerCalls,
    run,
    verify,
    put,
    oldSource,
    newSource,
    native,
    parent,
    oldMap,
    issueMap,
  };
}
const principalError = 'Current provider principal, active administrator or organization differs';
const proofError = 'Fresh provider readback for this exact input object is required';
function assertProviderQuery(f) {
  expect(f.providerCalls).toHaveLength(1);
  const call = f.providerCalls[0];
  expect(call.query).toContain('viewer{id admin active organization{id}}');
  expect(call.query).toContain('includeArchived:true,first:41');
  expect(call.variables).toEqual({ ids: [f.oldSource.id, f.newSource.id] });
}
async function refuses(promise, message) {
  await assert.rejects(promise, { message });
}
async function preview(f) {
  await f.verify();
  assertProviderQuery(f);
  return f.run();
}
test('Resource preview is read-only and apply preserves native IDs, business fields and historical source rows', async () => {
  const f = fixture();
  const before = f.db.query('SELECT * FROM issues').all();
  const plan = await preview(f);
  expect(plan.applied).toBe(false);
  expect(f.db.query('SELECT * FROM external_links').get()).toEqual(f.native);
  expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
  f.input.plan_hash = plan.plan_hash;
  const result = await f.run();
  expect(result.applied).toBe(true);
  expect(f.db.query('SELECT * FROM issues').all()).toEqual(before);
  expect(f.db.query('SELECT * FROM external_links').get()).toEqual({
    ...f.native,
    external_id: f.newSource.id,
    title: 'Open task in Tasks-app',
  });
  expect(f.db.query("SELECT * FROM linear_source_map WHERE collection='issues'").get()).toEqual(
    f.issueMap,
  );
  const mapping = f.db
    .query("SELECT * FROM linear_source_map WHERE collection='attachments'")
    .get();
  expect(mapping.target_id).toBe(f.native.id);
  expect(mapping.source_id).toBe(f.newSource.id);
  expect(mapping.payload_hash).toBe(digest(f.newSource));
  expect(
    f.db.query('SELECT payload FROM linear_import_records WHERE source_id=?').get(f.oldSource.id)
      .payload,
  ).toBe(canonical(f.oldSource));
  expect(
    f.db.query('SELECT payload FROM linear_import_records WHERE source_id=?').get(f.newSource.id)
      .payload,
  ).toBe(canonical(f.newSource));
  expect(f.db.query('SELECT COUNT(*) AS n FROM outbox').get().n).toBe(0);
  expect(result.changes[0].oldSource.metadata).toEqual(f.oldSource.metadata);
});
for (const refusedAt of ['workspace', 'tables'])
  test(
    'Resource PostgreSQL timeout precedes locks and preserves data on ' + refusedAt + ' refusal',
    async () => {
      const f = fixture(),
        plan = await preview(f),
        calls = [];
      const timeoutSql = "SET LOCAL lock_timeout='5s'";
      const tableSql =
        'LOCK TABLE issues,external_links,linear_source_map,linear_imports,linear_import_records,module_settings,outbox,memberships,users IN SHARE ROW EXCLUSIVE MODE';
      const refused = 'fixture ' + refusedAt + ' lock refused';
      f.input.plan_hash = plan.plan_hash;
      f.tx.dialect = 'postgres';
      f.tx.exec = async (sql) => {
        calls.push({ kind: 'sql', sql });
        if (sql === tableSql) throw new Error(refused);
        if (sql !== timeoutSql) throw new Error('Unexpected SQL before the refused lock');
      };
      f.tx.lock = async (selectedWorkspace) => {
        calls.push({ kind: 'workspace-lock', workspace: selectedWorkspace });
        if (refusedAt === 'workspace') throw new Error(refused);
      };
      await refuses(f.run(), refused);
      const expected = [
        { kind: 'sql', sql: timeoutSql },
        { kind: 'workspace-lock', workspace },
      ];
      if (refusedAt === 'tables') expected.push({ kind: 'sql', sql: tableSql });
      expect(calls).toEqual(expected);
      expect(f.db.query('SELECT * FROM external_links').get()).toEqual(f.native);
      expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
      expect(f.db.query('SELECT COUNT(*) AS n FROM outbox').get().n).toBe(0);
    },
  );
test('an exact applied Resource handoff is idempotent without creating extra native links or imports', async () => {
  const f = fixture(),
    plan = await preview(f);
  f.input.plan_hash = plan.plan_hash;
  const first = await f.run();
  const second = await f.run();
  expect(second.unchanged).toBe(true);
  expect(second.plan_hash).toBe(first.plan_hash);
  expect(f.db.query('SELECT COUNT(*) AS n FROM external_links').get().n).toBe(1);
  expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(2);
});
test('requires fresh unforgeable provider evidence for the exact input object', async () => {
  const f = fixture();
  await refuses(f.run(), proofError);
  await f.verify();
  assertProviderQuery(f);
  await refuses(f.run(structuredClone(f.input)), proofError);
  f.input.runtime_proof_sha256 = 'd'.repeat(64);
  await refuses(f.run(), proofError);
});
for (const problem of [
  'old-present',
  'new-missing',
  'new-changed',
  'pagination',
  'organization',
  'viewer',
  'admin',
  'inactive',
])
  test('refuses unproven provider Resource state: ' + problem, async () => {
    const f = fixture();
    if (problem === 'old-present') f.provider.attachments.nodes.push(f.oldSource);
    if (problem === 'new-missing') f.provider.attachments.nodes = [];
    if (problem === 'new-changed') f.provider.attachments.nodes[0].title = 'Concurrent source edit';
    if (problem === 'pagination') f.provider.attachments.pageInfo.hasNextPage = true;
    if (problem === 'organization') f.provider.viewer.organization.id = uuid(99);
    if (problem === 'viewer') f.provider.viewer.id = uuid(99);
    if (problem === 'admin') f.provider.viewer.admin = false;
    if (problem === 'inactive') f.provider.viewer.active = false;
    const messages = {
      'old-present': 'Old Resource deletion or new Resource creation is not proven',
      'new-missing': 'Old Resource deletion or new Resource creation is not proven',
      'new-changed': 'Replacement Resource changed after its recorded readback',
      pagination: 'Current Resource selection is incomplete',
      organization: principalError,
      viewer: principalError,
      admin: principalError,
      inactive: principalError,
    };
    await refuses(f.verify(), messages[problem]);
    assertProviderQuery(f);
    expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
  });
for (const problem of [
  'metadata',
  'owner',
  'url',
  'title',
  'integrated-source',
  'body-data',
  'archived',
])
  test(
    'rejects an unauthorized Resource replacement before provider verification: ' + problem,
    async () => {
      const f = fixture(),
        row = f.input.handoffs[0];
      if (problem === 'metadata') row.newSource.metadata.tasksId = row.oldSource.metadata.tasksId;
      if (problem === 'title') row.newSource.title = row.oldSource.title;
      if (problem === 'owner') row.newSource.issue.id = uuid(100);
      if (problem === 'url') row.newSource.url = 'https://tasks.glide.vc/tasks/' + uuid(100);
      if (problem === 'integrated-source') row.oldSource.source = { type: 'github' };
      if (problem === 'body-data') row.oldSource.bodyData = '{"text":"protected"}';
      if (problem === 'archived') row.oldSource.archivedAt = stamp;
      const messages = {
        metadata:
          'Replacement publisher metadata must truthfully describe the canonical parent snapshot',
        owner: 'Replacement Resource must keep its source issue and use a new UUID',
        url: 'Canonical native URL maintenance must precede Resource identity handoff',
        title: 'Use the reviewed neutral Resource title and preserve its subtitle',
        'integrated-source': 'Integration-owned Resources cannot be recreated by this operation',
        'body-data':
          'Protected Resource content or history requires a different reviewed operation',
        archived: 'Protected Resource content or history requires a different reviewed operation',
      };
      await refuses(f.verify(), messages[problem]);
      expect(f.providerCalls).toHaveLength(0);
    },
  );
for (const change of [
  'native',
  'parent',
  'mapping',
  'membership',
  'writer',
  'intent',
  'duplicate-native',
])
  test('refuses concurrent native state before Resource apply: ' + change, async () => {
    const f = fixture(),
      plan = await preview(f);
    if (change === 'native')
      f.db.query('UPDATE external_links SET title=?').run('Concurrent title');
    if (change === 'parent')
      f.db.query('UPDATE issues SET version=version+1,description=?').run('Newer owner work');
    if (change === 'mapping')
      f.db
        .query("UPDATE linear_source_map SET payload_hash=? WHERE collection='attachments'")
        .run('d'.repeat(64));
    if (change === 'membership') f.db.query('UPDATE memberships SET role=?').run('viewer');
    if (change === 'writer')
      f.put('module_settings', {
        workspace_id: workspace,
        module: 'linear',
        enabled: 1,
        config: '{"enabled":true}',
      });
    if (change === 'intent')
      f.put('outbox', {
        id: uuid(30),
        workspace_id: workspace,
        provider: 'linear',
        event: 'entity-state',
        status: 'state',
        payload: canonical({
          collection: 'attachments',
          sourceId: f.oldSource.id,
          intent: { phase: 'writing' },
        }),
      });
    if (change === 'duplicate-native')
      f.put('external_links', { ...f.native, id: uuid(31), external_id: f.newSource.id });
    f.input.plan_hash = plan.plan_hash;
    const messages = {
      native: 'Native external-link row changed',
      parent: 'Canonical parent changed after publisher snapshot',
      mapping: 'Original Resource source map changed',
      membership: 'Workspace administrator permission required',
      writer: 'Canonical Linear writer must be disabled',
      intent: 'Selected Resource has a pending job, intent or conflict',
      'duplicate-native': 'Replacement Resource already has a different native external-link row',
    };
    await refuses(f.run(), messages[change]);
    expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
    expect(
      f.db.query('SELECT external_id FROM external_links WHERE id=?').get(f.native.id).external_id,
    ).toBe(f.oldSource.id);
  });
const historicalFields = [
  'id',
  'title',
  'subtitle',
  'url',
  'metadata',
  'issue',
  'createdAt',
  'updatedAt',
  'archivedAt',
];
function setHistoricalPayload(f, payload) {
  const payloadHash = digest(payload);
  f.db
    .query('UPDATE linear_import_records SET payload=?,payload_hash=? WHERE source_id=?')
    .run(canonical(payload), payloadHash, f.oldSource.id);
  f.db
    .query("UPDATE linear_source_map SET payload_hash=? WHERE collection='attachments'")
    .run(payloadHash);
  f.input.handoffs[0].sourceMapBefore.payload_hash = payloadHash;
}
function exportedHistoricalPayload(f) {
  return Object.fromEntries(
    historicalFields.map((field) => [field, structuredClone(f.oldSource[field])]),
  );
}
test('accepts the actual original Resource export selection with nine shared fields', async () => {
  const f = fixture();
  setHistoricalPayload(f, exportedHistoricalPayload(f));
  const plan = await preview(f);
  expect(plan.applied).toBe(false);
  expect(plan.changes[0].oldSource).toEqual(f.oldSource);
  expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
});
for (const field of historicalFields)
  test('refuses contradictory shared historical Resource evidence: ' + field, async () => {
    const f = fixture();
    const payload = exportedHistoricalPayload(f);
    const changes = {
      id: uuid(97),
      title: 'Different imported title',
      subtitle: 'Different imported subtitle',
      url: 'https://tasks-ultrabricks.vercel.app/tasks/GL-24',
      metadata: { ...payload.metadata, tasksVersion: 17 },
      issue: { id: uuid(96) },
      createdAt: stamp,
      updatedAt: stamp,
      archivedAt: stamp,
    };
    payload[field] = changes[field];
    setHistoricalPayload(f, payload);
    await f.verify();
    assertProviderQuery(f);
    await refuses(f.run(), 'Original Resource evidence contradicts imported ' + field);
    expect(f.db.query('SELECT * FROM external_links').get()).toEqual(f.native);
    expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
  });

test('readback corruption rolls back the entire Resource identity handoff', async () => {
  const f = fixture(),
    plan = await preview(f);
  const nativeUpdate =
    'UPDATE external_links SET external_id=?,title=? WHERE workspace_id=? AND id=? AND provider=? AND external_id=?';
  const exec = f.tx.exec;
  const corruptions = [];
  f.tx.exec = async (sql, args) => {
    const result = await exec(sql, args);
    if (sql !== nativeUpdate) return result;
    // Bun 1.4.2 counts trigger writes; preserve the actual UPDATE result first.
    const captured = { ...result, changes: result.changes };
    f.db
      .query('UPDATE external_links SET title=? WHERE workspace_id=? AND id=?')
      .run('unexpected', workspace, f.native.id);
    corruptions.push({
      changes: captured.changes,
      args: structuredClone(args),
      row: f.db.query('SELECT * FROM external_links WHERE id=?').get(f.native.id),
    });
    return captured;
  };
  f.input.plan_hash = plan.plan_hash;
  await refuses(f.run(), 'Resource handoff altered an unexpected native field');
  expect(corruptions).toEqual([
    {
      changes: 1,
      args: [
        f.newSource.id,
        'Open task in Tasks-app',
        workspace,
        f.native.id,
        'linear_attachment',
        f.oldSource.id,
      ],
      row: { ...f.native, external_id: f.newSource.id, title: 'unexpected' },
    },
  ]);
  expect(f.db.query('SELECT * FROM external_links').get()).toEqual(f.native);
  expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
  expect(f.db.query('SELECT COUNT(*) AS n FROM linear_import_records').get().n).toBe(1);
  expect(
    f.db.query("SELECT source_id FROM linear_source_map WHERE collection='attachments'").get()
      .source_id,
  ).toBe(f.oldSource.id);
});
function snapshotTables(db) {
  const tables = [
    'issues',
    'external_links',
    'linear_source_map',
    'linear_imports',
    'linear_import_records',
    'outbox',
  ];
  return Object.fromEntries(
    tables.map((table) => [table, db.query('SELECT * FROM ' + table + ' ORDER BY rowid').all()]),
  );
}
// Bulk import writes 'linear_attachment'; deployed live sync writes 'linear-attachment'.
const knownProviders = ['linear_attachment', 'linear-attachment'];
function useProvider(f, provider) {
  f.native.provider = provider;
  f.db.query('UPDATE external_links SET provider=? WHERE id=?').run(provider, f.native.id);
}
for (const provider of knownProviders)
  test(
    'a genuine ' + provider + ' row passes preview and apply with only intended changes',
    async () => {
      const f = fixture();
      useProvider(f, provider);
      const before = snapshotTables(f.db);
      const plan = await preview(f);
      expect(plan.applied).toBe(false);
      expect(snapshotTables(f.db)).toEqual(before);
      f.input.plan_hash = plan.plan_hash;
      expect((await f.run()).applied).toBe(true);
      const after = snapshotTables(f.db);
      expect(after.issues).toEqual(before.issues);
      expect(after.outbox).toEqual(before.outbox);
      expect(after.external_links).toEqual([
        { ...f.native, provider, external_id: f.newSource.id, title: 'Open task in Tasks-app' },
      ]);
      expect(after.linear_source_map).toHaveLength(2);
      expect(after.linear_imports).toHaveLength(2);
      expect(after.linear_import_records).toHaveLength(2);
      expect(after.linear_import_records.slice(0, 1)).toEqual(before.linear_import_records);
    },
  );
for (const provider of knownProviders)
  test(
    'vacancy refuses an unmapped replacement row with the other known spelling: ' + provider,
    async () => {
      const f = fixture();
      useProvider(f, provider);
      const plan = await preview(f);
      f.put('external_links', {
        ...f.native,
        id: uuid(31),
        provider: knownProviders.find((other) => other !== provider),
        external_id: f.newSource.id,
      });
      const before = snapshotTables(f.db);
      f.input.plan_hash = plan.plan_hash;
      await refuses(
        f.run(),
        'Replacement Resource already has a different native external-link row',
      );
      expect(snapshotTables(f.db)).toEqual(before);
    },
  );
const nonGenuineNative = [
  ['unrelated provider', 'provider', 'github'],
  ['spaced provider', 'provider', 'linear attachment'],
  ['differently cased provider', 'provider', 'Linear_Attachment'],
  ['wrong issue', 'issue_id', uuid(77)],
  ['wrong external_id', 'external_id', uuid(78)],
  ['wrong workspace', 'workspace_id', oldWorkspace],
];
for (const [label, field, value] of nonGenuineNative)
  test(
    'refuses non-genuine native Resource evidence before provider or database access: ' + label,
    async () => {
      const f = fixture();
      f.input.handoffs[0].nativeBefore = { ...f.native, [field]: value };
      const before = snapshotTables(f.db);
      await refuses(
        f.verify(),
        'Native external-link identity or presentation does not match the source Resource',
      );
      expect(f.providerCalls).toHaveLength(0);
      await refuses(
        f.run(),
        'Native external-link identity or presentation does not match the source Resource',
      );
      expect(snapshotTables(f.db)).toEqual(before);
    },
  );
for (const [label, field, value] of [
  ...nonGenuineNative,
  ['other known spelling than the evidence', 'provider', 'linear-attachment'],
])
  test(
    'refuses a non-genuine stored native row after fresh proof and rolls back: ' + label,
    async () => {
      const f = fixture(),
        plan = await preview(f);
      f.db.query('UPDATE external_links SET ' + field + '=? WHERE id=?').run(value, f.native.id);
      const before = snapshotTables(f.db);
      f.input.plan_hash = plan.plan_hash;
      await refuses(
        f.run(),
        field === 'workspace_id'
          ? 'A selected Resource authority row disappeared'
          : 'Native external-link row changed',
      );
      expect(snapshotTables(f.db)).toEqual(before);
    },
  );
test('requires admin scope and the exact canonical workspace even with valid provider proof', async () => {
  const f = fixture();
  await f.verify();
  assertProviderQuery(f);
  await refuses(
    f.run(f.input, { ...actor, scopes: ['read', 'write'] }),
    'Token requires the admin scope',
  );
  await refuses(
    f.run(f.input, { ...actor, workspace_id: uuid(98) }),
    'Resource handoff is limited to the canonical workspace',
  );
});

test('raw replacement provenance corruption rolls back identity changes', async () => {
  const f = fixture(),
    plan = await preview(f);
  f.db.run(
    "CREATE TRIGGER corrupt_import AFTER INSERT ON linear_import_records BEGIN UPDATE linear_import_records SET payload='{}' WHERE import_id=NEW.import_id AND source_id=NEW.source_id; END",
  );
  f.input.plan_hash = plan.plan_hash;
  await refuses(f.run(), 'New raw Resource provenance differs from provider readback');
  expect(f.db.query('SELECT * FROM external_links').get()).toEqual(f.native);
  expect(f.db.query('SELECT COUNT(*) AS n FROM linear_imports').get().n).toBe(1);
});

async function insertFixtureRows(tx, table, rows) {
  for (const row of rows) {
    const keys = Object.keys(row);
    await tx.exec(
      'INSERT INTO ' +
        table +
        '(' +
        keys.join(',') +
        ') VALUES(' +
        keys.map(() => '?').join(',') +
        ')',
      Object.values(row),
    );
  }
}
async function seedMigratedResource(db, f) {
  await db.transaction(async (tx) => {
    await insertFixtureRows(tx, 'workspaces', [
      { id: workspace, name: 'Resource fixture', slug: 'resource-fixture', created_at: stamp },
    ]);
    await insertFixtureRows(tx, 'users', [
      {
        id: actor.id,
        email: 'resource-owner@example.test',
        name: 'Resource owner',
        password_hash: 'unused-fixture-hash',
        created_at: stamp,
      },
    ]);
    await insertFixtureRows(tx, 'memberships', [
      { workspace_id: workspace, user_id: actor.id, role: 'owner' },
    ]);
    await insertFixtureRows(tx, 'teams', [
      { id: uuid(40), workspace_id: workspace, key: 'GL', name: 'Glide', next_number: 902 },
    ]);
    await insertFixtureRows(tx, 'statuses', [
      {
        id: uuid(41),
        workspace_id: workspace,
        team_id: uuid(40),
        name: 'Todo',
        category: 'unstarted',
        color: '#abcdef',
        position: 0,
      },
    ]);
    await insertFixtureRows(tx, 'issues', [
      { ...f.parent, team_id: uuid(40), number: 901, status_id: uuid(41), creator_id: actor.id },
    ]);
    await insertFixtureRows(tx, 'external_links', [f.native]);
    for (const table of ['linear_imports', 'linear_import_records', 'linear_source_map'])
      await insertFixtureRows(tx, table, f.db.query('SELECT * FROM ' + table).all());
    f.input.handoffs[0].parentBefore = await tx.one('SELECT * FROM issues WHERE id=?', [
      f.parent.id,
    ]);
    f.input.handoffs[0].nativeBefore = await tx.one('SELECT * FROM external_links WHERE id=?', [
      f.native.id,
    ]);
  });
}
test('Resource handoff runs against the migrated database with real foreign-key and CAS constraints', async () => {
  const native = await migratedFixture();
  const f = fixture();
  try {
    await seedMigratedResource(native.db, f);
    await f.verify();
    assertProviderQuery(f);
    const operate = () =>
      native.db.transaction((tx) => handoffResources(tx, actor, f.input, f.published));
    const before = await native.db.transaction(async (tx) => ({
      parent: await tx.one('SELECT * FROM issues WHERE id=?', [f.parent.id]),
      outbox: await tx.all('SELECT * FROM outbox WHERE workspace_id=?', [workspace]),
      activity: await tx.all('SELECT * FROM activity WHERE workspace_id=?', [workspace]),
    }));
    const plan = await operate();
    expect(plan.applied).toBe(false);
    f.input.plan_hash = plan.plan_hash;
    const applied = await operate();
    expect(applied.applied).toBe(true);
    expect((await operate()).unchanged).toBe(true);
    await native.db.transaction(async (tx) => {
      expect(await tx.one('SELECT * FROM issues WHERE id=?', [f.parent.id])).toEqual(before.parent);
      expect(await tx.all('SELECT * FROM outbox WHERE workspace_id=?', [workspace])).toEqual(
        before.outbox,
      );
      expect(await tx.all('SELECT * FROM activity WHERE workspace_id=?', [workspace])).toEqual(
        before.activity,
      );
      expect(await tx.one('SELECT * FROM external_links WHERE id=?', [f.native.id])).toEqual({
        ...f.native,
        external_id: f.newSource.id,
        title: 'Open task in Tasks-app',
      });
      const mapping = await tx.one(
        "SELECT * FROM linear_source_map WHERE workspace_id=? AND collection='attachments'",
        [workspace],
      );
      expect(mapping.source_id).toBe(f.newSource.id);
      expect(mapping.target_id).toBe(f.native.id);
      expect(mapping.import_id).toBe(applied.import_id);
      expect(
        (
          await tx.one('SELECT payload FROM linear_import_records WHERE source_id=?', [
            f.oldSource.id,
          ])
        ).payload,
      ).toBe(canonical(f.oldSource));
      expect(
        (
          await tx.one('SELECT payload FROM linear_import_records WHERE source_id=?', [
            f.newSource.id,
          ])
        ).payload,
      ).toBe(canonical(f.newSource));
    });
  } finally {
    f.db.close();
    await native.close();
  }
});
