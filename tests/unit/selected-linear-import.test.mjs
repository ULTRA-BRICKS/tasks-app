import assert from 'node:assert/strict';
import { describe, expect, test } from 'bun:test';
import { digest } from '../../packages/imports/linear-source.mjs';
import { CURRENT_SCHEMA_VERSION } from '../../packages/db/index.mjs';
import { parseArgs, recordCompletion } from '../../scripts/selected-linear-import.mjs';
import {
  WORKSPACE,
  ORGANIZATION,
  postgresUrl,
  selectInput,
  assertAppendKeys,
  runInTransaction,
  runDatabaseOperation,
  assertRenumberPreview,
} from '../../scripts/lib/selected-linear-import.mjs';

import { toOperatorError } from '../../scripts/lib/selected-import-common.mjs';
import { AppError } from '../../packages/server/core/errors.mjs';
import { SourceError, requestLinear } from '../../packages/server/modules/linear-live/client.mjs';

const actorId = 'b732b358-56db-4a6a-b71b-cd6fc3ae69a2';
const sourceId = '9d2143d5-ed32-41e4-b7f9-8e34a05e1325';
const targetId = 'cebe8a65-e517-450c-868a-4a7ec567a250';
const record = {
  id: sourceId,
  identifier: 'GL-536',
  title: 'Source',
  description: 'Unmodified source body',
};
const authority = { organizationId: ORGANIZATION, issues: [record] };
const selection = {
  operation: 'bind',
  workspaceId: WORKSPACE,
  organizationId: ORGANIZATION,
  actorId,
  items: [{ collection: 'issues', sourceId, targetId }],
};

describe('selected import packet boundaries', () => {
  test('extracts the unchanged raw authority record instead of accepting replacement body text', () => {
    const input = selectInput(selection, authority);
    expect(input.bindings[0].record).toBe(record);
    expect(input.bindings[0].record.description).toBe('Unmodified source body');
  });
  test('rejects a different workspace or source organization', () => {
    expect(() => selectInput({ ...selection, workspaceId: targetId }, authority)).toThrow(
      'canonical workspace',
    );
    expect(() => selectInput(selection, { ...authority, organizationId: targetId })).toThrow(
      'different organization',
    );
  });
  test('rejects duplicate selections and ambiguous source authority', () => {
    expect(() =>
      selectInput({ ...selection, items: [...selection.items, ...selection.items] }, authority),
    ).toThrow('more than once');
    expect(() => selectInput(selection, { ...authority, issues: [record, record] })).toThrow(
      'exactly one',
    );
  });
  test('requires explicit binding targets and refuses append target overrides', () => {
    expect(() =>
      selectInput({ ...selection, items: [{ collection: 'issues', sourceId }] }, authority),
    ).toThrow('explicit native');
    expect(() => selectInput({ ...selection, operation: 'append' }, authority)).toThrow(
      'supplied native target',
    );
  });
  test('accepts only the local canonical peer URL', () => {
    expect(
      postgresUrl('DATABASE_URL', { DATABASE_URL: 'postgresql:///tasks?host=/run/postgresql' }),
    ).toBe('postgresql:///tasks?host=/run/postgresql');
    for (const url of [
      'postgresql://example.test/tasks',
      'postgresql:///other?host=/run/postgresql',
      'postgresql:///tasks?host=/run/postgresql&host=example.test',
    ])
      expect(() => postgresUrl('DATABASE_URL', { DATABASE_URL: url })).toThrow('canonical local');
  });
  test('selects exact Resource identity frames and cannot import an applying plan', () => {
    const frame = { oldSource: { id: sourceId }, nativeBefore: { id: targetId } };
    const resourceSelection = {
      ...selection,
      operation: 'resource-handoff',
      items: [{ collection: 'attachments', sourceId, targetId }],
    };
    const evidence = {
      format: 'ub132-resource-handoff-v1',
      source_workspace_id: ORGANIZATION,
      authority_sha256: 'a'.repeat(64),
      runtime_proof_sha256: 'b'.repeat(64),
      handoffs: [frame],
    };
    expect(selectInput(resourceSelection, evidence).handoffs[0]).toBe(frame);
    expect(() =>
      selectInput(resourceSelection, { ...evidence, plan_hash: 'c'.repeat(64) }),
    ).toThrow('applying plan');
    expect(() => selectInput(resourceSelection, { ...evidence, handoffs: [frame, frame] })).toThrow(
      'exactly one',
    );
  });
  test('refuses duplicate CLI arguments', () => {
    expect(() => parseArgs(['--app-root', '/one', '--app-root', '/two'])).toThrow('distinct named');
  });
});

