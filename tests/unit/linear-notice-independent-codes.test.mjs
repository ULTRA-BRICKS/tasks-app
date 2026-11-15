import assert from 'node:assert/strict';
import { test, expect } from 'bun:test';
import { configured } from './linear-live-queue.test.mjs';
import { canonical, targetId } from '../../packages/imports/linear-source.mjs';
import {
  applyMigrationNotice,
  planMigrationNotices,
} from '../../packages/server/modules/linear-live/notice-backfill.mjs';
import { reconcileEntityJob } from '../../packages/server/modules/linear-live/engine.mjs';
import { hmac } from '../../packages/server/core/crypto.mjs';
import {
  verifySourceWebhook,
  receiveSourceWebhook,
} from '../../packages/server/modules/linear-live/webhook.mjs';
import {
  createMigrationNotice,
  readMigrationNotice,
  mappedNoticeVerifier,
} from '../../packages/server/modules/linear-live/migration-notice.mjs';
import {
  enqueueSyncJob,
  claimSyncJob,
  readEntityState,
} from '../../packages/server/modules/linear-live/store.mjs';

const ORIGIN = 'https://tasks.glide.vc';
async function independentCodes() {
  const c = await configured();
  const nativeId = targetId(c.config.workspaceId, c.source.ids.org, 'issues', c.source.ids.issue);
  await c.f.db.transaction((tx) =>
    tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
      'SRC-595',
      595,
      c.config.workspaceId,
      nativeId,
    ]),
  );
  return { ...c, nativeId, env: { ...c.env, APP_URL: ORIGIN } };
}
async function nativeRow(c) {
  return c.f.db.transaction((tx) =>
    tx.one('SELECT * FROM issues WHERE workspace_id=? AND id=?', [
      c.config.workspaceId,
      c.nativeId,
    ]),
  );
}
async function noticeJob(c, key = crypto.randomUUID()) {
  const queued = await c.f.db.transaction((tx) =>
    enqueueSyncJob(
      tx,
      c.config.workspaceId,
      {
        kind: 'entity',
        collection: 'issues',
        side: 'source',
        action: 'migration-notice',
        noticeMode: 'explicit',
        sourceId: c.source.ids.issue,
        targetId: c.nativeId,
      },
      'independent-codes:' + key,
    ),
  );
  return claimSyncJob(c.f.db, c.env, queued.id, c.config.generation);
}
function sourceServer(c, hook = async () => {}) {
  const state = {
    record: structuredClone(c.source.data.issues.find((r) => r.id === c.source.ids.issue)),
    writes: 0,
    reads: 0,
  };
  state.fetcher = async (_url, options) => {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('SyncOrganization'))
      return Response.json({ data: { organization: { id: c.source.ids.org } } });
    if (query.includes('MigrationNoticeWrite')) {
      expect(Object.keys(variables.input)).toEqual(['description']);
      state.writes++;
      state.record = {
        ...state.record,
        description: variables.input.description,
        updatedAt: '2026-11-13T20:00:00.000Z',
      };
      await hook('write', state);
      return Response.json({ data: { issueUpdate: { success: true, issue: state.record } } });
    }
    if (query.includes('SyncEntity')) {
      state.reads++;
      await hook('read', state);
      return Response.json({ data: { issue: state.record } });
    }
    throw Error('Unexpected source operation');
  };
  return state;
}
function identity(c) {
  return {
    appOrigin: ORIGIN,
    organizationId: c.source.ids.org,
    sourceId: c.source.ids.issue,
    targetId: c.nativeId,
    code: 'SRC-7',
    secret: c.env.LINEAR_WEBHOOK_SECRET,
  };
}

test('notice-only independent native keys preserve both identities and all native fields', async () => {
  const c = await independentCodes();
  try {
    const before = await nativeRow(c),
      source = sourceServer(c);
    const original = structuredClone(source.record);
    const result = await applyMigrationNotice(c.f.db, c.env, await noticeJob(c), {
      fetcher: source.fetcher,
    });
    expect(result).toMatchObject({
      marked: true,
      canonical: true,
      written: true,
      code: 'SRC-7',
      nativeCode: 'SRC-595',
    });
    const parsed = readMigrationNotice(source.record.description, identity(c));
    expect(parsed.notice).toMatchObject({
      sourceId: c.source.ids.issue,
      targetId: c.nativeId,
      code: 'SRC-7',
    });
    expect(parsed.body).toBe(original.description);
    expect(source.record.description).toContain(
      '[Open task in Tasks-app](' + ORIGIN + '/tasks/source/linear/',
    );
    expect(source.record.description).not.toContain('[SRC-7]');
    expect(source.record.description).not.toContain('SRC-595');
    expect({
      ...source.record,
      description: original.description,
      updatedAt: original.updatedAt,
    }).toEqual(original);
    expect(await nativeRow(c)).toEqual(before);
    const second = await applyMigrationNotice(c.f.db, c.env, await noticeJob(c), {
      fetcher: source.fetcher,
    });
    expect(second).toMatchObject({
      marked: true,
      canonical: true,
      written: false,
      code: 'SRC-7',
      nativeCode: 'SRC-595',
    });
    expect(source.writes).toBe(1);
    expect(await nativeRow(c)).toEqual(before);
  } finally {
    await c.f.close();
  }
});

