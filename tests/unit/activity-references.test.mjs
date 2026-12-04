import { test, expect } from 'bun:test';
import { fixture } from './helpers.mjs';
import { presentActivity } from '../../packages/server/modules/tickets/activity.mjs';
import { groupActivity, entryLines } from '../../src/widgets/issue-details/activity-model.ts';
import { activityCommentPreview } from '../../packages/server/modules/tickets/activity-references.mjs';

test('relation history preserves stable target identity, title, direction and no-op writes', async () => {
  const f = await fixture();
  try {
    const source = (await f.create({ title: 'Activity subject' })).data;
    const target = (await f.create({ title: 'Make everything good' })).data;
    const relation = await f.request('POST', '/api/v1/issues/' + source.id + '/relations', {
      target_id: target.id,
      type: 'blocks',
    });
    expect(relation.status).toBe(201);
    expect(
      (
        await f.request('POST', '/api/v1/issues/' + source.id + '/relations', {
          target_id: target.id,
          type: 'blocks',
        })
      ).status,
    ).toBe(201);
    const before = (await f.request('GET', '/api/v1/issues/' + source.id)).data;
    const linked = before.activity.filter((event) => event.action === 'linked');
    expect(linked).toHaveLength(1);
    expect(linked[0].operation).toBe('linked:blocks');
    expect(linked[0].reference).toMatchObject({
      kind: 'task',
      id: target.id,
      label: target.key + ': Make everything good',
      href: '/tasks/' + target.id,
    });
    expect(linked[0].data).toMatchObject({
      target_id: target.id,
      target: target.key,
      target_title: 'Make everything good',
      type: 'blocks',
    });
    await f.request('PATCH', '/api/v1/issues/' + target.id, {
      version: target.version,
      title: 'Renamed later',
    });
    const after = (await f.request('GET', '/api/v1/issues/' + source.id)).data;
    expect(after.activity.find((event) => event.action === 'linked').reference.label).toBe(
      target.key + ': Make everything good',
    );
    expect((await f.request('DELETE', '/api/v1/relations/' + relation.data.id)).status).toBe(200);
    const removed = (await f.request('GET', '/api/v1/issues/' + source.id)).data.activity.find(
      (event) => event.action === 'unlinked',
    );
    expect(removed.reference).toMatchObject({
      id: target.id,
      label: target.key + ': Renamed later',
      href: '/tasks/' + target.id,
    });
    expect(removed.operation).toBe('unlinked:blocks');
  } finally {
    await f.close();
  }
});

test('legacy target codes follow numbering receipts, never a different task that now owns the code', async () => {
  const calls = [];
  const old = {
    id: '11111111-1111-4111-8111-111111111111',
    key: 'TS-99',
    title: 'Original task',
    deleted_at: null,
    created_at: '2026-10-01T00:00:00Z',
  };
  const newer = {
    id: '22222222-2222-4222-8222-222222222222',
    key: 'TS-42',
    title: 'Different task',
    deleted_at: null,
    created_at: '2026-10-01T00:00:00Z',
  };
  const tx = {
    all: async (sql, params) => {
      calls.push([sql, params]);
      expect(params[0]).toBe('workspace');
      if (sql.includes('FROM linear_source_map')) return [];
      if (sql.includes('FROM activity')) return [{ issue_id: old.id, created_at: old.created_at }];
      if (sql.includes('FROM outbox'))
        return [
          {
            created_at: '2026-11-01T00:00:00Z',
            payload: JSON.stringify({
              pairs: [
                { id: old.id, oldCode: 'TS-42', newCode: 'TS-99', version: 1 },
                { id: newer.id, oldCode: 'TS-10', newCode: 'TS-42' },
              ],
            }),
          },
        ];
      return [old, newer].filter((row) => params.includes(row.id) || params.includes(row.key));
    },
  };
  const [shown] = await presentActivity(tx, 'workspace', 'subject', [
    {
      action: 'linked',
      data: { target: 'TS-42', type: 'related' },
      created_at: '2026-10-30T00:00:00Z',
    },
  ]);
  expect(shown.reference.href).toBe('/tasks/' + old.id);
  expect(shown.reference.label).toBe('TS-42: Original task');
  expect(calls.length).toBeLessThanOrEqual(5);
});

