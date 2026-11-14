import { test, expect } from 'bun:test';
import assert from 'node:assert/strict';
import { configured } from './linear-live-queue.test.mjs';
import { sourceFixture } from './linear-import-fixture.mjs';
import { targetId } from '../../packages/imports/linear-source.mjs';
import { resolveLinearTaskReference } from '../../packages/server/modules/tickets/source-reference.mjs';

const endpoint = (org, source) => '/api/v1/task-references/linear/' + org + '/' + source;

const sourceOrganizationId = 'abcdef01-2345-4abc-8def-0123456789ab';
const sourceIssueId = 'abcdef12-3456-4abc-8def-123456789abc';
const mixedCase = (value) =>
  [...value].map((character, index) => (index % 2 ? character.toUpperCase() : character)).join('');

function sourceWithIdentities(identities) {
  const source = sourceFixture();
  const replacements = new Map(
    Object.entries(identities).map(([name, value]) => [source.ids[name], value]),
  );
  return JSON.parse(JSON.stringify(source), (_key, value) => replacements.get(value) ?? value);
}

for (const [name, casing] of [
  ['uppercase', (value) => value.toUpperCase()],
  ['mixed-case', mixedCase],
]) {
  test(
    'source references resolve ' + name + ' imported UUIDs without changing stored identities',
    async () => {
      const c = await configured(
        sourceWithIdentities({
          org: casing(sourceOrganizationId),
          issue: casing(sourceIssueId),
        }),
      );
      try {
        const id = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
        const readMapping = () =>
          c.f.db.transaction((tx) =>
            tx.one(
              "SELECT source_workspace_id,source_id,target_id FROM linear_source_map WHERE workspace_id=? AND collection='issues' AND target_id=?",
              [c.actor.workspace_id, id],
            ),
          );
        const before = await readMapping();
        expect(before).toEqual({
          source_workspace_id: c.source.ids.org,
          source_id: c.source.ids.issue,
          target_id: id,
        });
        for (const alias of [(value) => value, (value) => value.toUpperCase(), mixedCase]) {
          const result = await c.f.request(
            'GET',
            endpoint(alias(sourceOrganizationId), alias(sourceIssueId)),
          );
          expect(result.status).toBe(200);
          expect(result.data.task.id).toBe(id);
          expect(result.data.path).toBe('/tasks/' + id);
        }
        expect(await readMapping()).toEqual(before);
      } finally {
        await c.f.close();
      }
    },
  );
}

test('source references fail closed for imported case-fold collisions, including a hidden target', async () => {
  const c = await configured(
    sourceWithIdentities({
      org: sourceOrganizationId,
      issue: sourceIssueId.toUpperCase(),
      child: sourceIssueId,
    }),
  );
  try {
    const targets = [c.source.ids.issue, c.source.ids.child].map((sourceId) =>
      targetId(c.actor.workspace_id, c.source.ids.org, 'issues', sourceId),
    );
    expect(new Set(targets).size).toBe(2);
    const mappings = await c.f.db.transaction((tx) =>
      tx.all(
        "SELECT source_id,target_id FROM linear_source_map WHERE workspace_id=? AND source_workspace_id=? AND collection='issues'",
        [c.actor.workspace_id, c.source.ids.org],
      ),
    );
    expect(mappings).toHaveLength(2);
    expect(new Set(mappings.map((mapping) => mapping.source_id.toLowerCase())).size).toBe(1);
    for (const id of targets) {
      expect((await c.f.request('GET', '/api/v1/issues/' + id)).status).toBe(200);
    }
    for (const alias of [(value) => value, (value) => value.toUpperCase(), mixedCase]) {
      expect(
        (await c.f.request('GET', endpoint(alias(sourceOrganizationId), alias(sourceIssueId))))
          .status,
      ).toBe(404);
    }
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET deleted_at=? WHERE workspace_id=? AND id=?', [
        new Date().toISOString(),
        c.actor.workspace_id,
        targets[0],
      ]),
    );
    expect((await c.f.request('GET', '/api/v1/issues/' + targets[1])).status).toBe(200);
    expect((await c.f.request('GET', endpoint(sourceOrganizationId, sourceIssueId))).status).toBe(
      404,
    );
  } finally {
    await c.f.close();
  }
});