test('canonical notice uses a neutral target label and keeps its signed Linear code', () => {
  const value = {
    appOrigin: ORIGIN,
    organizationId: '11111111-1111-4111-8111-111111111111',
    sourceId: '22222222-2222-4222-8222-222222222222',
    targetId: '33333333-3333-4333-8333-333333333333',
    code: 'GL-536',
    secret: 'synthetic-only-signing-key',
  };
  const body = createMigrationNotice('Business content', value);
  expect(body).toStartWith('> **Managed in Tasks-app** — [Open task in Tasks-app](');
  expect(readMigrationNotice(body, value).notice.code).toBe('GL-536');
});

test('ordinary reconciliation still rejects unequal native and source codes', async () => {
  const c = await independentCodes();
  try {
    const source = sourceServer(c);
    const notice = readMigrationNotice(
      createMigrationNotice(source.record.description, identity(c)),
      identity(c),
    ).notice;
    await assert.rejects(
      mappedNoticeVerifier(c.f.db, c.config)([{ record: source.record, notice }]),
      (error) =>
        error.code === 'SYNC_MIGRATION_NOTICE_INVALID' &&
        error.message === 'Source and native task codes differ',
    );
  } finally {
    await c.f.close();
  }
});

for (const moment of ['read', 'write'])
  test(
    'notice-only independent key operation retains a concurrent native edit during ' + moment,
    async () => {
      const c = await independentCodes();
      try {
        let changed = false;
        const source = sourceServer(c, async (stage) => {
          if (!changed && stage === moment) {
            changed = true;
            await c.f.db.transaction((tx) =>
              tx.exec('UPDATE issues SET title=?,version=version+1 WHERE workspace_id=? AND id=?', [
                'Concurrent native title',
                c.config.workspaceId,
                c.nativeId,
              ]),
            );
          }
        });
        await assert.rejects(
          applyMigrationNotice(c.f.db, c.env, await noticeJob(c), { fetcher: source.fetcher }),
          (error) => error.code === 'VERSION_CONFLICT',
        );
        expect((await nativeRow(c)).title).toBe('Concurrent native title');
        expect(source.writes).toBe(moment === 'write' ? 1 : 0);
        const receipt = await c.f.db.transaction((tx) =>
          readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
        );
        if (moment === 'write') expect(receipt.phase).toBe('writing');
        else expect(receipt).toBeNull();
      } finally {
        await c.f.close();
      }
    },
  );

test('notice-only independent key operation rechecks its source mapping before a write', async () => {
  const c = await independentCodes();
  try {
    let changed = false;
    const other = targetId(c.config.workspaceId, c.source.ids.org, 'issues', c.source.ids.child);
    const source = sourceServer(c, async (stage) => {
      if (stage === 'read' && !changed) {
        changed = true;
        await c.f.db.transaction((tx) =>
          tx.exec(
            "UPDATE linear_source_map SET target_id=? WHERE workspace_id=? AND source_workspace_id=? AND collection='issues' AND source_id=?",
            [other, c.config.workspaceId, c.source.ids.org, c.source.ids.issue],
          ),
        );
      }
    });
    await assert.rejects(
      applyMigrationNotice(c.f.db, c.env, await noticeJob(c), { fetcher: source.fetcher }),
      (error) => error.code === 'SYNC_IDENTITY_CONFLICT',
    );
    expect(source.writes).toBe(0);
  } finally {
    await c.f.close();
  }
});