test('unavailable and deleted targets retain honest labels without actionable dead links', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const tx = {
    all: async () => [
      { id, key: 'TS-42', title: 'Now deleted', deleted_at: '2026-12-01T00:00:00Z' },
    ],
  };
  const [deleted] = await presentActivity(tx, 'workspace', 'subject', [
    {
      action: 'linked',
      data: { target_id: id, target: 'TS-42', target_title: 'Original title', type: 'related' },
    },
  ]);
  expect(deleted.reference.label).toBe('TS-42: Original title');
  expect(deleted.reference.href).toBeUndefined();
  expect(deleted.reference.unavailable).toBe('Task deleted');
  const [missing] = await presentActivity({ all: async () => [] }, 'workspace', 'subject', [
    {
      action: 'linked',
      data: { target_id: id, target: 'TS-42', target_title: 'Unverified private title' },
    },
  ]);
  expect(missing.reference.label).toBe('TS-42');
  expect(missing.reference.href).toBeUndefined();
  expect(missing.reference.label).not.toContain('Unverified private title');
});

test('legacy unlink selects the other endpoint relative to the activity task', async () => {
  const from = '11111111-1111-4111-8111-111111111111',
    to = '22222222-2222-4222-8222-222222222222';
  const tx = {
    all: async (_sql, params) => {
      expect(params).toEqual(['workspace', from]);
      return [{ id: from, key: 'TS-12', title: 'Other endpoint', deleted_at: null }];
    },
  };
  const [shown] = await presentActivity(tx, 'workspace', to, [
    { action: 'unlinked', data: { source_id: from, target_id: to, type: 'related' } },
  ]);
  expect(shown.reference.href).toBe('/tasks/' + from);
  expect(shown.reference.label).toBe('TS-12: Other endpoint');
});

test('unreadable numbering receipts and same-millisecond migrations never guess identity', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  for (const payload of [
    'broken json',
    JSON.stringify({ pairs: [{ id, oldCode: 'TS-42', newCode: 'TS-99' }] }),
  ]) {
    const tx = {
      all: async (sql) =>
        sql.includes('outbox')
          ? [{ payload, created_at: '2026-11-01T00:00:00Z' }]
          : [
              {
                id,
                key: 'TS-42',
                title: 'Cannot prove this target',
                created_at: '2026-10-01T00:00:00Z',
              },
            ],
    };
    const [shown] = await presentActivity(tx, 'workspace', 'subject', [
      { action: 'linked', created_at: '2026-11-01T00:00:00Z', data: { target: 'TS-42' } },
    ]);
    expect(shown.reference.label).toBe('TS-42');
    expect(shown.reference.href).toBeUndefined();
  }
});

test('file and comment references expose readable names and only authorized destinations', async () => {
  const file = '11111111-1111-4111-8111-111111111111',
    comment = '22222222-2222-4222-8222-222222222222';
  const tx = {
    all: async (sql, params) => {
      expect(params.slice(0, 2)).toEqual(['workspace', 'subject']);
      if (sql.includes('attachments')) {
        expect(sql).toContain("status='ready'");
        return [{ id: file, filename: 'mobile.png' }];
      }
      return [
        {
          id: comment,
          body: 'See **Plan** and [notes](https://example.test/private-token). ![Diagram](https://example.test/image)',
        },
      ];
    },
  };
  const shown = await presentActivity(tx, 'workspace', 'subject', [
    { action: 'attached', data: { attachment_id: file, filename: 'mobile.png' } },
    { action: 'commented', data: { comment_id: comment } },
  ]);
  expect(shown[0].reference).toMatchObject({
    label: 'mobile.png',
    href: '/api/v1/attachments/' + file + '/content',
  });
  expect(shown[1].reference).toMatchObject({
    label: '“See Plan and notes. Diagram”',
    href: '#comment-' + comment,
  });
  expect(JSON.stringify(shown[1].reference)).not.toContain('private-token');
  const unavailable = await presentActivity({ all: async () => [] }, 'workspace', 'subject', [
    { action: 'attached', data: { attachment_id: file, filename: 'mobile.png' } },
    { action: 'commented', data: { comment_id: comment } },
  ]);
  expect(unavailable[0].reference.href).toBeUndefined();
  expect(unavailable[1].reference.href).toBeUndefined();
});

