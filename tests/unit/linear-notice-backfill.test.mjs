import assert from 'node:assert/strict';
import { test, expect } from 'bun:test';
import { configured } from './linear-live-queue.test.mjs';
import { sourceFixture } from './linear-import-fixture.mjs';
import { targetId } from '../../packages/imports/linear-source.mjs';
import {
  claimSyncJob,
  enqueueSyncJob,
  readEntityState,
  writeEntityState,
} from '../../packages/server/modules/linear-live/store.mjs';
import {
  planMigrationNotices,
  applyMigrationNotice,
} from '../../packages/server/modules/linear-live/notice-backfill.mjs';
import {
  createMigrationNotice,
  readMigrationNotice,
} from '../../packages/server/modules/linear-live/migration-notice.mjs';
import { reconcileEntityJob } from '../../packages/server/modules/linear-live/engine.mjs';
const ORIGIN = 'https://tasks-ultrabricks.vercel.app';
function sourceServer(c) {
  const state = {
    record: { ...c.source.data.issues.find((r) => r.id === c.source.ids.issue) },
    writes: 0,
  };
  state.fetcher = async (_url, options) => {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('SyncOrganization'))
      return Response.json({ data: { organization: { id: c.source.ids.org } } });
    if (query.includes('MigrationNoticeWrite')) {
      state.writes++;
      expect(Object.keys(variables.input)).toEqual(['description']);
      state.record = {
        ...state.record,
        description: variables.input.description,
        updatedAt: '2026-10-13T22:00:00.000Z',
      };
      return Response.json({ data: { issueUpdate: { success: true, issue: state.record } } });
    }
    if (query.includes('SyncEntity')) return Response.json({ data: { issue: state.record } });
    throw Error('Unexpected test source operation');
  };
  return state;
}
test('backfill is read-only until explicit apply and rejects a non-admin actor', async () => {
  const c = await configured();
  try {
    const env = { ...c.env, APP_URL: ORIGIN };
    const before = await c.f.db.transaction((tx) => tx.one('SELECT COUNT(*) AS n FROM outbox'));
    const plan = await c.f.db.transaction((tx) =>
      planMigrationNotices(tx, c.actor, env, { limit: 1, apply: false }),
    );
    expect(plan.planned).toHaveLength(1);
    expect(plan.nextCursor).toBeTruthy();
    expect((await c.f.db.transaction((tx) => tx.one('SELECT COUNT(*) AS n FROM outbox'))).n).toBe(
      before.n,
    );
    await assert.rejects(
      c.f.db.transaction((tx) =>
        planMigrationNotices(tx, { ...c.actor, role: 'member', scopes: ['read', 'write'] }, env, {
          apply: true,
          passId: crypto.randomUUID(),
        }),
      ),
    );
  } finally {
    await c.f.close();
  }
});
test('a notice is applied once, source business fields and all native fields are retained', async () => {
  const c = await configured();
  try {
    const env = { ...c.env, APP_URL: ORIGIN },
      passId = crypto.randomUUID();
    const plan = await c.f.db.transaction((tx) =>
      planMigrationNotices(tx, c.actor, env, { limit: 50, apply: true, passId }),
    );
    const selected = plan.planned.find((r) => r.sourceId === c.source.ids.issue);
    const job = await claimSyncJob(c.f.db, env, selected.jobId, c.config.generation);
    const nativeId = targetId(c.config.workspaceId, c.source.ids.org, 'issues', c.source.ids.issue);
    const before = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    const upstream = sourceServer(c),
      original = upstream.record.description;
    const result = await applyMigrationNotice(c.f.db, env, job, { fetcher: upstream.fetcher });
    expect(result.marked).toBe(true);
    expect(upstream.writes).toBe(1);
    const decoded = readMigrationNotice(upstream.record.description, {
      appOrigin: ORIGIN,
      sourceId: c.source.ids.issue,
      targetId: nativeId,
      organizationId: c.source.ids.org,
      secret: env.LINEAR_WEBHOOK_SECRET,
    });
    expect(decoded.body).toBe(original);
    expect(decoded.notice.code).toBe(before.key);
    const after = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    expect(after.version).toBe(before.version);
    expect(after.description).toBe(before.description);
    expect(after.title).toBe(before.title);
    const second = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.config.workspaceId,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: c.source.ids.issue,
          targetId: nativeId,
          action: 'migration-notice',
          side: 'source',
        },
        'repeat-notice',
      ),
    );
    const claimed = await claimSyncJob(c.f.db, env, second.id, c.config.generation);
    expect(
      (await applyMigrationNotice(c.f.db, env, claimed, { fetcher: upstream.fetcher })).marked,
    ).toBe(true);
    expect(upstream.writes).toBe(1);
  } finally {
    await c.f.close();
  }
});
test('a notice-only source event leaves native version unchanged, while real edits alongside it still apply', async () => {
  const c = await configured();
  try {
    const env = { ...c.env, APP_URL: ORIGIN },
      nativeId = targetId(c.config.workspaceId, c.source.ids.org, 'issues', c.source.ids.issue),
      upstream = sourceServer(c);
    const original = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    const ctx = {
      appOrigin: ORIGIN,
      sourceId: c.source.ids.issue,
      targetId: nativeId,
      organizationId: c.source.ids.org,
      code: original.key,
      secret: env.LINEAR_WEBHOOK_SECRET,
    };
    upstream.record.description = createMigrationNotice(original.description, ctx);
    upstream.record.updatedAt = '2026-10-13T22:00:00.000Z';
    const queued = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.config.workspaceId,
        { kind: 'entity', collection: 'issues', sourceId: c.source.ids.issue, side: 'source' },
        'notice-only',
      ),
    );
    expect(
      (
        await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
          fetcher: upstream.fetcher,
        })
      ).status,
    ).toBe('converged');
    expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data.version).toBe(
      original.version,
    );
    upstream.record = {
      ...upstream.record,
      description: createMigrationNotice('A real business edit', ctx),
      priority: 4,
      updatedAt: '2026-10-13T22:01:00.000Z',
    };
    const edited = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.config.workspaceId,
        { kind: 'entity', collection: 'issues', sourceId: c.source.ids.issue, side: 'source' },
        'notice-with-edit',
      ),
    );
    expect(
      (
        await reconcileEntityJob(c.f.db, env, edited.id, c.config.generation, {
          fetcher: upstream.fetcher,
        })
      ).status,
    ).toBe('converged');
    const after = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    expect(after.description).toBe('A real business edit');
    expect(after.priority).toBe(4);
    expect(after.version).toBe(original.version + 1);
  } finally {
    await c.f.close();
  }
});