for (const moment of ['read', 'write'])
  test('notice-only independent source code changes are fenced during ' + moment, async () => {
    const c = await independentCodes();
    try {
      const source = sourceServer(c, async (stage, state) => {
        if (
          (moment === 'read' && stage === 'read' && state.reads === 2) ||
          (moment === 'write' && stage === 'write')
        ) {
          state.record = { ...state.record, identifier: 'SRC-600', number: 600 };
        }
      });
      await assert.rejects(
        applyMigrationNotice(c.f.db, c.env, await noticeJob(c), { fetcher: source.fetcher }),
        (error) =>
          error.code ===
          (moment === 'read' ? 'SOURCE_CHANGED_BEFORE_WRITE' : 'NOTICE_READBACK_MISMATCH'),
      );
      expect(source.record.identifier).toBe('SRC-600');
      expect(source.writes).toBe(moment === 'write' ? 1 : 0);
      const receipt = await c.f.db.transaction((tx) =>
        readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
      );
      if (moment === 'write') expect(receipt.phase).toBe('writing');
      else expect(receipt).toBeNull();
    } finally {
      await c.f.close();
    }
  });

async function ordinaryNoticeRun(c, nativeCode = 'SRC-7', number = 7) {
  await c.f.db.transaction(async (tx) => {
    await tx.exec(
      "UPDATE module_settings SET enabled=0 WHERE workspace_id=? AND module='linear-numbering'",
      [c.config.workspaceId],
    );
    await tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
      nativeCode,
      number,
      c.config.workspaceId,
      c.nativeId,
    ]);
    await tx.exec(
      "INSERT INTO module_settings(workspace_id,module,enabled,config) VALUES(?,'linear-migration-notices',1,'{}') ON CONFLICT(workspace_id,module) DO UPDATE SET enabled=1",
      [c.config.workspaceId],
    );
  });
  const before = await nativeRow(c),
    source = sourceServer(c);
  const queued = await c.f.db.transaction((tx) =>
    enqueueSyncJob(
      tx,
      c.config.workspaceId,
      {
        kind: 'entity',
        collection: 'issues',
        sourceId: c.source.ids.issue,
        targetId: c.nativeId,
        side: 'source',
      },
      'ordinary-code-eligibility:' + nativeCode,
    ),
  );
  const result = await reconcileEntityJob(c.f.db, c.env, queued.id, c.config.generation, {
    fetcher: source.fetcher,
  });
  expect(result).toEqual({ status: 'converged' });
  const state = await c.f.db.transaction((tx) =>
    readEntityState(tx, c.config.workspaceId, 'issues', c.source.ids.issue),
  );
  const rows = await c.f.db.transaction((tx) =>
    tx.all("SELECT id,payload FROM outbox WHERE workspace_id=? AND provider='linear'", [
      c.config.workspaceId,
    ]),
  );
  const notices = rows
    .map((row) => ({ id: row.id, data: JSON.parse(row.payload) }))
    .filter((row) => row.data.action === 'migration-notice');
  return { before, source, state, notices };
}
for (const [nativeCode, number, expectedNotices] of [
  ['SRC-595', 595, 0],
  ['SRC-7', 7, 1],
]) {
  test(
    'automatic notice eligibility preserves ' + nativeCode + ' without Linear numbering',
    async () => {
      const c = await independentCodes();
      try {
        const { before, source, state, notices } = await ordinaryNoticeRun(c, nativeCode, number);
        expect(state.sourceCode).toBe('SRC-7');
        expect(state.nativeCode).toBe(nativeCode);
        expect(await nativeRow(c)).toEqual(before);
        expect(source.writes).toBe(0);
        expect(notices).toHaveLength(expectedNotices);
        for (const notice of notices) expect(notice.data.noticeMode).toBe('automatic');
      } finally {
        await c.f.close();
      }
    },
  );
}
for (const mode of ['automatic', 'legacy'])
  for (const changed of ['native', 'source'])
    test('queued ' + mode + ' notice refuses a later ' + changed + ' code change', async () => {
      const c = await independentCodes();
      try {
        const { source, notices } = await ordinaryNoticeRun(c);
        const notice = notices[0];
        expect(notices).toHaveLength(1);
        if (mode === 'legacy') {
          delete notice.data.noticeMode;
          await c.f.db.transaction((tx) =>
            tx.exec('UPDATE outbox SET payload=? WHERE workspace_id=? AND id=?', [
              canonical(notice.data),
              c.config.workspaceId,
              notice.id,
            ]),
          );
        }
        if (changed === 'native')
          await c.f.db.transaction((tx) =>
            tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
              'SRC-595',
              595,
              c.config.workspaceId,
              c.nativeId,
            ]),
          );
        else
          Object.assign(source.record, {
            identifier: 'SRC-88',
            number: 88,
            updatedAt: '2026-11-13T20:01:00.000Z',
          });
        const beforeNative = await nativeRow(c),
          beforeSource = structuredClone(source.record);
        const result = await reconcileEntityJob(c.f.db, c.env, notice.id, c.config.generation, {
          fetcher: source.fetcher,
        });
        expect(result).toEqual({ status: 'failed', code: 'NOTICE_CODE_MISMATCH' });
        expect(source.writes).toBe(0);
        expect(source.record).toEqual(beforeSource);
        expect(await nativeRow(c)).toEqual(beforeNative);
        expect(
          await c.f.db.transaction((tx) =>
            readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
          ),
        ).toBeNull();
      } finally {
        await c.f.close();
      }
    });

