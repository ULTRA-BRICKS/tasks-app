import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { configured } from './linear-live-queue.test.mjs';
import { sourceFixture } from './linear-import-fixture.mjs';
import { targetId } from '../../packages/imports/linear-source.mjs';
import { registerSource } from '../../packages/server/modules/linear-live/context.mjs';
import { queueNativeLinearChange } from '../../packages/server/core/linear-events.mjs';
import {
  claimSyncJob,
  configureSync,
  enqueueSyncJob,
  readEntityState,
  writeEntityState,
} from '../../packages/server/modules/linear-live/store.mjs';
import { reconcileEntityJob } from '../../packages/server/modules/linear-live/engine.mjs';
import { reconcileScanJob } from '../../packages/server/modules/linear-live/scans.mjs';
import { ensureIssueLabels } from '../../packages/server/modules/linear-live/provision-labels.mjs';
import {
  exportNativeComment,
  exportNativeIssue,
} from '../../packages/server/modules/linear-live/export.mjs';
import { exportNativeMetadata } from '../../packages/server/modules/linear-live/export-metadata.mjs';

async function setMode(c, extra = {}) {
  c.config = await c.f.db.transaction((tx) =>
    configureSync(
      tx,
      c.actor,
      {
        organizationId: c.source.ids.org,
        enabled: true,
        nativeExportMode: 'mapped-only',
        ...extra,
      },
      c.env,
    ),
  );
  return c.config;
}
const nativeId = (c, collection, sourceId) =>
  targetId(c.actor.workspace_id, c.source.ids.org, collection, sourceId);
async function makeNativeIssue(c) {
  const result = await c.f.request('POST', '/api/v1/issues', {
    team_id: nativeId(c, 'teams', c.source.ids.team),
    title: 'Native-only work remains in Tasks',
  });
  expect(result.status).toBe(201);
  return result.data;
}
async function entityJobs(c) {
  return c.f.db.transaction((tx) =>
    tx.all("SELECT id,payload,status FROM outbox WHERE provider='linear' AND event='entity'"),
  );
}
function sourceServer(c, record) {
  const writes = [];
  const fetcher = async (_url, options) => {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('SyncOrganization'))
      return Response.json({ data: { organization: { id: c.source.ids.org } } });
    if (query.includes('issueUpdate')) {
      writes.push(variables.input);
      Object.assign(record, variables.input, { updatedAt: new Date().toISOString() });
      return Response.json({ data: { issueUpdate: { success: true, issue: record } } });
    }
    if (query.includes('SyncEntity')) return Response.json({ data: { issue: record } });
    throw Error('Unexpected source operation: ' + query.split('(')[0]);
  };
  return { fetcher, writes };
}

test('native export mode defaults to all and preserves mapped-only across pause and resume', async () => {
  const c = await configured();
  try {
    expect(c.config.nativeExportMode).toBe('all');
    const active = await setMode(c);
    expect(active.nativeExportMode).toBe('mapped-only');
    for (const enabled of [false, true]) {
      c.config = await c.f.db.transaction((tx) =>
        configureSync(
          tx,
          c.actor,
          {
            organizationId: c.source.ids.org,
            enabled,
          },
          c.env,
        ),
      );
      expect(c.config.nativeExportMode).toBe('mapped-only');
      expect(c.config.generation).not.toBe(active.generation);
    }
    await assert.rejects(setMode(c, { nativeExportMode: 'typo' }), {
      code: 'INVALID_NATIVE_EXPORT_MODE',
    });
  } finally {
    await c.f.close();
  }
});

test('mapped-only mutations queue mapped updates but keep new issues and comments native', async () => {
  const c = await configured();
  try {
    await setMode(c);
    const made = await makeNativeIssue(c);
    expect(await entityJobs(c)).toHaveLength(0);
    const existing = nativeId(c, 'issues', c.source.ids.issue);
    const comment = await c.f.request('POST', '/api/v1/issues/' + existing + '/comments', {
      body: 'New native comment does not replay into Linear',
    });
    expect(comment.status).toBe(201);
    expect(await entityJobs(c)).toHaveLength(0);
    expect(
      (
        await c.f.request('PATCH', '/api/v1/issues/' + existing, {
          version: 1,
          title: 'Mapped native edit',
        })
      ).status,
    ).toBe(200);
    const jobs = await entityJobs(c);
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0].payload)).toMatchObject({
      side: 'native',
      sourceId: c.source.ids.issue,
      targetId: existing,
    });
    expect((await c.f.request('GET', '/api/v1/issues/' + made.id)).data.title).toBe(made.title);
  } finally {
    await c.f.close();
  }
});