test('successful business synchronization does not hide a failed migration notice', async () => {
  const c = await configured();
  try {
    const env = { ...c.env, APP_URL: ORIGIN };
    const nativeId = targetId(c.config.workspaceId, c.source.ids.org, 'issues', c.source.ids.issue);
    const notice = await c.f.db.transaction(async (tx) => {
      const row = await enqueueSyncJob(
        tx,
        c.config.workspaceId,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: c.source.ids.issue,
          targetId: nativeId,
          action: 'migration-notice',
          side: 'source',
        },
        'notice-failed',
      );
      await tx.exec(
        "UPDATE outbox SET status='blocked',last_error='NOTICE_READBACK_MISMATCH' WHERE id=?",
        [row.id],
      );
      return row;
    });
    const real = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.config.workspaceId,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: c.source.ids.issue,
          targetId: nativeId,
          side: 'source',
        },
        'real-converged',
      ),
    );
    expect(
      (
        await reconcileEntityJob(c.f.db, env, real.id, c.config.generation, {
          fetcher: sourceServer(c).fetcher,
        })
      ).status,
    ).toBe('converged');
    const remains = await c.f.db.transaction((tx) =>
      tx.one('SELECT status,last_error FROM outbox WHERE id=?', [notice.id]),
    );
    expect(remains.status).toBe('blocked');
    expect(remains.last_error).toBe('NOTICE_READBACK_MISMATCH');
  } finally {
    await c.f.close();
  }
});

for (const wrong of ['organizationId', 'targetId', 'code']) {
  test(`a signed notice with mismatched ${wrong} cannot enter business reconciliation`, async () => {
    const c = await configured();
    try {
      const env = { ...c.env, APP_URL: ORIGIN };
      const nativeId = targetId(
        c.config.workspaceId,
        c.source.ids.org,
        'issues',
        c.source.ids.issue,
      );
      const before = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
      const upstream = sourceServer(c);
      const identity = {
        appOrigin: ORIGIN,
        organizationId: c.source.ids.org,
        sourceId: c.source.ids.issue,
        targetId: nativeId,
        code: before.key,
        secret: env.LINEAR_WEBHOOK_SECRET,
      };
      identity[wrong] = wrong === 'code' ? 'SRC-9999' : crypto.randomUUID();
      upstream.record.description = createMigrationNotice(
        'Do not import this unmatched body',
        identity,
      );
      upstream.record.updatedAt = '2026-10-14T19:00:00.000Z';
      const queued = await c.f.db.transaction((tx) =>
        enqueueSyncJob(
          tx,
          c.config.workspaceId,
          { kind: 'entity', collection: 'issues', sourceId: c.source.ids.issue, side: 'source' },
          'mismatched-notice-' + wrong,
        ),
      );
      const result = await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
        fetcher: upstream.fetcher,
      });
      expect(result.status).toBe('failed');
      const after = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
      expect(after.description).toBe(before.description);
      expect(after.version).toBe(before.version);
      expect(upstream.writes).toBe(0);
    } finally {
      await c.f.close();
    }
  });
}

test('authenticated HTTP backfill apply returns its committed queue receipt, not a post-commit 500', async () => {
  const c = await configured();
  try {
    const { createApp } = await import('../../packages/server/app.mjs');
    const app = createApp({ db: c.f.db, env: c.env, logger: { error() {} } });
    const response = await app.fetch(
      new Request(c.env.APP_URL + '/api/v1/sync/linear/migration-notices', {
        method: 'POST',
        headers: {
          cookie: c.f.session,
          origin: c.env.APP_URL,
          'x-tickets-csrf': '1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ apply: true, passId: crypto.randomUUID(), limit: 50 }),
      }),
    );
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.applied).toBe(true);
    expect(result.planned.length).toBeGreaterThan(0);
    for (const planned of result.planned) {
      const row = await c.f.db.transaction((tx) =>
        tx.one('SELECT status,payload FROM outbox WHERE id=?', [planned.jobId]),
      );
      expect(row.status).toBe('pending');
      expect(JSON.parse(row.payload).action).toBe('migration-notice');
    }
  } finally {
    await c.f.close();
  }
});