test('foreign task IDs are looked up only inside the current workspace', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const tx = {
    all: async (sql, params) => {
      expect(sql).toContain('workspace_id=?');
      expect(params).toEqual(['allowed-workspace', id]);
      return [];
    },
  };
  const [shown] = await presentActivity(tx, 'allowed-workspace', 'subject', [
    {
      action: 'linked',
      data: { target_id: id, target: 'TS-42', target_title: 'Foreign workspace title' },
    },
  ]);
  expect(shown.reference).toMatchObject({ label: 'TS-42', unavailable: 'Task unavailable' });
  expect(shown.reference.href).toBeUndefined();
});

test('comment previews preserve hard breaks, table cell separation and inline punctuation', () => {
  expect(activityCommentPreview('First  \nsecond **word**.')).toBe('First second word.');
  expect(activityCommentPreview('| Left | Right |\n| --- | --- |\n| One | Two |')).toBe(
    'Left Right One Two',
  );
});

test('legacy code fallback requires unchanged ownership and local existence before the event', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const stamp = '2026-11-01T00:00:00Z';
  const prior = '2026-10-01T00:00:00Z';
  const later = '2026-11-02T00:00:00Z';
  for (const scenario of [
    { updated: prior, expected: true },
    { updated: later, expected: false }, // An older task acquired the code through live sync.
    { updated: stamp, expected: false }, // Same-millisecond ownership cannot be ordered.
    { updated: prior, imported: later, expected: false }, // Backdated source task appended later.
    { updated: prior, imported: prior, expected: true },
    { updated: prior, imported: prior, importStatus: 'staging', expected: false },
    { updated: prior, sourcePerson: true, expected: false }, // Missing import provenance.
    { updated: later, migration: { version: 2 }, expected: false }, // Receipt cannot prove earlier ownership.
    { updated: later, imported: later, migration: { version: 1 }, expected: false },
  ]) {
    const task = {
      id,
      key: 'TS-42',
      title: 'Readable target',
      created_at: prior,
      updated_at: scenario.updated,
      creator_source_id: scenario.sourcePerson ? 'person' : null,
    };
    const tx = {
      all: async (sql) => {
        if (sql.includes('FROM outbox'))
          return scenario.migration
            ? [
                {
                  created_at: later,
                  payload: {
                    pairs: [{ id, oldCode: 'TS-42', newCode: 'TS-99', ...scenario.migration }],
                  },
                },
              ]
            : [];
        if (sql.includes('FROM linear_source_map'))
          return scenario.imported
            ? [
                {
                  target_id: id,
                  completed_at: scenario.imported,
                  status: scenario.importStatus ?? 'completed',
                },
              ]
            : [];
        if (sql.includes('FROM activity'))
          return scenario.imported || scenario.sourcePerson
            ? []
            : [{ issue_id: id, created_at: prior }];
        return [task];
      },
    };
    const [shown] = await presentActivity(tx, 'workspace', 'subject', [
      { action: 'linked', created_at: stamp, data: { target: 'TS-42', type: 'related' } },
    ]);
    expect(Boolean(shown.reference.href)).toBe(scenario.expected);
    expect(shown.reference.label).toBe(scenario.expected ? 'TS-42: Readable target' : 'TS-42');
  }
});

