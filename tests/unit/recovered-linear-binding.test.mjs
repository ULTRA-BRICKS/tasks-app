import assert from 'node:assert/strict';
import { requestLinear } from '../../packages/server/modules/linear-live/client.mjs';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { canonical, digest, targetId, collections } from '../../packages/imports/linear-source.mjs';
import { requirePermission } from '../../packages/server/core/errors.mjs';
import { assertModule } from '../../packages/server/core/modules.mjs';
import { insertSourceRows } from '../../packages/server/modules/linear-import/rows.mjs';
import {
  linearIssueUrl,
  sourceIdentifier,
} from '../../packages/server/modules/linear-import/source-contract.mjs';
import { WORKSPACE, ORGANIZATION } from '../../scripts/lib/selected-import-common.mjs';
import {
  ORIGINAL_WORKSPACE,
  migrationClaims,
  sourceForImport,
  validateRecoveredRow,
  bindRecoveredSources,
  verifyCurrentSources,
  verifySelectedSources,
} from '../../scripts/lib/recovered-linear-binding.mjs';

const SOURCE = '9d2143d5-ed32-41e4-b7f9-8e34a05e1325';
const TARGET = 'cebe8a65-e517-450c-868a-4a7ec567a250';
const ORIGINAL = '5b9c5b11-adcc-48ab-a379-6823c1c15900';
const ACTOR = {
  id: 'b732b358-56db-4a6a-b71b-cd6fc3ae69a2',
  workspace_id: WORKSPACE,
  role: 'owner',
  scopes: ['admin'],
};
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
  requestLinear,
  hashText: (value) => createHash('sha256').update(value).digest('hex'),
};
const open = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function evidence() {
  const native = {
    id: TARGET,
    workspace_id: WORKSPACE,
    key: 'GL-595',
    title: 'Keep current task',
    description:
      '## What\nMigrated from Linear GL-536\n\nCurrent native edits remain authoritative.',
    version: 9,
  };
  const raw = {
    id: SOURCE,
    identifier: 'GL-536',
    number: 536,
    title: native.title,
    description: 'Older and different source body',
    url: 'https://linear.app/glide-vc/issue/GL-536/example',
    labels: { nodes: [], pageInfo: { hasNextPage: false } },
  };
  const row = {
    evidenceType: 'native-migration-declaration',
    sourceId: SOURCE,
    sourceCode: 'GL-536',
    nativeId: TARGET,
    nativeCode: native.key,
    source: sourceForImport(raw),
    sourceGraphql: raw,
    nativeRow: native,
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
    claim: { nativeId: TARGET, code: 'GL-536', offset: 8 },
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

function refreshCorrectionDigests(row) {
  row.source = sourceForImport(row.sourceGraphql);
  row.claim.rootEvidence.sourceBodySha256 = published.hashText(row.source.description);
  row.claim.rootEvidence.nativeBodySha256 = published.hashText(row.nativeRow.description);
  row.claim.rootEvidenceDigest = digest(row.claim.rootEvidence);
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

function correctionEvidence() {
  const row = evidence();
  row.evidenceType = 'source-canonical-tracking-correction';
  row.sourceId = '02c45d8e-54b4-4a96-a47b-d6d59364fc85';
  row.nativeId = '2b83bef0-b9bb-4cb1-b311-8a10d4322271';
  row.sourceCode = 'GL-513';
  row.nativeCode = 'GL-518';
  Object.assign(row.nativeRow, { id: row.nativeId, key: row.nativeCode });
  const url = 'https://tasks.glide.vc/issues/' + row.nativeId;
  const text =
    'Tracking correction: the implementation is tracked in [GL-518](<' +
    url +
    '>) in Tasks. This Linear record was created through the old default backend and is cancelled as duplicate tracking; no acceptance or deployment is claimed here.';
  Object.assign(row.sourceGraphql, {
    id: row.sourceId,
    identifier: row.sourceCode,
    number: 513,
    description: 'Original source details.\n\n' + text,
    url: 'https://linear.app/glide-vc/issue/GL-513/example',
  });
  Object.assign(row.originalAuthority, {
    sourceId: row.sourceId,
    originalTaskCode: row.sourceCode,
  });
  row.originalNativeRecord.sourceId = row.sourceId;
  row.originalNativeRecord.issue.key = row.sourceCode;
  row.claim = {
    text,
    url,
    offset: row.sourceGraphql.description.indexOf(text),
    rootEvidence: {
      sourceId: row.sourceId,
      nativeId: row.nativeId,
      sourceExplicitCanonicalTargetUrl: url,
    },
  };
  return refreshCorrectionDigests(row);
}

function fixture(row = evidence()) {
  const db = new Database(':memory:');
  open.push(db);
  db.exec(
    'CREATE TABLE issues(id TEXT PRIMARY KEY,workspace_id TEXT,key TEXT,title TEXT,description TEXT,version INTEGER)',
  );
  db.exec(
    'CREATE TABLE module_settings(workspace_id TEXT,module TEXT,enabled INTEGER,config TEXT)',
  );
  db.exec(
    'CREATE TABLE linear_imports(id TEXT PRIMARY KEY,workspace_id TEXT,source_workspace_id TEXT,status TEXT,manifest TEXT,plan_hash TEXT,created_by TEXT,created_at TEXT,completed_at TEXT,result TEXT)',
  );
  db.exec(
    'CREATE TABLE linear_import_records(workspace_id TEXT,import_id TEXT,collection TEXT,source_id TEXT,payload TEXT,payload_hash TEXT)',
  );
  db.exec(
    'CREATE TABLE linear_source_map(workspace_id TEXT,source_workspace_id TEXT,collection TEXT,source_id TEXT,target_id TEXT,payload_hash TEXT,import_id TEXT,UNIQUE(workspace_id,source_workspace_id,collection,source_id))',
  );
  db.exec(
    'CREATE TABLE external_links(id TEXT PRIMARY KEY,workspace_id TEXT,issue_id TEXT,provider TEXT,external_id TEXT,url TEXT,title TEXT)',
  );
  db.prepare('INSERT INTO issues VALUES(?,?,?,?,?,?)').run(...Object.values(row.nativeRow));
  db.prepare('INSERT INTO module_settings VALUES(?,?,?,?)').run(WORKSPACE, 'tickets', 1, '{}');
  db.prepare(
    'INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_at) VALUES(?,?,?,?,?,?)',
  ).run(
    'root',
    WORKSPACE,
    ORGANIZATION,
    'completed',
    '{"verifiedAt":"2026-10-22T00:00:00.000Z"}',
    '2026-10-22',
  );
  const writes = [];
  const tx = {
    dialect: 'sqlite',
    lock: async () => {},
    one: async (sql, values = []) => db.prepare(sql).get(...values) ?? null,
    all: async (sql, values = []) => db.prepare(sql).all(...values),
    exec: async (sql, values = []) => {
      writes.push(sql);
      return db.prepare(sql).run(...values);
    },
  };
  const run = async (plan) => {
    db.exec('BEGIN');
    try {
      const result = await bindRecoveredSources(
        tx,
        ACTOR,
        {
          source_workspace_id: ORGANIZATION,
          recovered: [row],
          ...(plan ? { plan_hash: plan } : {}),
        },
        published,
      );
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return { db, row, run, writes };
}

describe('recovered metadata binding', () => {
  test('preview writes nothing; apply preserves divergent native content and raw source, without baseline SQL', async () => {
    const f = fixture();
    const before = canonical(f.db.query('SELECT * FROM issues').all());
    const preview = await f.run();
    expect(preview.applied).toBe(false);
    expect(f.writes).toEqual([]);
    const applied = await f.run(preview.plan_hash);
    expect(applied.applied).toBe(true);
    expect(canonical(f.db.query('SELECT * FROM issues').all())).toBe(before);
    expect(f.db.query('SELECT target_id FROM linear_source_map').get().target_id).toBe(TARGET);
    expect(f.db.query('SELECT payload FROM linear_import_records').get().payload).toBe(
      canonical(f.row.source),
    );
    expect(f.db.query('SELECT issue_id,external_id FROM external_links').get()).toEqual({
      issue_id: TARGET,
      external_id: SOURCE,
    });
    expect(
      f.writes.every((sql) =>
        /^(INSERT INTO (linear_imports|linear_import_records|linear_source_map|external_links)|UPDATE linear_imports)\b/.test(
          sql,
        ),
      ),
    ).toBe(true);
    expect((await f.run(preview.plan_hash)).unchanged).toBe(true);
  });
  test('native-row drift refuses before metadata insertion', async () => {
    const f = fixture();
    const preview = await f.run();
    f.db
      .prepare('UPDATE issues SET description=? WHERE id=?')
      .run(f.row.nativeRow.description + '\nNew user work', TARGET);
    await assert.rejects(f.run(preview.plan_hash), { message: /Current native target changed/ });
    expect(f.db.query('SELECT COUNT(*) AS n FROM linear_source_map').get().n).toBe(0);
  });
  test('a second explicit claimant makes identity ambiguous', async () => {
    const f = fixture();
    f.db
      .prepare('INSERT INTO issues VALUES(?,?,?,?,?,?)')
      .run(ORIGINAL, WORKSPACE, 'GL-596', 'Other', f.row.nativeRow.description, 1);
    await assert.rejects(f.run(), { message: /second claimant/ });
    expect(f.writes).toEqual([]);
  });
  test('correction binding refuses a competing claimant created after preview', async () => {
    const f = fixture(correctionEvidence());
    const before = canonical(f.db.query('SELECT * FROM issues WHERE id=?').get(f.row.nativeId));
    const preview = await f.run();
    f.db
      .prepare('INSERT INTO issues VALUES(?,?,?,?,?,?)')
      .run(
        ORIGINAL,
        WORKSPACE,
        'GL-700',
        'Concurrent task declaration',
        '## What\nMigrated from Linear GL-513\n\nPreserve this independent task.',
        1,
      );
    await assert.rejects(f.run(preview.plan_hash), {
      message: /Current source correction has a competing migration claimant/,
    });
    expect(f.db.query('SELECT COUNT(*) AS n FROM linear_source_map').get().n).toBe(0);
    expect(canonical(f.db.query('SELECT * FROM issues WHERE id=?').get(f.row.nativeId))).toBe(
      before,
    );
    expect(f.db.query('SELECT version FROM issues WHERE id=?').get(ORIGINAL).version).toBe(1);
  });
  test('existing mapping and changed completed receipt are refused', async () => {
    const f = fixture();
    const preview = await f.run();
    await f.run(preview.plan_hash);
    f.db.prepare('UPDATE linear_source_map SET target_id=?').run(ORIGINAL);
    await assert.rejects(f.run(preview.plan_hash), { message: /no longer matches/ });
  });
  test('supports only explicit early declaration syntax with matching linked source code', () => {
    for (const text of [
      'Migrated from Linear GL-536',
      'Migrated from Linear [GL-536](https://linear.app/glide-vc/issue/GL-536/example)',
      'Migrated from [Linear GL-536](https://linear.app/glide-vc/issue/GL-536/example)',
    ])
      expect(migrationClaims('## What\n' + text)).toEqual([
        { code: 'GL-536', offset: 8, line: text, linkMatches: true },
      ]);
    const row = evidence();
    row.originalAuthority.sourceId = ORIGINAL;
    row.originalAuthorityDigest = digest(row.originalAuthority);
    expect(() => validateRecoveredRow(row, published)).toThrow('Original source authority');
  });
  test('refuses archived or deleted native targets even when their evidence hashes match', () => {
    for (const field of ['archived_at', 'deleted_at']) {
      const row = evidence();
      row.nativeRow[field] = '2026-11-13T21:00:00.000Z';
      row.nativeRowDigest = digest(row.nativeRow);
      expect(() => validateRecoveredRow(row, published)).toThrow(
        'Recovered identity requires an active, unarchived native target',
      );
    }
  });
  test('counts a conflicting explicit claimant even when that other issue already has a source map', async () => {
    const f = fixture();
    f.db
      .prepare('INSERT INTO issues VALUES(?,?,?,?,?,?)')
      .run(ORIGINAL, WORKSPACE, 'GL-596', 'Other', f.row.nativeRow.description, 1);
    f.db
      .prepare('INSERT INTO linear_source_map VALUES(?,?,?,?,?,?,?)')
      .run(WORKSPACE, ORGANIZATION, 'issues', ORIGINAL, ORIGINAL, 'different-source', 'root');
    await assert.rejects(f.run(), {
      message: /Current migration declaration is missing or has a second claimant/,
    });
    expect(f.writes).toEqual([]);
  });
  test('fresh selected issue and label reads preserve raw data and refuse changed provider records', async () => {
    const issue = evidence();
    const label = {
      id: ORIGINAL,
      name: 'Label',
      color: '#4EA7FC',
      description: null,
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-13T00:00:00.000Z',
      archivedAt: null,
      team: { id: TARGET },
    };
    const payload = {
      viewer: {
        id: 'a86fc7e7-d6e5-45b2-a516-68242026551c',
        admin: true,
        active: true,
        organization: { id: ORGANIZATION },
      },
      source0: issue.sourceGraphql,
      source1: label,
    };
    const calls = [];
    const fakeFetch = async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ data: payload }), { status: 200 });
    };
    const input = {
      bindings: [
        { collection: 'issues', record: issue.source },
        { collection: 'issueLabels', record: label },
      ],
    };
    const env = { LINEAR_API_TOKEN: 'synthetic-provider-key' };
    expect((await verifySelectedSources(input, published, env, fakeFetch)).sourceCount).toBe(2);
    expect(calls[0].query).toContain('source0:issue(id:$id0)');
    expect(calls[0].query).toContain('source1:issueLabel(id:$id1)');
    expect(calls[0].variables).toEqual({ id0: issue.sourceId, id1: label.id });
    payload.source0 = { ...issue.sourceGraphql, trashed: true };
    await assert.rejects(verifySelectedSources(input, published, env, fakeFetch), {
      message: /Current source adapter digest changed/,
    });
    payload.source0 = issue.sourceGraphql;
    payload.source1 = { ...label, name: 'Changed remotely' };
    await assert.rejects(verifySelectedSources(input, published, env, fakeFetch), {
      message: /Current source changed after the evidence packet/,
    });
    payload.source1 = label;
    payload.viewer.active = false;
    await assert.rejects(verifySelectedSources(input, published, env, fakeFetch), {
      message: /Current provider principal, active administrator or organization differs/,
    });
  });
  test('source correction requires an actual unique paragraph at a nonnegative integer offset', () => {
    const valid = correctionEvidence();
    expect(() => validateRecoveredRow(valid, published)).not.toThrow();
    for (const offset of [-1, 0.5, '25']) {
      const row = correctionEvidence();
      row.claim.offset = offset;
      expect(() => validateRecoveredRow(row, published)).toThrow(
        'Source correction must uniquely name the exact canonical UUID',
      );
    }
    const absent = correctionEvidence();
    absent.sourceGraphql.description = 'The correction paragraph is absent.';
    absent.claim.offset = -1;
    refreshCorrectionDigests(absent);
    expect(() => validateRecoveredRow(absent, published)).toThrow(
      'Source correction must uniquely name the exact canonical UUID',
    );
    const duplicate = correctionEvidence();
    duplicate.sourceGraphql.description += '\n\n' + duplicate.claim.text;
    refreshCorrectionDigests(duplicate);
    expect(() => validateRecoveredRow(duplicate, published)).toThrow(
      'Source correction must uniquely name the exact canonical UUID',
    );
  });
  test('current source verification checks provider identity and the exact raw digest', async () => {
    const row = evidence();
    const payload = {
      viewer: {
        id: 'a86fc7e7-d6e5-45b2-a516-68242026551c',
        admin: true,
        active: true,
        organization: { id: ORGANIZATION },
      },
      source0: row.sourceGraphql,
    };
    const fakeFetch = async () => new Response(JSON.stringify({ data: payload }), { status: 200 });
    expect(
      (
        await verifyCurrentSources(
          [row],
          published,
          { LINEAR_API_TOKEN: 'synthetic-provider-key' },
          fakeFetch,
        )
      ).sourceCount,
    ).toBe(1);
    payload.source0 = { ...row.sourceGraphql, description: 'Changed source' };
    await assert.rejects(
      verifyCurrentSources(
        [row],
        published,
        { LINEAR_API_TOKEN: 'synthetic-provider-key' },
        fakeFetch,
      ),
      { message: /Current source changed/ },
    );
  });
});