for (const [label, noticeOrigin, codeLink, canonical] of [
  ['predecessor code link', ORIGIN, true, false],
  ['predecessor source link', ORIGIN, false, false],
  ['canonical code link', 'https://tasks.glide.vc', true, false],
  ['canonical source link', 'https://tasks.glide.vc', false, true],
]) {
  test('backfill records the observed notice without rewriting a ' + label, async () => {
    const c = await configured();
    try {
      const env = {
        ...c.env,
        APP_URL: 'https://tasks.glide.vc',
        LINEAR_LEGACY_APP_ORIGIN: ORIGIN,
      };
      const nativeId = targetId(
        c.config.workspaceId,
        c.source.ids.org,
        'issues',
        c.source.ids.issue,
      );
      const native = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
      const upstream = sourceServer(c);
      const identity = {
        appOrigin: noticeOrigin,
        organizationId: c.source.ids.org,
        sourceId: c.source.ids.issue,
        targetId: nativeId,
        code: native.key,
        secret: env.LINEAR_WEBHOOK_SECRET,
      };
      upstream.record.description = createMigrationNotice(upstream.record.description, identity);
      if (codeLink)
        upstream.record.description = upstream.record.description
          .replace('[Open task in Tasks-app]', '[' + identity.code + ']')
          .replaceAll(
            '/tasks/source/linear/' + identity.organizationId + '/' + identity.sourceId,
            '/tasks/' + identity.code,
          );
      upstream.record.updatedAt = '2026-11-07T11:00:00.000Z';
      const originalDescription = upstream.record.description;
      const plan = await c.f.db.transaction((tx) =>
        planMigrationNotices(tx, c.actor, env, { apply: true, passId: crypto.randomUUID() }),
      );
      const planned = plan.planned.find((item) => item.sourceId === c.source.ids.issue);
      const job = await claimSyncJob(c.f.db, env, planned.jobId, c.config.generation);
      const result = await applyMigrationNotice(c.f.db, env, job, { fetcher: upstream.fetcher });
      const receipt = await c.f.db.transaction((tx) =>
        readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
      );
      expect(upstream.writes).toBe(0);
      expect(upstream.record.description).toBe(originalDescription);
      expect(result).toMatchObject({
        written: false,
        canonical,
        noticeOrigin,
        noticeLinkFormat: codeLink ? 'task-code-v1' : 'linear-source-identity-v1',
      });
      expect(receipt.phase).toBe(canonical ? 'verified' : 'legacy-verified');
      expect(receipt.canonical).toBe(canonical);
      expect(receipt.identity.appOrigin).toBe(noticeOrigin);
      expect(receipt.identity.linkFormat).toBe(result.noticeLinkFormat);
      expect(receipt.identity.targetId).toBe(nativeId);
      const noticeJobIds = async () => {
        const rows = await c.f.db.transaction((tx) =>
          tx.all("SELECT id,payload FROM outbox WHERE workspace_id=? AND provider='linear'", [
            c.config.workspaceId,
          ]),
        );
        return rows
          .filter((row) => {
            const payload = JSON.parse(row.payload);
            return payload.action === 'migration-notice' && payload.sourceId === c.source.ids.issue;
          })
          .map((row) => row.id)
          .sort();
      };
      const scheduledBefore = await noticeJobIds();
      for (let attempt = 0; attempt < 2; attempt++) {
        const event = await c.f.db.transaction((tx) =>
          enqueueSyncJob(
            tx,
            c.config.workspaceId,
            {
              kind: 'entity',
              collection: 'issues',
              sourceId: c.source.ids.issue,
              side: 'source',
            },
            'notice-reconciliation-' + label + '-' + attempt,
          ),
        );
        const reconciled = await reconcileEntityJob(c.f.db, env, event.id, c.config.generation, {
          fetcher: upstream.fetcher,
        });
        expect(reconciled.status).toBe('converged');
      }
      expect(await noticeJobIds()).toEqual(scheduledBefore);
      expect(upstream.writes).toBe(0);
      expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data.version).toBe(
        native.version,
      );
      const repeated = await c.f.db.transaction((tx) =>
        enqueueSyncJob(
          tx,
          c.config.workspaceId,
          {
            kind: 'entity',
            collection: 'issues',
            sourceId: c.source.ids.issue,
            targetId: nativeId,
            action: 'migration-notice',
            side: 'source',
          },
          'repeat-observed-notice-' + label,
        ),
      );
      const repeatJob = await claimSyncJob(c.f.db, env, repeated.id, c.config.generation);
      expect(
        await applyMigrationNotice(c.f.db, env, repeatJob, { fetcher: upstream.fetcher }),
      ).toEqual(result);
      const finalReceipt = await c.f.db.transaction((tx) =>
        readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
      );
      expect(finalReceipt.phase).toBe(canonical ? 'verified' : 'legacy-verified');
      expect(finalReceipt.canonical).toBe(canonical);
      expect(finalReceipt.identity).toEqual(receipt.identity);
      expect(upstream.writes).toBe(0);
      expect(upstream.record.description).toBe(originalDescription);
    } finally {
      await c.f.close();
    }
  });
}

for (const mismatch of ['origin', 'link-format', 'business-body']) {
  test('worker retries preserve a contradicted notice write for ' + mismatch, async () => {
    const c = await configured();
    try {
      const env = {
        ...c.env,
        APP_URL: 'https://tasks.glide.vc',
        LINEAR_LEGACY_APP_ORIGIN: ORIGIN,
      };
      const nativeId = targetId(
        c.config.workspaceId,
        c.source.ids.org,
        'issues',
        c.source.ids.issue,
      );
      const native = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
      const upstream = sourceServer(c);
      const businessBody = upstream.record.description;
      const fetcher = async (url, options) => {
        const response = await upstream.fetcher(url, options);
        if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
          upstream.record.description = createMigrationNotice(
            mismatch === 'business-body' ? 'Unexpected changed body' : businessBody,
            {
              appOrigin: mismatch === 'origin' ? ORIGIN : env.APP_URL,
              organizationId: c.source.ids.org,
              sourceId: c.source.ids.issue,
              targetId: nativeId,
              code: native.key,
              secret: env.LINEAR_WEBHOOK_SECRET,
            },
          );
          if (mismatch === 'link-format')
            upstream.record.description = upstream.record.description
              .replace('[Open task in Tasks-app]', '[' + native.key + ']')
              .replaceAll(
                '/tasks/source/linear/' + c.source.ids.org + '/' + c.source.ids.issue,
                '/tasks/' + native.key,
              );
        }
        return response;
      };
      const queued = await c.f.db.transaction((tx) =>
        enqueueSyncJob(
          tx,
          c.config.workspaceId,
          {
            kind: 'entity',
            collection: 'issues',
            sourceId: c.source.ids.issue,
            targetId: nativeId,
            action: 'migration-notice',
            side: 'source',
          },
          'bad-notice-readback-' + mismatch,
        ),
      );
      let pendingReceipt;
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1)
          await c.f.db.transaction((tx) =>
            tx.exec('UPDATE outbox SET next_attempt_at=? WHERE id=?', [
              '2000-01-01T00:00:00.000Z',
              queued.id,
            ]),
          );
        const result = await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
          fetcher,
        });
        const expectedCode =
          attempt === 1 ? 'NOTICE_READBACK_MISMATCH' : 'NOTICE_WRITE_OUTCOME_UNKNOWN';
        expect(result).toEqual({ status: 'failed', code: expectedCode });
        const receipt = await c.f.db.transaction((tx) =>
          readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
        );
        expect(receipt.phase).toBe('writing');
        if (pendingReceipt) expect(receipt).toEqual(pendingReceipt);
        else pendingReceipt = receipt;
        const persisted = await c.f.db.transaction((tx) =>
          tx.one('SELECT status,attempts,last_error FROM outbox WHERE id=?', [queued.id]),
        );
        expect(persisted).toMatchObject({
          status: 'pending',
          attempts: attempt,
          last_error: expectedCode,
        });
        expect(upstream.writes).toBe(1);
      }
      // A later verified source correction can resolve the existing intent
      // without repeating the upstream write or losing its original body.
      upstream.record.description = createMigrationNotice(businessBody, {
        appOrigin: env.APP_URL,
        organizationId: c.source.ids.org,
        sourceId: c.source.ids.issue,
        targetId: nativeId,
        code: native.key,
        secret: env.LINEAR_WEBHOOK_SECRET,
      });
      await c.f.db.transaction((tx) =>
        tx.exec('UPDATE outbox SET next_attempt_at=? WHERE id=?', [
          '2000-01-01T00:00:00.000Z',
          queued.id,
        ]),
      );
      const recovered = await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
        fetcher,
      });
      expect(recovered).toMatchObject({ written: true, canonical: true, marked: true });
      const finalReceipt = await c.f.db.transaction((tx) =>
        readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
      );
      expect(finalReceipt.phase).toBe('verified');
      expect(finalReceipt.sourceBefore).toEqual(pendingReceipt.sourceBefore);
      const finished = await c.f.db.transaction((tx) =>
        tx.one('SELECT status,attempts FROM outbox WHERE id=?', [queued.id]),
      );
      expect(finished).toMatchObject({ status: 'done', attempts: 4 });
      expect(upstream.writes).toBe(1);
    } finally {
      await c.f.close();
    }
  });
}