test('mapped-only native scans exclude unmapped records while retaining mapped work', async () => {
  const c = await configured();
  try {
    await setMode(c);
    const made = await makeNativeIssue(c);
    const existing = nativeId(c, 'issues', c.source.ids.issue);
    await c.f.request('PATCH', '/api/v1/issues/' + existing, {
      version: 1,
      title: 'Mapped scan edit',
    });
    const before = new Set((await entityJobs(c)).map((row) => row.id));
    const job = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.actor.workspace_id,
        {
          kind: 'scan',
          collection: 'issues',
          side: 'native',
          pass: 'mapped-policy',
          cursor: null,
        },
        'mapped-policy-scan',
      ),
    );
    const result = await reconcileScanJob(c.f.db, c.env, job.id, c.config.generation);
    expect(result).toMatchObject({ status: 'scanned', queued: 1, excluded: 1 });
    const added = (await entityJobs(c)).filter((row) => !before.has(row.id));
    expect(added).toHaveLength(1);
    expect(JSON.parse(added[0].payload)).toMatchObject({
      sourceId: c.source.ids.issue,
      targetId: existing,
    });
    expect(added.some((row) => JSON.parse(row.payload).targetId === made.id)).toBe(false);
  } finally {
    await c.f.close();
  }
});

test('mapped-only execution finishes old unmapped jobs without creating source records or intents', async () => {
  const c = await configured();
  try {
    const made = await makeNativeIssue(c);
    const oldJob = (await entityJobs(c)).find(
      (row) => JSON.parse(row.payload).targetId === made.id,
    );
    expect(oldJob).toBeDefined();
    await setMode(c);
    const api = sourceServer(c, null);
    expect(
      await reconcileEntityJob(c.f.db, c.env, oldJob.id, c.config.generation, {
        fetcher: api.fetcher,
      }),
    ).toEqual({ status: 'native-only' });
    expect(api.writes).toHaveLength(0);
    expect((await entityJobs(c)).find((row) => row.id === oldJob.id).status).toBe('done');
    expect(
      await c.f.db.transaction((tx) =>
        readEntityState(tx, c.actor.workspace_id, 'issues', made.id),
      ),
    ).toBeNull();
    expect((await c.f.request('GET', '/api/v1/issues/' + made.id)).data.title).toBe(made.title);
  } finally {
    await c.f.close();
  }
});

test('mapped-only exporter entry points reject implicit issue comment and metadata creation', async () => {
  let touched = 0;
  const db = {
    transaction() {
      touched++;
      throw Error('Unexpected database use');
    },
  };
  const job = { config: { nativeExportMode: 'mapped-only' }, data: { collection: 'projects' } };
  for (const exporter of [exportNativeIssue, exportNativeComment, exportNativeMetadata])
    await assert.rejects(exporter(db, {}, job, {}), {
      code: 'SYNC_NATIVE_EXPORT_DISABLED',
    });
  expect(touched).toBe(0);
});

test('mapped-only label reconciliation never provisions a missing source alias', async () => {
  const source = sourceFixture();
  source.data.issueLabels[0].team = { id: crypto.randomUUID() };
  const c = await configured(source);
  try {
    await setMode(c);
    const target = nativeId(c, 'issues', source.ids.issue);
    const queued = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.actor.workspace_id,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: source.ids.issue,
          targetId: target,
          side: 'native',
        },
        'mapped-only-label',
      ),
    );
    const job = await claimSyncJob(c.f.db, c.env, queued.id, c.config.generation);
    let calls = 0;
    await assert.rejects(
      ensureIssueLabels(c.f.db, c.env, job, target, {
        fetcher: async () => {
          calls++;
          throw Error('No source provisioning allowed');
        },
      }),
      { code: 'SYNC_NATIVE_EXPORT_DISABLED' },
    );
    expect(calls).toBe(0);
    expect(
      await c.f.db.transaction((tx) =>
        tx.all(
          "SELECT id FROM outbox WHERE event='entity-state' AND payload LIKE '%label-provision%'",
        ),
      ),
    ).toHaveLength(0);
  } finally {
    await c.f.close();
  }
});