test('notice-only rejects an unrecognized persisted mode before source IO', async () => {
  const c = await independentCodes();
  try {
    const job = await noticeJob(c);
    job.data.noticeMode = 'caller-selected';
    let calls = 0;
    await assert.rejects(
      applyMigrationNotice(c.f.db, c.env, job, {
        fetcher: async () => {
          calls++;
          throw Error('Unexpected source IO');
        },
      }),
      (error) => error.code === 'INVALID_NOTICE_MODE',
    );
    expect(calls).toBe(0);
    expect(
      await c.f.db.transaction((tx) =>
        readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
      ),
    ).toBeNull();
  } finally {
    await c.f.close();
  }
});

test('notice preview identifies the native code without claiming a source signing code', async () => {
  const c = await independentCodes();
  try {
    const plan = await c.f.db.transaction((tx) =>
      planMigrationNotices(tx, c.actor, c.env, { limit: 50 }),
    );
    const item = plan.planned.find((row) => row.sourceId === c.source.ids.issue);
    expect(item).toMatchObject({ targetId: c.nativeId, nativeCode: 'SRC-595', code: 'SRC-595' });
    expect(item.sourceCode).toBeUndefined();
  } finally {
    await c.f.close();
  }
});

test('notice-only code refusal preserves an older unknown automatic write intent', async () => {
  const c = await independentCodes();
  try {
    const { source, notices } = await ordinaryNoticeRun(c);
    const notice = notices[0];
    let requests = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        requests++;
        return new Response('', { status: 503 });
      }
      return source.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, c.env, notice.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const pending = await c.f.db.transaction((tx) =>
      readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
    );
    expect(pending.phase).toBe('writing');
    await c.f.db.transaction(async (tx) => {
      await tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
        'SRC-595',
        595,
        c.config.workspaceId,
        c.nativeId,
      ]);
      await tx.exec(
        "UPDATE outbox SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE workspace_id=? AND id=?",
        [c.config.workspaceId, notice.id],
      );
    });
    expect(
      await reconcileEntityJob(c.f.db, c.env, notice.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_CODE_MISMATCH' });
    expect(requests).toBe(1);
    expect(
      await c.f.db.transaction((tx) =>
        readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
      ),
    ).toEqual(pending);
    expect((await nativeRow(c)).key).toBe('SRC-595');
  } finally {
    await c.f.close();
  }
});

test('signed source webhook fields cannot select an explicit notice operation', async () => {
  const c = await independentCodes();
  try {
    const payload = {
      type: 'Issue',
      action: 'update',
      organizationId: c.source.ids.org,
      createdAt: new Date().toISOString(),
      webhookTimestamp: Date.now(),
      noticeMode: 'explicit',
      data: { id: c.source.ids.issue, noticeMode: 'explicit', action: 'migration-notice' },
    };
    const signed = (value) => {
      const raw = Buffer.from(JSON.stringify(value));
      return verifySourceWebhook(
        new Headers({
          'linear-signature': hmac(c.env.LINEAR_WEBHOOK_SECRET, raw),
          'linear-delivery': crypto.randomUUID(),
        }),
        raw,
        c.env,
      );
    };
    const queued = await c.f.db.transaction((tx) =>
      receiveSourceWebhook(tx, signed(payload), c.env),
    );
    const row = await c.f.db.transaction((tx) =>
      tx.one('SELECT payload FROM outbox WHERE workspace_id=? AND id=?', [
        c.config.workspaceId,
        queued.jobId,
      ]),
    );
    const data = JSON.parse(row.payload);
    expect(data.action).toBe('update');
    expect(Object.hasOwn(data, 'noticeMode')).toBe(false);
    assert.throws(
      () => signed({ ...payload, action: 'migration-notice' }),
      (error) => error.code === 'INVALID_WEBHOOK',
    );
  } finally {
    await c.f.close();
  }
});