test('backfill rejects a path-bearing APP_URL before any source access or write', async () => {
  const c = await configured();
  try {
    const env = { ...c.env, APP_URL: 'https://tasks.glide.vc/path' };
    const planned = await c.f.db.transaction((tx) =>
      planMigrationNotices(tx, c.actor, env, { apply: true, passId: crypto.randomUUID() }),
    );
    const selected = planned.planned.find((item) => item.sourceId === c.source.ids.issue);
    const result = await reconcileEntityJob(c.f.db, env, selected.jobId, c.config.generation, {
      fetcher: async () => {
        throw new Error('Source must not be contacted');
      },
    });
    expect(result).toEqual({ status: 'failed', code: 'SYNC_MIGRATION_NOTICE_INVALID' });
    const receipt = await c.f.db.transaction((tx) =>
      readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
    );
    expect(receipt).toBeNull();
  } finally {
    await c.f.close();
  }
});

async function rejectedNoticeFixture(label, source) {
  const c = await configured(source);
  const env = { ...c.env, APP_URL: 'https://tasks.glide.vc' };
  const nativeId = targetId(c.config.workspaceId, c.source.ids.org, 'issues', c.source.ids.issue);
  const upstream = sourceServer(c);
  const queued = await c.f.db.transaction((tx) =>
    enqueueSyncJob(
      tx,
      c.config.workspaceId,
      {
        kind: 'entity',
        collection: 'issues',
        sourceId: c.source.ids.issue,
        targetId: nativeId,
        action: 'migration-notice',
        side: 'source',
      },
      'rejected-notice-' + label,
    ),
  );
  const receipt = () =>
    c.f.db.transaction((tx) =>
      readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
    );
  const retryNow = () =>
    c.f.db.transaction((tx) =>
      tx.exec('UPDATE outbox SET next_attempt_at=? WHERE id=?', [
        '2000-01-01T00:00:00.000Z',
        queued.id,
      ]),
    );
  return { c, env, nativeId, upstream, queued, receipt, retryNow };
}

test('worker recovers a rejected notice mutation without losing its original body', async () => {
  const { c, env, nativeId, upstream, queued, receipt, retryNow } =
    await rejectedNoticeFixture('recover');
  try {
    const original = { ...upstream.record };
    const native = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite') && ++mutations === 1)
        return rejectedRateLimit('0');
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    expect(upstream.record).toEqual(original);
    const pending = await receipt();
    expect(pending.phase).toBe('writing');
    expect(pending.sourceBefore.description).toBe(original.description);
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toMatchObject({ marked: true, canonical: true, written: true });
    expect(mutations).toBe(2);
    expect(upstream.writes).toBe(1);
    expect(pending.writeRejection).toMatchObject({
      code: 'SOURCE_RATE_LIMITED',
      httpStatus: 429,
    });
    const verified = await receipt();
    expect(verified.phase).toBe('verified');
    expect(verified.sourceBefore).toEqual(pending.sourceBefore);
    const parsed = readMigrationNotice(upstream.record.description, {
      appOrigin: env.APP_URL,
      organizationId: c.source.ids.org,
      sourceId: c.source.ids.issue,
      targetId: nativeId,
      secret: env.LINEAR_WEBHOOK_SECRET,
    });
    expect(parsed.body).toBe(original.description);
    expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(native);
    expect(
      await c.f.db.transaction((tx) =>
        tx.one('SELECT status,attempts FROM outbox WHERE id=?', [queued.id]),
      ),
    ).toMatchObject({ status: 'done', attempts: 2 });
  } finally {
    await c.f.close();
  }
});

test('a new backfill pass respects the persisted mutation Retry-After before source access', async () => {
  const { c, env, nativeId, upstream, queued, receipt } =
    await rejectedNoticeFixture('retry-after');
  try {
    let requests = 0;
    let mutations = 0;
    const fetcher = async (url, options) => {
      requests++;
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        return rejectedRateLimit('60');
      }
      return upstream.fetcher(url, options);
    };
    const started = Date.now();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    const pending = await receipt();
    const firstRequests = requests;
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'not-claimed' });
    const another = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.config.workspaceId,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: c.source.ids.issue,
          targetId: nativeId,
          action: 'migration-notice',
          side: 'source',
        },
        'new-pass-before-source-retry-after',
      ),
    );
    expect(
      await reconcileEntityJob(c.f.db, env, another.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    expect(requests).toBe(firstRequests);
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(0);
    expect(await receipt()).toEqual(pending);
    expect(Date.parse(pending.writeRejection.retryAt)).toBeGreaterThanOrEqual(started + 60000);
    const repeated = await c.f.db.transaction((tx) =>
      tx.one('SELECT status,attempts,last_error,next_attempt_at FROM outbox WHERE id=?', [
        another.id,
      ]),
    );
    expect(repeated).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'SOURCE_RATE_LIMITED',
    });
    expect(Date.parse(repeated.next_attempt_at)).toBeGreaterThanOrEqual(started + 60000);
  } finally {
    await c.f.close();
  }
});

test('an unknown mutation outcome cannot be retried merely because its source looks unchanged', async () => {
  const { c, env, upstream, queued, receipt, retryNow } =
    await rejectedNoticeFixture('unknown-outcome');
  try {
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        return new Response('', { status: 503 });
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const pending = await receipt();
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(0);
    expect(pending.writeRejection).toBeUndefined();
    expect(await receipt()).toEqual(pending);
  } finally {
    await c.f.close();
  }
});