describe('identity and transaction guards', () => {
  test('refuses append when a source key belongs to an unmapped native task', async () => {
    const tx = { all: async () => [{ id: targetId, source_id: null }] };
    await assert.rejects(assertAppendKeys(tx, { issues: [record] }), {
      message: /resolve its identity/,
    });
  });
  test('allows an exact existing source mapping for idempotent append', async () => {
    const tx = { all: async () => [{ id: targetId, source_id: sourceId }] };
    await assertAppendKeys(tx, { issues: [record] });
  });

  test('permits only the reviewed HYP-1757 collision while its occupied native row is unchanged', async () => {
    const occupied = {
      id: '0142bd40-e1e2-4315-a931-9743b623b051',
      workspace_id: WORKSPACE,
      key: 'HYP-1757',
      title: 'Keep the existing security task',
      version: 2,
    };
    const incoming = { id: 'c2552670-610d-4579-b3b4-bbc19117985c', identifier: 'HYP-1757' };
    const selection = {
      items: [
        {
          sourceId: incoming.id,
          allowRenumber: {
            targetId: occupied.id,
            nativeRowDigest: digest(occupied),
            authoritySha256: '255ec4886d8f99717379e3d3baed7b62a07b502300418750ad2a1c596150b1d1',
          },
        },
      ],
    };
    const tx = {
      all: async () => [{ id: occupied.id, source_id: null }],
      one: async () => occupied,
    };
    await assertAppendKeys(tx, { issues: [incoming] }, selection, { digest });
    occupied.version++;
    await assert.rejects(assertAppendKeys(tx, { issues: [incoming] }, selection, { digest }), {
      message: /occupied issue changed/,
    });
  });

  test('refuses a non-excepted issue renumbered by the actual allocator projection', () => {
    const selection = { items: [{ sourceId }] };
    expect(() =>
      assertRenumberPreview(selection, {
        issues: [
          {
            source_id: sourceId,
            renumbered: true,
            source_identifier: 'GL-536',
            key: 'GL-700',
            id: targetId,
          },
        ],
      }),
    ).toThrow('unreviewed native issue renumbering');
    assertRenumberPreview(selection, { issues: [{ source_id: sourceId, renumbered: false }] });
  });

  test('keeps provider Retry-After and database SQLSTATE without exposing driver messages', async () => {
    let sourceError;
    try {
      await requestLinear(
        { LINEAR_API_TOKEN: 'synthetic-provider-key' },
        'query{viewer{id}}',
        {},
        {
          fetcher: async () =>
            new Response('{}', { status: 429, headers: { 'retry-after': '17' } }),
        },
      );
    } catch (error) {
      sourceError = error;
    }
    const error = toOperatorError(sourceError, { SourceError, AppError });
    expect(error.code).toBe('SOURCE_RATE_LIMITED');
    expect(error.retryAfterSeconds).toBe(17);
    const driver = Object.assign(new Error('private connection detail'), { code: '55P03' });
    const mapped = toOperatorError(driver, { SourceError, AppError });
    expect(mapped.code).toBe('55P03');
    expect(mapped.message).not.toContain('private connection detail');
  });

  test('retains a confirmed apply receipt when its completion log cannot be written', async () => {
    const committed = { plan_hash: 'a'.repeat(64), result: { applied: true, id: targetId } };
    const receipt = await recordCompletion(committed, '/synthetic-private-log', async () => {
      throw Object.assign(Error('private filesystem detail'), { code: 'ENOSPC' });
    });
    expect(receipt.result).toEqual(committed.result);
    expect(receipt.plan_hash).toBe(committed.plan_hash);
    expect(receipt.warnings[0].code).toBe('COMPLETION_LOG_UNCONFIRMED');
    expect(JSON.stringify(receipt)).not.toContain('private filesystem detail');
  });

  test('retains a confirmed transaction receipt when connection cleanup fails', async () => {
    const committed = { plan_hash: 'a'.repeat(64), result: { applied: true, id: targetId } };
    const db = {
      transaction: async (operation) => operation({}),
      close: async () => {
        throw Error('private connection detail');
      },
    };
    const receipt = await runDatabaseOperation(
      { createDatabase: async () => db },
      'unused-synthetic-peer-url',
      async () => committed,
      false,
    );
    expect(receipt.result).toEqual(committed.result);
    expect(receipt.plan_hash).toBe(committed.plan_hash);
    expect(receipt.warnings[0].code).toBe('DATABASE_CLOSE_UNCONFIRMED');
    expect(JSON.stringify(receipt)).not.toContain('private connection detail');
  });

  function fixture() {
    const operations = [];
    const schemaVersions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    let damaged = false;
    const tx = {
      exec: async (sql) => {
        operations.push(sql);
      },
      lock: async () => {
        operations.push('lock');
      },
      one: async (sql) => {
        if (sql.includes('memberships')) return { role: 'owner' };
        if (sql.includes('module_settings')) return { enabled: 0, config: '{"enabled":false}' };
        if (sql.includes('current_database')) return { name: 'tasks', role: 'tasks' };
        throw Error('unexpected read');
      },
      all: async (sql) =>
        sql.includes('schema_migrations')
          ? schemaVersions.map((version) => ({ version }))
          : [{ id: targetId, digest: damaged ? 'changed' : 'original' }],
    };
    const published = {
      revision: 'published',
      schemaVersion: CURRENT_SCHEMA_VERSION,
      fingerprint: 'operator',
      AppError: Error,
      bind: async (_tx, _actor, input) => {
        if (input.plan_hash) {
          operations.push('apply');
          damaged = true;
        }
        return { plan_hash: 'a'.repeat(64), applied: Boolean(input.plan_hash) };
      },
    };
    const packet = {
      selection,
      input: selectInput(selection, authority),
      sourceSha256: 'source',
      selectionSha256: 'selection',
    };
    return { tx, packet, published, operations, schemaVersions };
  }
  test.each([
    ['older', [1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ['gapped', [1, 2, 4, 5, 6, 7, 8, 9, 10]],
    ['future', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
  ])('refuses a %s schema ledger before the applying domain branch', async (_label, versions) => {
    const f = fixture();
    const preview = await runInTransaction(f.tx, f.packet, f.published);
    f.schemaVersions.splice(0, f.schemaVersions.length, ...versions);
    await assert.rejects(runInTransaction(f.tx, f.packet, f.published, preview.plan_hash), {
      message: /Canonical database schema does not match the pinned published dependency/,
    });
    expect(f.operations).not.toContain('apply');
  });
  test('schema acceptance uses the version exported by the pinned dependency', async () => {
    const f = fixture();
    f.published.schemaVersion = 11;
    await assert.rejects(runInTransaction(f.tx, f.packet, f.published), {
      message: /Canonical database schema does not match the pinned published dependency/,
    });
    expect(f.operations).toEqual([]);
  });
  test.each([undefined, 'invalid'])(
    'refuses an unusable domain plan hash before exposing an apply plan: %s',
    async (planHash) => {
      const f = fixture();
      f.published.bind = async () => ({ plan_hash: planHash, applied: false });
      await assert.rejects(runInTransaction(f.tx, f.packet, f.published), {
        message: /Published domain preview is missing a valid plan hash/,
      });
      expect(f.operations).toEqual([]);
    },
  );
  test('preview never invokes the applying domain branch', async () => {
    const f = fixture();
    const result = await runInTransaction(f.tx, f.packet, f.published);
    expect(result.result.applied).toBe(false);
    expect(f.operations).toEqual([]);
  });
  test('a stale wrapper plan fails before the domain write', async () => {
    const f = fixture();
    await assert.rejects(runInTransaction(f.tx, f.packet, f.published, 'b'.repeat(64)), {
      message: /Preview plan changed/,
    });
    expect(f.operations).not.toContain('apply');
    expect(f.operations.slice(0, 3)).toEqual([
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
      "SET LOCAL lock_timeout='5s'",
      'lock',
    ]);
  });
  test('applies with the exact provider-verified input object and removes the transient plan', async () => {
    const f = fixture();
    let observed;
    f.published.bind = async (_tx, _actor, input) => {
      expect(input).toBe(f.packet.input);
      if (input.plan_hash) observed = input.plan_hash;
      return { plan_hash: 'a'.repeat(64), applied: Boolean(input.plan_hash) };
    };
    const preview = await runInTransaction(f.tx, f.packet, f.published);
    const result = await runInTransaction(f.tx, f.packet, f.published, preview.plan_hash);
    expect(result.result.applied).toBe(true);
    expect(observed).toBe('a'.repeat(64));
    expect(f.packet.input.plan_hash).toBeUndefined();
  });
  test('native row damage aborts the transaction callback after a domain call', async () => {
    const f = fixture();
    const preview = await runInTransaction(f.tx, f.packet, f.published);
    await assert.rejects(runInTransaction(f.tx, f.packet, f.published, preview.plan_hash), {
      message: /Native business data changed/,
    });
    expect(f.operations).toContain('apply');
  });
});