test('mapped-only mode still reconciles existing mapped fields in both directions', async () => {
  const c = await configured();
  try {
    await setMode(c);
    const target = nativeId(c, 'issues', c.source.ids.issue);
    await c.f.request('PATCH', '/api/v1/issues/' + target, { version: 1, title: 'Native title' });
    const remote = {
      ...c.source.data.issues.find((row) => row.id === c.source.ids.issue),
      priority: 1,
      updatedAt: '2026-11-13T18:00:00.000Z',
    };
    const api = sourceServer(c, remote);
    const job = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.actor.workspace_id,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: c.source.ids.issue,
          side: 'source',
        },
        'mapped-only-merge',
      ),
    );
    const result = await reconcileEntityJob(c.f.db, c.env, job.id, c.config.generation, {
      fetcher: api.fetcher,
    });
    expect(result.status).not.toBe('failed');
    expect((await c.f.request('GET', '/api/v1/issues/' + target)).data).toMatchObject({
      title: 'Native title',
      priority: 1,
    });
    expect(remote.title).toBe('Native title');
    expect(api.writes).toHaveLength(1);
  } finally {
    await c.f.close();
  }
});

test('mapped-only mode still imports a new authenticated source record without source creation', async () => {
  const c = await configured();
  try {
    await setMode(c);
    const remote = {
      ...c.source.data.issues.find((row) => row.id === c.source.ids.issue),
      id: crypto.randomUUID(),
      identifier: 'SRC-42',
      number: 42,
      title: 'Source-created task',
    };
    const api = sourceServer(c, remote);
    const job = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.actor.workspace_id,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: remote.id,
          side: 'source',
        },
        'mapped-only-source-create',
      ),
    );
    const result = await reconcileEntityJob(c.f.db, c.env, job.id, c.config.generation, {
      fetcher: api.fetcher,
    });
    expect(result).toMatchObject({ status: 'created' });
    expect(
      (await c.f.request('GET', '/api/v1/issues/' + nativeId(c, 'issues', remote.id))).data.title,
    ).toBe('Source-created task');
    expect(api.writes).toHaveLength(0);
  } finally {
    await c.f.close();
  }
});

test('mapped-only mode quarantines a prior uncertain create without discarding its receipt', async () => {
  const c = await configured();
  try {
    const made = await makeNativeIssue(c);
    const oldJob = (await entityJobs(c)).find(
      (row) => JSON.parse(row.payload).targetId === made.id,
    );
    const receipt = {
      collection: 'issues',
      sourceId: made.id,
      targetId: made.id,
      intent: { kind: 'create', nativeBefore: { id: made.id }, input: { id: made.id } },
    };
    await c.f.db.transaction((tx) =>
      writeEntityState(tx, c.actor.workspace_id, 'issues', made.id, receipt),
    );
    await setMode(c);
    const api = sourceServer(c, null);
    expect(
      await reconcileEntityJob(c.f.db, c.env, oldJob.id, c.config.generation, {
        fetcher: api.fetcher,
      }),
    ).toEqual({ status: 'failed', code: 'SYNC_NATIVE_EXPORT_DISABLED' });
    expect((await entityJobs(c)).find((row) => row.id === oldJob.id).status).toBe('blocked');
    expect(
      await c.f.db.transaction((tx) =>
        readEntityState(tx, c.actor.workspace_id, 'issues', made.id),
      ),
    ).toEqual(receipt);
    expect(api.writes).toHaveLength(0);
  } finally {
    await c.f.close();
  }
});