test('a proven rejected write replans around fresh source edits without adopting a native baseline', async () => {
  const { c, env, nativeId, upstream, queued, receipt, retryNow } =
    await rejectedNoticeFixture('changed-source');
  try {
    const nativeBefore = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        if (mutations === 1) return rejectedRateLimit('0');
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    const pending = await receipt();
    const freshBody = 'Business edit after the rejected mutation';
    upstream.record.description = freshBody;
    upstream.record.updatedAt = '2026-11-07T14:00:00.000Z';
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toMatchObject({ marked: true, canonical: true, written: true });
    expect(mutations).toBe(2);
    expect(upstream.writes).toBe(1);
    const parsed = readMigrationNotice(upstream.record.description, {
      appOrigin: env.APP_URL,
      organizationId: c.source.ids.org,
      sourceId: c.source.ids.issue,
      targetId: nativeId,
      secret: env.LINEAR_WEBHOOK_SECRET,
    });
    expect(parsed.body).toBe(freshBody);
    const verified = await receipt();
    expect(verified.phase).toBe('verified');
    expect(verified.sourceBefore).toEqual(pending.sourceBefore);
    expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(nativeBefore);
  } finally {
    await c.f.close();
  }
});

for (const alreadyCanonical of [false, true]) {
  test(
    'a proven rejection preserves fresh media with canonical notice=' + alreadyCanonical,
    async () => {
      const { c, env, nativeId, upstream, queued, receipt, retryNow } = await rejectedNoticeFixture(
        'fresh-media-' + alreadyCanonical,
      );
      try {
        const nativeBefore = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
        let mutations = 0;
        const fetcher = async (url, options) => {
          if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
            mutations++;
            if (mutations === 1) return rejectedRateLimit('0');
          }
          return upstream.fetcher(url, options);
        };
        expect(
          await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
        ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
        const pending = await receipt();
        const mediaBody = '![protected media](https://uploads.linear.app/fixture/image.png)';
        const description = alreadyCanonical
          ? createMigrationNotice(mediaBody, {
              appOrigin: env.APP_URL,
              organizationId: c.source.ids.org,
              sourceId: c.source.ids.issue,
              targetId: nativeId,
              code: upstream.record.identifier,
              secret: env.LINEAR_WEBHOOK_SECRET,
            })
          : mediaBody;
        upstream.record.description = description;
        upstream.record.updatedAt = '2026-11-07T17:00:00.000Z';
        await retryNow();
        const result = await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
          fetcher,
        });
        if (alreadyCanonical) {
          expect(result).toMatchObject({ marked: true, canonical: true, written: false });
          expect((await receipt()).phase).toBe('verified');
          expect((await receipt()).sourceBefore).toEqual(pending.sourceBefore);
        } else {
          expect(result).toEqual({
            status: 'failed',
            code: 'NOTICE_RICH_CONTENT_REQUIRES_OPERATOR',
          });
          expect(await receipt()).toEqual(pending);
        }
        expect(mutations).toBe(1);
        expect(upstream.writes).toBe(0);
        expect(upstream.record.description).toBe(description);
        expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(nativeBefore);
      } finally {
        await c.f.close();
      }
    },
  );
}

test('an ambiguous fresh retry preserves its own before body and refuses canonical-header-only recovery', async () => {
  const { c, env, nativeId, upstream, queued, receipt, retryNow } =
    await rejectedNoticeFixture('ambiguous-retry');
  try {
    const nativeBefore = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        if (mutations === 1) return rejectedRateLimit('0');
        if (mutations === 2) return new Response('', { status: 503 });
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    const rejected = await receipt();
    upstream.record.description = 'Fresh edit before the second attempt';
    upstream.record.updatedAt = '2026-11-07T14:00:00.000Z';
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const ambiguous = await receipt();
    expect(ambiguous.phase).toBe('writing');
    expect(ambiguous.writeRejection).toBeUndefined();
    expect(ambiguous.sourceBefore).toEqual(rejected.sourceBefore);
    expect(ambiguous.attemptBefore).toMatchObject({
      description: 'Fresh edit before the second attempt',
      updatedAt: '2026-11-07T14:00:00.000Z',
      code: upstream.record.identifier,
      notice: null,
    });
    const laterDescription = createMigrationNotice('Later business edit', {
      appOrigin: env.APP_URL,
      organizationId: c.source.ids.org,
      sourceId: c.source.ids.issue,
      targetId: nativeId,
      code: upstream.record.identifier,
      secret: env.LINEAR_WEBHOOK_SECRET,
    });
    upstream.record.description = laterDescription;
    upstream.record.updatedAt = '2026-11-07T15:00:00.000Z';
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(await receipt()).toEqual(ambiguous);
    expect(mutations).toBe(2);
    expect(upstream.writes).toBe(0);
    expect(upstream.record.description).toBe(laterDescription);
    expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(nativeBefore);
  } finally {
    await c.f.close();
  }
});

for (const status of [200, 400]) {
  test('worker recovers an errors-only GraphQL rate rejection with HTTP' + status, async () => {
    const { c, env, nativeId, upstream, queued, receipt, retryNow } =
      await rejectedNoticeFixture('graphql-rate-limit');
    try {
      const original = { ...upstream.record };
      const native = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
      let mutations = 0;
      const fetcher = async (url, options) => {
        if (JSON.parse(options.body).query.includes('MigrationNoticeWrite') && ++mutations === 1)
          return Response.json(
            { errors: [{ message: 'Rate limited', extensions: { code: 'RATELIMITED' } }] },
            { status, headers: { 'retry-after': '0' } },
          );
        return upstream.fetcher(url, options);
      };
      expect(
        await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
      ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
      expect(upstream.record).toEqual(original);
      const pending = await receipt();
      await retryNow();
      expect(
        await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
      ).toMatchObject({ marked: true, canonical: true, written: true });
      expect(mutations).toBe(2);
      expect(upstream.writes).toBe(1);
      expect(pending.writeRejection).toMatchObject({
        code: 'SOURCE_RATE_LIMITED',
        httpStatus: status,
        requestOutcome: 'rejected',
      });
      const verified = await receipt();
      expect(verified.phase).toBe('verified');
      expect(verified.sourceBefore).toEqual(pending.sourceBefore);
      const parsed = readMigrationNotice(upstream.record.description, {
        appOrigin: env.APP_URL,
        organizationId: c.source.ids.org,
        sourceId: c.source.ids.issue,
        targetId: nativeId,
        secret: env.LINEAR_WEBHOOK_SECRET,
      });
      expect(parsed.body).toBe(original.description);
      expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(native);
      expect(
        await c.f.db.transaction((tx) =>
          tx.one('SELECT status,attempts FROM outbox WHERE id=?', [queued.id]),
        ),
      ).toMatchObject({ status: 'done', attempts: 2 });
    } finally {
      await c.f.close();
    }
  });
}

test('a GraphQL rate rejection preserves Retry-After across a new pass', async () => {
  const { c, env, nativeId, upstream, queued, receipt } =
    await rejectedNoticeFixture('graphql-retry-after');
  try {
    let requests = 0;
    let mutations = 0;
    const fetcher = async (url, options) => {
      requests++;
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        return Response.json(
          { errors: [{ extensions: { code: 'RATELIMITED' } }] },
          { status: 400, headers: { 'retry-after': '60' } },
        );
      }
      return upstream.fetcher(url, options);
    };
    const started = Date.now();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    const pending = await receipt();
    const firstRequests = requests;
    const another = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.config.workspaceId,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: c.source.ids.issue,
          targetId: nativeId,
          action: 'migration-notice',
          side: 'source',
        },
        'new-pass-before-graphql-retry-after',
      ),
    );
    expect(
      await reconcileEntityJob(c.f.db, env, another.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    expect(requests).toBe(firstRequests);
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(0);
    expect(await receipt()).toEqual(pending);
    expect(Date.parse(pending.writeRejection.retryAt)).toBeGreaterThanOrEqual(started + 60000);
    const repeated = await c.f.db.transaction((tx) =>
      tx.one('SELECT status,attempts,last_error,next_attempt_at FROM outbox WHERE id=?', [
        another.id,
      ]),
    );
    expect(repeated).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'SOURCE_RATE_LIMITED',
    });
    expect(Date.parse(repeated.next_attempt_at)).toBeGreaterThanOrEqual(started + 60000);
  } finally {
    await c.f.close();
  }
});