test('source reference retains the mapped identity when task codes are reused before and after lookup', async () => {
  const c = await configured();
  try {
    const id = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
    const other = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.child);
    const before = (await c.f.request('GET', '/api/v1/issues/' + id)).data;
    await c.f.db.transaction(async (tx) => {
      await tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
        'SRC-4242',
        4242,
        c.actor.workspace_id,
        id,
      ]);
      await tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
        before.key,
        before.number,
        c.actor.workspace_id,
        other,
      ]);
    });
    const result = await c.f.request('GET', endpoint(c.source.ids.org, c.source.ids.issue));
    expect(result.status).toBe(200);
    expect(result.data.task.id).toBe(id);
    expect(result.data.task.key).toBe('SRC-4242');
    expect(result.data.path).toBe('/tasks/' + id);

    await c.f.db.transaction(async (tx) => {
      await tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
        'SRC-4243',
        4243,
        c.actor.workspace_id,
        id,
      ]);
      await tx.exec('UPDATE issues SET key=?,number=? WHERE workspace_id=? AND id=?', [
        'SRC-4242',
        4242,
        c.actor.workspace_id,
        other,
      ]);
    });
    const followed = await c.f.request(
      'GET',
      '/api/v1/issues/' + result.data.path.slice('/tasks/'.length),
    );
    expect(followed.status).toBe(200);
    expect(followed.data.id).toBe(id);
    expect(followed.data.key).toBe('SRC-4243');
  } finally {
    await c.f.close();
  }
});

test('source reference opens a mapped task that is still awaiting its display code', async () => {
  const c = await configured();
  try {
    const id = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET key=? WHERE workspace_id=? AND id=?', [
        'PENDING-' + id,
        c.actor.workspace_id,
        id,
      ]),
    );
    const result = await c.f.request('GET', endpoint(c.source.ids.org, c.source.ids.issue));
    expect(result.status).toBe(200);
    expect(result.data.path).toBe('/tasks/' + id);
    const followed = await c.f.request(
      'GET',
      '/api/v1/issues/' + result.data.path.slice('/tasks/'.length),
    );
    expect(followed.status).toBe(200);
    expect(followed.data.id).toBe(id);
  } finally {
    await c.f.close();
  }
});

test('source references require authentication and exact organization/source identities', async () => {
  const c = await configured();
  try {
    expect(
      (
        await c.f.request('GET', endpoint(c.source.ids.org, c.source.ids.issue), undefined, {
          anonymous: true,
        })
      ).status,
    ).toBe(401);
    expect(
      (await c.f.request('GET', endpoint(crypto.randomUUID(), c.source.ids.issue))).status,
    ).toBe(404);
    expect((await c.f.request('GET', endpoint(c.source.ids.org, crypto.randomUUID()))).status).toBe(
      404,
    );
    expect((await c.f.request('GET', endpoint('invalid', c.source.ids.issue))).status).toBe(422);
    const native = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
    expect((await c.f.request('GET', endpoint(c.source.ids.org, native))).status).toBe(404);
  } finally {
    await c.f.close();
  }
});

test('source references retain workspace authorization and hide deleted mapped tasks', async () => {
  const c = await configured(
    sourceWithIdentities({
      org: mixedCase(sourceOrganizationId),
      issue: mixedCase(sourceIssueId),
    }),
  );
  try {
    await assert.rejects(
      c.f.db.transaction((tx) =>
        resolveLinearTaskReference(
          tx,
          { ...c.actor, workspace_id: crypto.randomUUID() },
          c.source.ids.org,
          c.source.ids.issue,
        ),
      ),
      { status: 404 },
    );
    const id = targetId(c.actor.workspace_id, c.source.ids.org, 'issues', c.source.ids.issue);
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET deleted_at=? WHERE workspace_id=? AND id=?', [
        new Date().toISOString(),
        c.actor.workspace_id,
        id,
      ]),
    );
    expect((await c.f.request('GET', endpoint(sourceOrganizationId, sourceIssueId))).status).toBe(
      404,
    );
  } finally {
    await c.f.close();
  }
});
