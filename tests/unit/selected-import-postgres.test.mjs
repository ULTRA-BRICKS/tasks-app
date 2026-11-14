import assert from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { fixture } from './helpers.mjs';
import { CURRENT_SCHEMA_VERSION } from '../../packages/db/index.mjs';
import {
  WORKSPACE,
  ORGANIZATION,
  ORIGINAL_WORKSPACE,
  hash,
} from '../../scripts/lib/selected-import-common.mjs';
import {
  lockOperation,
  assertPublishedSchema,
  nativeRows,
  preserveNativeRows,
} from '../../scripts/lib/selected-linear-import.mjs';

import { canonical, digest, targetId, collections } from '../../packages/imports/linear-source.mjs';
import { requirePermission } from '../../packages/server/core/errors.mjs';
import { assertModule } from '../../packages/server/core/modules.mjs';
import { insertSourceRows } from '../../packages/server/modules/linear-import/rows.mjs';
import {
  linearIssueUrl,
  sourceIdentifier,
} from '../../packages/server/modules/linear-import/source-contract.mjs';
import {
  bindRecoveredSources,
  sourceForImport,
} from '../../scripts/lib/recovered-linear-binding.mjs';

const NATIVE_BODY = '## What\nMigrated from Linear GL-536\n\nCurrent native body';
const SOURCE = '9d2143d5-ed32-41e4-b7f9-8e34a05e1325';
const ORIGINAL = '5b9c5b11-adcc-48ab-a379-6823c1c15900';
const published = {
  canonical,
  digest,
  targetId,
  collections,
  requirePermission,
  assertModule,
  insertSourceRows,
  linearIssueUrl,
  sourceIdentifier,
  hashText: hash,
};

const postgres = test.skipIf(!process.env.TEST_DATABASE_URL);

test('migrated schema ledger rejects gaps, older versions and future versions transactionally', async () => {
  const f = await fixture();
  const message = 'Canonical database schema does not match the pinned published dependency';
  try {
    await f.db.transaction((tx) => assertPublishedSchema(tx, CURRENT_SCHEMA_VERSION), {
      readOnly: true,
    });
    for (const version of [2, CURRENT_SCHEMA_VERSION]) {
      await assert.rejects(
        f.db.transaction(async (tx) => {
          await tx.exec('DELETE FROM schema_migrations WHERE version=?', [version]);
          await assertPublishedSchema(tx, CURRENT_SCHEMA_VERSION);
        }),
        { message },
      );
    }
    await assert.rejects(
      f.db.transaction(async (tx) => {
        await tx.exec('INSERT INTO schema_migrations(version,applied_at) VALUES(?,?)', [
          CURRENT_SCHEMA_VERSION + 1,
          '2026-11-13T00:00:00.000Z',
        ]);
        await assertPublishedSchema(tx, CURRENT_SCHEMA_VERSION);
      }),
      { message },
    );
    const versions = await f.db.transaction(
      (tx) => tx.all('SELECT version FROM schema_migrations ORDER BY version'),
      { readOnly: true },
    );
    expect(versions.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  } finally {
    await f.close();
  }
});

async function canonicalFixture() {
  const f = await fixture();
  const ids = {
    team: crypto.randomUUID(),
    status: crypto.randomUUID(),
    issue: crypto.randomUUID(),
    import: crypto.randomUUID(),
  };
  let actor;
  await f.db.transaction(async (tx) => {
    const member = await tx.one('SELECT user_id FROM memberships LIMIT 1');
    const stamp = new Date().toISOString();
    actor = { id: member.user_id, workspace_id: WORKSPACE, role: 'owner', scopes: ['admin'] };
    await tx.exec('INSERT INTO workspaces(id,name,slug,created_at) VALUES(?,?,?,?)', [
      WORKSPACE,
      'Canonical operator fixture',
      'operator-canonical-fixture',
      stamp,
    ]);
    await tx.exec('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)', [
      WORKSPACE,
      member.user_id,
      'owner',
    ]);
    await tx.exec('INSERT INTO teams(id,workspace_id,key,name) VALUES(?,?,?,?)', [
      ids.team,
      WORKSPACE,
      'GL',
      'Fixture team',
    ]);
    await tx.exec(
      'INSERT INTO statuses(id,workspace_id,team_id,name,category,color,position) VALUES(?,?,?,?,?,?,?)',
      [ids.status, WORKSPACE, ids.team, 'Todo', 'unstarted', '#000000', 0],
    );
    await tx.exec(
      'INSERT INTO issues(id,workspace_id,team_id,number,key,title,description,status_id,creator_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      [
        ids.issue,
        WORKSPACE,
        ids.team,
        1,
        'GL-1',
        'Preserve this native task',
        NATIVE_BODY,
        ids.status,
        member.user_id,
        stamp,
        stamp,
      ],
    );
    await tx.exec(
      'INSERT INTO module_settings(workspace_id,module,enabled,config) VALUES(?,?,?,?)',
      [WORKSPACE, 'tickets', 1, '{}'],
    );
    await tx.exec(
      'INSERT INTO module_settings(workspace_id,module,enabled,config) VALUES(?,?,?,?)',
      [WORKSPACE, 'linear', 0, '{"enabled":false}'],
    );
    await tx.exec(
      'INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)',
      [
        ids.import,
        WORKSPACE,
        ORGANIZATION,
        'completed',
        canonical({ verifiedAt: stamp }),
        actor.id,
        stamp,
        stamp,
      ],
    );
  });
  return { ...f, ids, actor };
}