for (const { label, result } of [
  {
    label: 'null data',
    result: {
      data: null,
      errors: [{ extensions: { code: 'RATELIMITED' } }],
    },
  },
  {
    label: 'an execution path',
    result: {
      errors: [{ path: ['issueUpdate'], extensions: { code: 'RATELIMITED' } }],
    },
  },
  {
    label: 'partial data',
    result: {
      data: { issueUpdate: { success: false, issue: null } },
      errors: [{ extensions: { code: 'RATELIMITED' } }],
    },
  },
  {
    label: 'mixed errors',
    result: {
      errors: [
        { extensions: { code: 'RATELIMITED' } },
        { extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      ],
    },
  },
]) {
  test('GraphQL rate errors with ' + label + ' do not authorize another mutation', async () => {
    const { c, env, upstream, queued, receipt, retryNow } = await rejectedNoticeFixture(
      'graphql-ambiguous-' + label,
    );
    try {
      let mutations = 0;
      const fetcher = async (url, options) => {
        if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
          mutations++;
          return Response.json(result, { status: 400, headers: { 'retry-after': '0' } });
        }
        return upstream.fetcher(url, options);
      };
      expect(
        await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
      ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
      const pending = await receipt();
      await retryNow();
      expect(
        await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
      ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
      expect(mutations).toBe(1);
      expect(upstream.writes).toBe(0);
      expect(pending.writeRejection).toBeUndefined();
      expect(await receipt()).toEqual(pending);
    } finally {
      await c.f.close();
    }
  });
}

test('a deadline after intent persistence retries only the mutation that was never sent', async () => {
  const { c, env, nativeId, upstream, queued, receipt, retryNow } =
    await rejectedNoticeFixture('unsent-deadline');
  try {
    const original = { ...upstream.record };
    const native = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    const deadline = Date.now() + 1000;
    let delayed = false;
    let mutations = 0;
    const delayedDb = {
      async transaction(callback, options) {
        const result = await c.f.db.transaction(callback, options);
        if (!delayed && (await receipt())?.phase === 'writing') {
          delayed = true;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, deadline - Date.now() + 10)),
          );
        }
        return result;
      },
    };
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) mutations++;
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(delayedDb, env, queued.id, c.config.generation, {
        fetcher,
        deadline,
      }),
    ).toEqual({ status: 'failed', code: 'SYNC_TIME_BUDGET' });
    expect(delayed).toBe(true);
    expect(mutations).toBe(0);
    expect(upstream.record).toEqual(original);
    const pending = await receipt();
    expect(pending.phase).toBe('writing');
    const freshBody = 'Fresh source edit after a proven unsent request';
    upstream.record.description = freshBody;
    upstream.record.updatedAt = '2026-11-07T16:00:00.000Z';
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toMatchObject({ marked: true, canonical: true, written: true });
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(1);
    expect(pending.writeRejection).toMatchObject({
      code: 'SYNC_TIME_BUDGET',
      requestOutcome: 'not-sent',
    });
    expect(
      readMigrationNotice(upstream.record.description, {
        appOrigin: env.APP_URL,
        organizationId: c.source.ids.org,
        sourceId: c.source.ids.issue,
        targetId: nativeId,
        secret: env.LINEAR_WEBHOOK_SECRET,
      }).body,
    ).toBe(freshBody);
    const verified = await receipt();
    expect(verified.phase).toBe('verified');
    expect(verified.sourceBefore).toEqual(pending.sourceBefore);
    expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(native);
    expect(
      await c.f.db.transaction((tx) =>
        tx.one('SELECT status,attempts FROM outbox WHERE id=?', [queued.id]),
      ),
    ).toMatchObject({ status: 'done', attempts: 2 });
  } finally {
    await c.f.close();
  }
});

test('a later deadline cannot authorize replay of an older unknown mutation', async () => {
  const { c, env, upstream, queued, receipt, retryNow } = await rejectedNoticeFixture(
    'older-unknown-before-deadline',
  );
  try {
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        return new Response('', { status: 503 });
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const pending = await receipt();
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
        fetcher,
        deadline: Date.now() - 1,
      }),
    ).toEqual({ status: 'failed', code: 'SYNC_TIME_BUDGET' });
    expect(await receipt()).toEqual(pending);
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(0);
    expect(await receipt()).toEqual(pending);
  } finally {
    await c.f.close();
  }
});

test('a readback deadline does not mark a sent mutation as safe to replay', async () => {
  const { c, env, upstream, queued, receipt, retryNow } =
    await rejectedNoticeFixture('readback-deadline');
  try {
    const original = upstream.record.description;
    const deadline = Date.now() + 1000;
    let mutations = 0;
    const fetcher = async (url, options) => {
      const response = await upstream.fetcher(url, options);
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, deadline - Date.now() + 10)),
        );
      }
      return response;
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
        fetcher,
        deadline,
      }),
    ).toEqual({ status: 'failed', code: 'SYNC_TIME_BUDGET' });
    const pending = await receipt();
    expect(pending.phase).toBe('writing');
    expect(pending.writeRejection).toBeUndefined();
    expect(pending.sourceBefore.description).toBe(original);
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(1);
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toMatchObject({ marked: true, canonical: true, written: true });
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(1);
    expect((await receipt()).sourceBefore).toEqual(pending.sourceBefore);
  } finally {
    await c.f.close();
  }
});

