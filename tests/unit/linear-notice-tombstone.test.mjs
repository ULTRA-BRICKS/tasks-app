import { expect, test } from 'bun:test';
import { configured } from './linear-live-queue.test.mjs';
import { targetId } from '../../packages/imports/linear-source.mjs';
import { createMigrationNotice } from '../../packages/server/modules/linear-live/migration-notice.mjs';
import { reconcileEntityJob } from '../../packages/server/modules/linear-live/engine.mjs';
import {
  enqueueSyncJob,
  readEntityState,
} from '../../packages/server/modules/linear-live/store.mjs';
const ORIGIN = 'https://tasks.glide.vc';
function transport(c, target, { notice = false, afterWrite } = {}) {
  const state = {
    record: { ...c.source.data.issues.find((item) => item.id === c.source.ids.issue) },
    writes: 0,
  };
  if (notice)
    state.record.description = createMigrationNotice(state.record.description, {
      appOrigin: ORIGIN,
      organizationId: c.source.ids.org,
      sourceId: c.source.ids.issue,
      targetId: target,
      code: state.record.identifier,
      secret: c.env.LINEAR_WEBHOOK_SECRET,
    });
  state.fetcher = async (_url, options) => {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('SyncOrganization'))
      return Response.json({ data: { organization: { id: c.source.ids.org } } });
    if (query.includes('mutation ')) {
      state.writes++;
      Object.assign(state.record, variables.input, { updatedAt: '2026-11-13T19:00:00.000Z' });
      if (afterWrite) await afterWrite();
      return Response.json({ data: { issueUpdate: { success: true, issue: state.record } } });
    }
    if (query.includes('SyncEntity')) return Response.json({ data: { issue: state.record } });
    throw Error('Unexpected tombstone source request');
  };
  return state;
}
async function markDeleted(c, target) {
  await c.f.db.transaction((tx) =>
    tx.exec('UPDATE issues SET deleted_at=?,version=version+1 WHERE workspace_id=? AND id=?', [
      '2026-11-13T19:00:00.000Z',
      c.actor.workspace_id,
      target,
    ]),
  );
}
async function queue(c, target, action) {
  return c.f.db.transaction((tx) =>
    enqueueSyncJob(
      tx,
      c.actor.workspace_id,
      {
        kind: 'entity',
        collection: 'issues',
        side: 'source',
        sourceId: c.source.ids.issue,
        targetId: target,
        ...(action ? { action } : {}),
      },
      'tombstone-' + (action ?? 'ordinary-update'),
    ),
  );
}
test('a tombstone cannot receive a queued managed notice', async () => {
  const c = await configured();
  try {
    const target = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
    await markDeleted(c, target);
    const api = transport(c, target);
    const job = await queue(c, target, 'migration-notice');
    expect(
      await reconcileEntityJob(c.f.db, { ...c.env, APP_URL: ORIGIN }, job.id, c.config.generation, {
        fetcher: api.fetcher,
      }),
    ).toEqual({ status: 'failed', code: 'NOTICE_TARGET_UNAVAILABLE' });
    expect(api.writes).toBe(0);
  } finally {
    await c.f.close();
  }
});
test('a tombstone description edit cannot refresh an existing managed notice', async () => {
  const c = await configured();
  try {
    const target = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE workspace_id=? AND id=?', [
        'Retained native business edit',
        c.actor.workspace_id,
        target,
      ]),
    );
    await markDeleted(c, target);
    const api = transport(c, target, { notice: true });
    const before = api.record.description;
    const job = await queue(c, target);
    expect(
      await reconcileEntityJob(c.f.db, { ...c.env, APP_URL: ORIGIN }, job.id, c.config.generation, {
        fetcher: api.fetcher,
      }),
    ).toEqual({ status: 'failed', code: 'NOTICE_TARGET_UNAVAILABLE' });
    expect(api.writes).toBe(0);
    expect(api.record.description).toBe(before);
    expect(
      await c.f.db.transaction((tx) =>
        readEntityState(tx, c.actor.workspace_id, 'issues', c.source.ids.issue),
      ),
    ).toBeNull();
  } finally {
    await c.f.close();
  }
});
test('a tombstone created during notice placement retains its unresolved write evidence', async () => {
  const c = await configured();
  try {
    const target = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
    const api = transport(c, target, { afterWrite: () => markDeleted(c, target) });
    const job = await queue(c, target, 'migration-notice');
    expect(
      await reconcileEntityJob(c.f.db, { ...c.env, APP_URL: ORIGIN }, job.id, c.config.generation, {
        fetcher: api.fetcher,
      }),
    ).toEqual({ status: 'failed', code: 'NOTICE_TARGET_UNAVAILABLE' });
    expect(api.writes).toBe(1);
    expect(
      await c.f.db.transaction((tx) =>
        readEntityState(tx, c.actor.workspace_id, 'migration-notice', c.source.ids.issue),
      ),
    ).toMatchObject({ phase: 'writing', targetId: target });
  } finally {
    await c.f.close();
  }
});