for (const field of ['label_ids', 'project_id'])
  test('mapped-only keeps unrelated fields syncing around a native-only ' + field, async () => {
    const source = sourceFixture();
    for (const issue of source.data.issues) delete issue.projectMilestone;
    const c = await configured(source);
    try {
      await setMode(c);
      const made = await c.f.request(
        'POST',
        field === 'label_ids' ? '/api/v1/labels' : '/api/v1/projects',
        field === 'label_ids'
          ? { name: 'Native-only label', color: '#123456' }
          : { name: 'Native-only project', team_ids: [nativeId(c, 'teams', c.source.ids.team)] },
      );
      expect(made.status).toBe(201);
      const value = field === 'label_ids' ? [made.data.id] : made.data.id;
      const target = nativeId(c, 'issues', c.source.ids.issue);
      expect(
        (
          await c.f.request('PATCH', '/api/v1/issues/' + target, {
            version: 1,
            title: 'Independent native title',
            [field]: value,
          })
        ).status,
      ).toBe(200);
      const remote = {
        ...c.source.data.issues.find((row) => row.id === c.source.ids.issue),
        priority: 1,
        updatedAt: '2026-11-13T19:00:00.000Z',
      };
      const api = sourceServer(c, remote);
      const job = await c.f.db.transaction((tx) =>
        enqueueSyncJob(
          tx,
          c.actor.workspace_id,
          {
            kind: 'entity',
            collection: 'issues',
            sourceId: c.source.ids.issue,
            side: 'source',
          },
          'mapped-reference-conflict-' + field,
        ),
      );
      expect(
        await reconcileEntityJob(c.f.db, c.env, job.id, c.config.generation, {
          fetcher: api.fetcher,
        }),
      ).toEqual({ status: 'conflict' });
      expect((await c.f.request('GET', '/api/v1/issues/' + target)).data).toMatchObject({
        title: 'Independent native title',
        priority: 1,
        [field]: value,
      });
      expect(remote.title).toBe('Independent native title');
      expect(api.writes).toEqual([{ title: 'Independent native title' }]);
      const state = await c.f.db.transaction((tx) =>
        readEntityState(tx, c.actor.workspace_id, 'issues', c.source.ids.issue),
      );
      expect(state.conflicts[field]).toMatchObject({
        local: value,
        reason: 'native-reference-unmapped',
      });
    } finally {
      await c.f.close();
    }
  });

for (const side of ['event', 'scan'])
  test('mapped-only retains verified label aliases for native ' + side, async () => {
    const c = await configured();
    try {
      await setMode(c);
      const target = nativeId(c, 'issueLabels', c.source.ids.label);
      const alias = { ...c.source.data.issueLabels[0], id: crypto.randomUUID() };
      await c.f.db.transaction(async (tx) => {
        await registerSource(tx, c.config, 'issueLabels', alias, target);
        await tx.exec('UPDATE labels SET color=? WHERE workspace_id=? AND id=?', [
          '#abcdef',
          c.actor.workspace_id,
          target,
        ]);
        if (side === 'event') await queueNativeLinearChange(tx, c.actor, 'issueLabels', target, 2);
      });
      if (side === 'scan') {
        const scan = await c.f.db.transaction((tx) =>
          enqueueSyncJob(
            tx,
            c.actor.workspace_id,
            {
              kind: 'scan',
              collection: 'issueLabels',
              side: 'native',
              pass: 'mapped-alias-scan',
              cursor: null,
            },
            'mapped-alias-scan',
          ),
        );
        expect(await reconcileScanJob(c.f.db, c.env, scan.id, c.config.generation)).toMatchObject({
          status: 'scanned',
          queued: 1,
        });
      }
      const jobs = await entityJobs(c);
      expect(jobs).toHaveLength(1);
      expect(JSON.parse(jobs[0].payload)).toMatchObject({ targetId: target, sourceId: target });
      expect(await claimSyncJob(c.f.db, c.env, jobs[0].id, c.config.generation)).toBeNull();
      const parent = (await entityJobs(c)).find((row) => row.id === jobs[0].id);
      expect(parent.status).toBe('superseded');
      const delegated = JSON.parse(parent.payload).result.delegatedTo;
      const children = (await entityJobs(c)).filter((row) => delegated.includes(row.id));
      expect(children).toHaveLength(2);
      expect(
        children
          .map((row) => JSON.parse(row.payload).sourceId)
          .sort((left, right) => left.localeCompare(right)),
      ).toEqual([c.source.ids.label, alias.id].sort((left, right) => left.localeCompare(right)));
      expect(children.every((row) => row.status === 'pending')).toBe(true);
    } finally {
      await c.f.close();
    }
  });