test('local notice validation fails before intent and recovers after signing configuration correction', async () => {
  const { c, env, nativeId, upstream, queued, receipt, retryNow } = await rejectedNoticeFixture(
    'invalid-signing-configuration',
  );
  try {
    const original = { ...upstream.record };
    const native = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    expect(
      await reconcileEntityJob(
        c.f.db,
        { ...env, LINEAR_WEBHOOK_SECRET: 'short' },
        queued.id,
        c.config.generation,
        { fetcher: upstream.fetcher },
      ),
    ).toEqual({ status: 'failed', code: 'SYNC_MIGRATION_NOTICE_INVALID' });
    expect(upstream.writes).toBe(0);
    expect(upstream.record).toEqual(original);
    expect(await receipt()).toBeNull();
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
        fetcher: upstream.fetcher,
      }),
    ).toMatchObject({ marked: true, canonical: true, written: true });
    expect(upstream.writes).toBe(1);
    expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(native);
    expect((await receipt()).sourceBefore.description).toBe(original.description);
  } finally {
    await c.f.close();
  }
});

async function movedNoticeFixture(label) {
  const source = sourceFixture();
  const team = crypto.randomUUID();
  const state = crypto.randomUUID();
  source.data.teams.push({ ...source.data.teams[0], id: team, key: 'ZZ' });
  source.data.workflowStates.push({
    ...source.data.workflowStates[0],
    id: state,
    team: { id: team },
  });
  source.manifest.counts.teams++;
  source.manifest.counts.workflowStates++;
  const setup = await rejectedNoticeFixture(label, source);
  const { c, env, nativeId, upstream } = setup;
  const nativeBefore = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
  const move = async (fetcher) => {
    upstream.record = {
      ...upstream.record,
      team: { id: team },
      state: { id: state },
      project: null,
      projectMilestone: null,
      identifier: 'ZZ-7',
      number: 7,
      updatedAt: '2026-11-07T16:01:00.000Z',
    };
    const job = await c.f.db.transaction((tx) =>
      enqueueSyncJob(
        tx,
        c.config.workspaceId,
        { kind: 'entity', collection: 'issues', side: 'source', sourceId: c.source.ids.issue },
        'verified-source-move-' + label,
      ),
    );
    expect(await reconcileEntityJob(c.f.db, env, job.id, c.config.generation, { fetcher })).toEqual(
      { status: 'converged' },
    );
    const after = (await c.f.request('GET', '/api/v1/issues/' + nativeId)).data;
    expect(after.id).toBe(nativeBefore.id);
    expect(after.key).toBe('ZZ-7');
    expect(after.team_id).toBe(targetId(c.config.workspaceId, c.source.ids.org, 'teams', team));
    return after;
  };
  const identity = {
    appOrigin: env.APP_URL,
    organizationId: c.source.ids.org,
    sourceId: c.source.ids.issue,
    targetId: nativeId,
    code: nativeBefore.key,
    secret: env.LINEAR_WEBHOOK_SECRET,
  };
  return { ...setup, nativeBefore, move, identity };
}

for (const scenario of [
  'lost response',
  'rejected refresh',
  'already current notice',
  'rejected before move',
]) {
  test('pending notice recovery follows a real source move after ' + scenario, async () => {
    const { c, env, nativeId, upstream, queued, receipt, retryNow, nativeBefore, move, identity } =
      await movedNoticeFixture('recovery-' + scenario);
    try {
      const originalBody = upstream.record.description;
      const comments = await c.f.db.transaction((tx) =>
        tx.all('SELECT * FROM comments WHERE issue_id=? ORDER BY id', [nativeId]),
      );
      let mutations = 0;
      const fetcher = async (url, options) => {
        if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
          mutations++;
          if (
            (scenario === 'rejected before move' && mutations === 1) ||
            (scenario === 'rejected refresh' && mutations === 2)
          )
            return rejectedRateLimit('0');
          await upstream.fetcher(url, options);
          upstream.record.updatedAt =
            mutations === 1
              ? '2026-11-07T16:00:01.000Z'
              : '2026-11-07T16:02:0' + mutations + '.000Z';
          if (mutations === 1) throw new TypeError('Synthetic lost mutation response');
          return Response.json({
            data: { issueUpdate: { success: true, issue: upstream.record } },
          });
        }
        return upstream.fetcher(url, options);
      };
      expect(
        await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
      ).toEqual({
        status: 'failed',
        code: scenario === 'rejected before move' ? 'SOURCE_RATE_LIMITED' : 'SYNC_TRANSIENT_ERROR',
      });
      const pending = await receipt();
      expect(pending.phase).toBe('writing');
      const afterMove = await move(fetcher);
      expect(afterMove.description).toBe(nativeBefore.description);
      expect(afterMove.title).toBe(nativeBefore.title);
      expect(
        await c.f.db.transaction((tx) =>
          tx.all('SELECT * FROM comments WHERE issue_id=? ORDER BY id', [nativeId]),
        ),
      ).toEqual(comments);
      expect(await receipt()).toEqual(pending);
      if (scenario === 'already current notice') {
        upstream.record.description = createMigrationNotice(originalBody, {
          ...identity,
          code: 'ZZ-7',
        });
        upstream.record.updatedAt = '2026-11-07T16:03:00.000Z';
      }
      await retryNow();
      const result = await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, {
        fetcher,
      });
      if (scenario === 'rejected refresh') {
        expect(result).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
        expect((await receipt()).sourceBefore).toEqual(pending.sourceBefore);
        await retryNow();
        expect(
          await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
        ).toMatchObject({ marked: true, canonical: true, written: true });
      } else {
        expect(result).toMatchObject({ marked: true, canonical: true, written: true });
      }
      const verified = await receipt();
      expect(verified.phase).toBe('verified');
      expect(verified.identity.code).toBe('ZZ-7');
      expect(verified.sourceBefore).toEqual(pending.sourceBefore);
      const parsed = readMigrationNotice(upstream.record.description, {
        ...identity,
        code: 'ZZ-7',
      });
      expect(parsed.notice.code).toBe('ZZ-7');
      expect(parsed.body).toBe(originalBody);
      expect(upstream.writes).toBe(
        scenario === 'already current notice' || scenario === 'rejected before move' ? 1 : 2,
      );
      expect(mutations).toBe(
        scenario === 'already current notice' ? 1 : scenario === 'rejected refresh' ? 3 : 2,
      );
      const mutationCount = mutations;
      const repeated = await c.f.db.transaction((tx) =>
        planMigrationNotices(tx, c.actor, env, { apply: true, passId: crypto.randomUUID() }),
      );
      const next = repeated.planned.find((item) => item.sourceId === c.source.ids.issue);
      expect(
        await reconcileEntityJob(c.f.db, env, next.jobId, c.config.generation, { fetcher }),
      ).toMatchObject({ marked: true, canonical: true, written: false });
      expect(mutations).toBe(mutationCount);
      expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(afterMove);
    } finally {
      await c.f.close();
    }
  });
}