const protectedNoticeBodies = [
  ['embedded image', '![Proof](https://example.test/proof.png)'],
  ['reference image', '![Proof][asset]\n\n[asset]: https://example.test/proof.png'],
  ['uploaded file', '[Brief](https://uploads.linear.app/source/brief.pdf)'],
  ['bare upload', 'File: https://uploads.linear.app/source/opaque'],
  ['encoded upload host', '[File](https://uploads%2elinear.app/source/opaque)'],
  ['external file', '[Brief](https://example.test/brief.pdf)'],
  [
    'legacy attachment path',
    '[File](/api/attachments/11111111-1111-4111-8111-111111111111/content)',
  ],
  ['native attachment', '[File](/api/v1/attachments/11111111-1111-4111-8111-111111111111/content)'],
  [
    'absolute native attachment',
    '[File](https://tasks.glide.vc/api/v1/attachments/11111111-1111-4111-8111-111111111111/content)',
  ],
  ['malformed file URL', '[Brief](https://example.test/%E0%A4%A/brief.pdf)'],
  ['malformed encoded file URL', '[Brief](https://example.test/%E0%A4%A/brief%2Epdf)'],
  [
    'opaque image',
    '<linear-image>{"src":"https://example.test/proof.png","width":640}</linear-image>',
  ],
  ['opaque media', '<video src="https://example.test/video.mp4" controls></video>'],
  ['opaque file', '<linear-file>{"id":"existing-file","name":"brief"}</linear-file>'],
];
for (const [label, body] of protectedNoticeBodies) {
  test('known media notice bodies refuse before source write or intent: ' + label, async () => {
    const c = await independentCodes();
    try {
      const source = sourceServer(c),
        before = await nativeRow(c);
      source.record.description = body;
      const original = structuredClone(source.record);
      await assert.rejects(
        applyMigrationNotice(c.f.db, c.env, await noticeJob(c), { fetcher: source.fetcher }),
        (error) => error.code === 'NOTICE_RICH_CONTENT_REQUIRES_OPERATOR',
      );
      expect(source.writes).toBe(0);
      expect(source.record).toEqual(original);
      expect(await nativeRow(c)).toEqual(before);
      expect(
        await c.f.db.transaction((tx) =>
          readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
        ),
      ).toBeNull();
    } finally {
      await c.f.close();
    }
  });
}
test('canonical known media notice verification does not rewrite its source body', async () => {
  const c = await independentCodes();
  try {
    const source = sourceServer(c),
      before = await nativeRow(c);
    source.record.description = createMigrationNotice(protectedNoticeBodies[0][1], identity(c));
    const original = structuredClone(source.record);
    const result = await applyMigrationNotice(c.f.db, c.env, await noticeJob(c), {
      fetcher: source.fetcher,
    });
    expect(result).toMatchObject({ canonical: true, written: false });
    expect(source.writes).toBe(0);
    expect(source.record).toEqual(original);
    expect(await nativeRow(c)).toEqual(before);
  } finally {
    await c.f.close();
  }
});
test('known media readback preserves an older unknown notice write intent', async () => {
  const c = await independentCodes();
  try {
    const { source, notices } = await ordinaryNoticeRun(c);
    const job = notices[0];
    let requests = 0;
    const fetcher = async (url, options) => {
      if (JSON.parse(options.body).query.includes('MigrationNoticeWrite')) {
        requests++;
        return new Response('', { status: 503 });
      }
      return source.fetcher(url, options);
    };
    expect(
      await reconcileEntityJob(c.f.db, c.env, job.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'SOURCE_UNAVAILABLE' });
    const pending = await c.f.db.transaction((tx) =>
      readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
    );
    expect(pending.phase).toBe('writing');
    source.record.description = protectedNoticeBodies[0][1];
    const before = structuredClone(source.record);
    await c.f.db.transaction((tx) =>
      tx.exec(
        "UPDATE outbox SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE workspace_id=? AND id=?",
        [c.config.workspaceId, job.id],
      ),
    );
    expect(
      await reconcileEntityJob(c.f.db, c.env, job.id, c.config.generation, { fetcher }),
    ).toEqual({ status: 'failed', code: 'NOTICE_WRITE_OUTCOME_UNKNOWN' });
    expect(requests).toBe(1);
    expect(source.writes).toBe(0);
    expect(source.record).toEqual(before);
    expect(
      await c.f.db.transaction((tx) =>
        readEntityState(tx, c.config.workspaceId, 'migration-notice', c.source.ids.issue),
      ),
    ).toEqual(pending);
  } finally {
    await c.f.close();
  }
});