test('only positively unchanged historical requests get a distinct no-change presentation', async () => {
  for (const data of [
    {},
    { position: { from: 2, to: 2 } },
    { title: { from: 'Same', to: 'Same' } },
    { label_ids: { from: ['one', 'two'], to: ['two', 'one'] } },
  ]) {
    const [shown] = await presentActivity({ all: async () => [] }, 'workspace', 'subject', [
      { action: 'updated', data: JSON.stringify(data) },
    ]);
    expect(shown).toMatchObject({
      summary: 'saved without changing task details',
      operation: 'no-task-changes',
      changes: [],
      details: [],
    });
  }
  for (const data of [
    'not json',
    { unknown: { from: 1, to: 1 } },
    { position: { from: 1 } },
    { archived: true },
  ]) {
    const [shown] = await presentActivity({ all: async () => [] }, 'workspace', 'subject', [
      { action: 'updated', data },
    ]);
    expect(shown.operation).not.toBe('no-task-changes');
  }
});

test('unchanged or malformed position does not masquerade as reordering beside a real edit', async () => {
  for (const position of [{ from: 2, to: 2 }, { from: 2 }]) {
    const [shown] = await presentActivity({ all: async () => [] }, 'workspace', 'subject', [
      { action: 'updated', data: { title: { from: 'Before', to: 'After' }, position } },
    ]);
    expect(shown.changes).toHaveLength(1);
    expect(shown.details).toEqual([]);
  }
});

test('a legitimate provisional code in a numbering receipt does not poison unrelated historical links', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const pending = '22222222-2222-4222-8222-222222222222';
  const task = { id, key: 'TS-99', title: 'Original task', created_at: '2026-10-01T00:00:00Z' };
  for (const oldCode of ['PENDING-' + pending, 'PENDING-invalid']) {
    const tx = {
      all: async (sql) => {
        if (sql.includes('FROM outbox'))
          return [
            {
              created_at: '2026-11-01T00:00:00Z',
              payload: {
                pairs: [
                  { id, oldCode: 'TS-42', newCode: 'TS-99', version: 1 },
                  { id: pending, oldCode, newCode: 'TS-100', version: 1 },
                ],
              },
            },
          ];
        if (sql.includes('FROM linear_source_map')) return [];
        if (sql.includes('FROM activity')) return [{ issue_id: id, created_at: task.created_at }];
        return [task];
      },
    };
    const [shown] = await presentActivity(tx, 'workspace', 'subject', [
      {
        action: 'linked',
        created_at: '2026-10-30T00:00:00Z',
        data: { target: 'TS-42', type: 'related' },
      },
    ]);
    expect(Boolean(shown.reference.href)).toBe(oldCode === 'PENDING-' + pending);
  }
});

test('unprojectable historical updates remain visible and cannot establish a grouped field outcome', async () => {
  for (const raw of ['not-json', { unsupported: { from: 'before', to: 'after' } }]) {
    const rows = await presentActivity({ all: async () => [] }, 'workspace', 'subject', [
      {
        id: 'unknown',
        actor_id: 'alex',
        actor_name: 'Alex',
        action: 'updated',
        created_at: '2026-12-04T10:00:01Z',
        data: raw,
      },
      {
        id: 'known',
        actor_id: 'alex',
        actor_name: 'Alex',
        action: 'updated',
        created_at: '2026-12-04T10:00:00Z',
        data: { title: { from: 'Before', to: 'After' } },
      },
    ]);
    const entries = groupActivity(rows);
    expect(entries).toHaveLength(2);
    expect(entryLines(entries[0])).toEqual([
      {
        kind: 'change',
        change: { kind: 'value', field: 'title', label: 'Title', from: 'Before', to: 'After' },
      },
    ]);
    expect(entryLines(entries[1])).toEqual([
      { kind: 'note', text: 'updated the task (details unavailable)' },
    ]);
    const reversed = rows
      .map((row, index) => ({ ...row, created_at: rows[1 - index].created_at }))
      .reverse();
    expect(groupActivity(reversed)).toHaveLength(2);
  }
});