test('a real source move cannot resolve an unknown notice write over changed business content', async () => {
  const { c, env, upstream, queued, receipt, retryNow, move, identity } = await movedNoticeFixture(
    'changed-body-after-lost-response',
  );
  try {
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        await upstream.fetcher(url, options);
        throw new TypeError('Synthetic lost mutation response');
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SYNC_TRANSIENT_ERROR' });
    const pending = await receipt();
    const changedBody = 'Business content changed after the lost notice response';
    upstream.record.description = createMigrationNotice(changedBody, identity);
    expect((await move(fetcher)).description).toBe(changedBody);
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(1);
    expect(await receipt()).toEqual(pending);
    expect(readMigrationNotice(upstream.record.description, identity).body).toBe(changedBody);
  } finally {
    await c.f.close();
  }
});

test('an old signed notice cannot resolve an unknown current-code refresh attempt', async () => {
  const { c, env, nativeId, upstream, queued, receipt, retryNow, move, identity } =
    await movedNoticeFixture('unknown-current-code-refresh');
  try {
    const originalBody = upstream.record.description;
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        if (mutations === 2) return new Response('', { status: 503 });
        await upstream.fetcher(url, options);
        upstream.record.updatedAt = '2026-11-07T16:00:01.000Z';
        throw new TypeError('Synthetic lost original mutation response');
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SYNC_TRANSIENT_ERROR' });
    const originalPending = await receipt();
    const afterMove = await move(fetcher);
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const currentPending = await receipt();
    expect(currentPending.phase).toBe('writing');
    expect(currentPending.identity.code).toBe('ZZ-7');
    expect(currentPending.attemptBefore.code).toBe('ZZ-7');
    expect(currentPending.attemptBefore.notice.code).toBe(identity.code);
    expect(currentPending.sourceBefore).toEqual(originalPending.sourceBefore);
    expect(currentPending.writeRejection).toBeUndefined();
    const observed = readMigrationNotice(upstream.record.description, identity);
    expect(observed.notice.code).toBe(identity.code);
    expect(observed.body).toBe(originalBody);
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    const planned = await c.f.db.transaction((tx) =>
      planMigrationNotices(tx, c.actor, env, { apply: true, passId: crypto.randomUUID() }),
    );
    const next = planned.planned.find((item) => item.sourceId === c.source.ids.issue);
    expect(
      await reconcileEntityJob(c.f.db, env, next.jobId, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(mutations).toBe(2);
    expect(upstream.writes).toBe(1);
    expect(await receipt()).toEqual(currentPending);
    expect((await c.f.request('GET', '/api/v1/issues/' + nativeId)).data).toEqual(afterMove);
  } finally {
    await c.f.close();
  }
});

test('a pending notice identity change is reported without sending another mutation', async () => {
  const { c, env, upstream, queued, receipt, retryNow } = await rejectedNoticeFixture(
    'changed-pending-identity',
  );
  try {
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        return new Response('', { status: 503 });
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const pending = await receipt();
    await retryNow();
    expect(
      await reconcileEntityJob(
        c.f.db,
        { ...env, APP_URL: 'https://moved.example.test' },
        queued.id,
        c.config.generation,
        { fetcher },
      ),
    ).toEqual({ status: 'failed', code: 'NOTICE_PENDING_IDENTITY_CHANGED' });
    expect(mutations).toBe(1);
    expect(await receipt()).toEqual(pending);
  } finally {
    await c.f.close();
  }
});

test('an unproven stored HTTP429 status cannot authorize a repeated mutation', async () => {
  const { c, env, upstream, queued, receipt, retryNow } = await rejectedNoticeFixture(
    'unproven-stored-rejection',
  );
  try {
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite') && ++mutations === 1)
        return new Response('', { status: 503 });
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const pending = await receipt();
    const unproven = {
      ...pending,
      writeRejection: {
        code: 'SOURCE_RATE_LIMITED',
        httpStatus: 429,
        retryAt: '2000-01-01T00:00:00.000Z',
      },
    };
    await c.f.db.transaction((tx) =>
      writeEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue, unproven),
    );
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(mutations).toBe(1);
    expect(upstream.writes).toBe(0);
    expect(await receipt()).toEqual(unproven);
  } finally {
    await c.f.close();
  }
});

function rejectedRateLimit(delay = '0') {
  return Response.json(
    { errors: [{ extensions: { code: 'RATELIMITED' } }] },
    {
      status: 429,
      headers: { 'retry-after': delay },
    },
  );
}

test('a proven rejected notice can recover after an unrelated source update', async () => {
  const { c, env, upstream, queued, retryNow } =
    await rejectedNoticeFixture('unrelated-source-update');
  try {
    let mutations = 0;
    const business = upstream.record.description;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite') && ++mutations === 1)
        return rejectedRateLimit();
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    upstream.record.priority = 1;
    upstream.record.updatedAt = '2026-11-13T19:00:00.000Z';
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toMatchObject({ canonical: true, written: true });
    expect(mutations).toBe(2);
    expect(upstream.record.priority).toBe(1);
    expect(upstream.record.description).toContain(business);
  } finally {
    await c.f.close();
  }
});

test('a bare HTTP429 cannot prove a notice mutation was rejected', async () => {
  const { c, env, upstream, queued, receipt, retryNow } =
    await rejectedNoticeFixture('bare-http429');
  try {
    let mutations = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        mutations++;
        return new Response('', { status: 429, headers: { 'retry-after': '0' } });
      }
      return upstream.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_RATE_LIMITED' });
    const pending = await receipt();
    expect(pending.writeRejection).toBeUndefined();
    await retryNow();
    expect(
      await reconcileEntityJob(c.f.db, env, queued.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(mutations).toBe(1);
    expect(await receipt()).toEqual(pending);
  } finally {
    await c.f.close();
  }
});