postgres(
  'PostgreSQL migrated fixture executes the actual transaction lock and row preservation guards',
  async () => {
    const f = await canonicalFixture();
    try {
      await f.db.transaction(async (tx) => {
        await lockOperation(tx);
        const timeout = await tx.one('SHOW lock_timeout');
        const isolation = await tx.one('SHOW transaction_isolation');
        expect(timeout.lock_timeout).toBe('5s');
        expect(isolation.transaction_isolation).toBe('read committed');
        const before = await nativeRows(tx);
        expect(before).toHaveLength(1);
        expect(before[0].id).toBe(f.ids.issue);
        expect(before[0].digest).toMatch(/^[a-f0-9]{32}$/);
        await preserveNativeRows(tx, before);
      });
    } finally {
      await f.close();
    }
  },
);

postgres('PostgreSQL preservation refusal rolls back a changed native business row', async () => {
  const f = await canonicalFixture();
  try {
    const before = await f.db.transaction((tx) => nativeRows(tx), { readOnly: true });
    await assert.rejects(
      f.db.transaction(async (tx) => {
        await lockOperation(tx);
        await tx.exec('UPDATE issues SET description=? WHERE id=?', [
          'Unexpected overwrite',
          f.ids.issue,
        ]);
        await preserveNativeRows(tx, before);
      }),
      { message: /Native business data changed/ },
    );
    const after = await f.db.transaction(
      (tx) => tx.one('SELECT description FROM issues WHERE id=?', [f.ids.issue]),
      { readOnly: true },
    );
    expect(after.description).toBe(NATIVE_BODY);
  } finally {
    await f.close();
  }
});

function recoveredEvidence(native) {
  const sourceGraphql = {
    id: SOURCE,
    identifier: 'GL-536',
    number: 536,
    title: native.title,
    description: 'Divergent source body retained as raw provenance',
    url: 'https://linear.app/glide-vc/issue/GL-536/fixture',
    labels: { nodes: [], pageInfo: { hasNextPage: false } },
  };
  const row = {
    evidenceType: 'native-migration-declaration',
    sourceId: SOURCE,
    sourceCode: 'GL-536',
    nativeId: native.id,
    nativeCode: native.key,
    nativeRow: native,
    sourceGraphql,
    source: sourceForImport(sourceGraphql),
    originalAuthority: {
      sourceWorkspaceId: ORGANIZATION,
      sourceId: SOURCE,
      originalTargetId: ORIGINAL,
      originalTargetWorkspaceId: ORIGINAL_WORKSPACE,
      originalTaskCode: 'GL-536',
    },
    originalNativeRecord: {
      sourceWorkspaceId: ORGANIZATION,
      sourceId: SOURCE,
      originalTargetId: ORIGINAL,
      issue: { id: ORIGINAL, workspace_id: ORIGINAL_WORKSPACE, key: 'GL-536' },
    },
    claim: { nativeId: native.id, code: 'GL-536', offset: 8 },
  };
  for (const [name, field] of [
    ['source', 'sourceDigest'],
    ['sourceGraphql', 'sourceGraphqlDigest'],
    ['nativeRow', 'nativeRowDigest'],
    ['originalAuthority', 'originalAuthorityDigest'],
    ['originalNativeRecord', 'originalNativeRecordDigest'],
  ])
    row[field] = digest(row[name]);
  return row;
}

postgres(
  'PostgreSQL recovered binding obeys real foreign keys and preserves current native data',
  async () => {
    const f = await canonicalFixture();
    const readProtected = () =>
      f.db.transaction(
        async (tx) => ({
          native: await tx.one('SELECT * FROM issues WHERE id=?', [f.ids.issue]),
          activity: await tx.all('SELECT * FROM activity WHERE workspace_id=? ORDER BY id', [
            WORKSPACE,
          ]),
          outbox: await tx.all('SELECT * FROM outbox WHERE workspace_id=? ORDER BY id', [
            WORKSPACE,
          ]),
        }),
        { readOnly: true },
      );
    try {
      const before = await readProtected();
      const row = recoveredEvidence(before.native);
      const run = (plan) =>
        f.db.transaction(
          async (tx) => {
            if (plan) await lockOperation(tx);
            return bindRecoveredSources(
              tx,
              f.actor,
              {
                source_workspace_id: ORGANIZATION,
                recovered: [row],
                ...(plan ? { plan_hash: plan } : {}),
              },
              published,
            );
          },
          { readOnly: !plan },
        );
      const preview = await run();
      expect(preview.applied).toBe(false);
      expect(await readProtected()).toEqual(before);
      const applied = await run(preview.plan_hash);
      expect(applied.applied).toBe(true);
      expect(await readProtected()).toEqual(before);
      const stored = await f.db.transaction(
        async (tx) => ({
          mapping: await tx.one(
            'SELECT target_id,import_id,payload_hash FROM linear_source_map WHERE workspace_id=? AND collection=? AND source_id=?',
            [WORKSPACE, 'issues', SOURCE],
          ),
          raw: await tx.one(
            'SELECT payload,payload_hash FROM linear_import_records WHERE workspace_id=? AND import_id=? AND collection=? AND source_id=?',
            [WORKSPACE, applied.id, 'issues', SOURCE],
          ),
        }),
        { readOnly: true },
      );
      expect(stored.mapping).toEqual({
        target_id: f.ids.issue,
        import_id: applied.id,
        payload_hash: digest(row.source),
      });
      expect(stored.raw).toEqual({
        payload: canonical(row.source),
        payload_hash: digest(row.source),
      });
      expect((await run(preview.plan_hash)).unchanged).toBe(true);
    } finally {
      await f.close();
    }
  },
);
