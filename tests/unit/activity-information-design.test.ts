import { expect, test } from 'bun:test';
import type { Activity } from '../../packages/contracts/types.ts';
import {
  groupActivity,
  groupSummary,
  entryLines,
} from '../../src/widgets/issue-details/activity-model.ts';

const event = (
  id: string,
  action: string,
  summary: string,
  extra: Partial<Activity> = {},
): Activity => ({
  id,
  actor_id: 'alex',
  actor_name: 'Alex',
  issue_id: 'source',
  action,
  summary,
  data: {},
  created_at: '2026-12-04T10:00:00Z',
  changes: [],
  details: [],
  ...extra,
});
const group = (...events: Activity[]) => groupActivity(events.reverse())[0];

test('link groups name the operation while each original line names its actual target', () => {
  const a = event('a', 'linked', 'linked task', {
    operation: 'linked:related',
    reference: {
      kind: 'task',
      id: 'one',
      label: 'TS-42: Make everything good',
      href: '/tasks/one',
    },
  });
  const b = event('b', 'linked', 'linked task', {
    operation: 'linked:related',
    reference: {
      kind: 'task',
      id: 'two',
      label: 'TS-43: Keep every useful detail',
      href: '/tasks/two',
    },
  });
  const entry = group(a, b);
  expect(entry.events).toHaveLength(2);
  expect(groupSummary(entry)).toBe('linked 2 tasks');
  expect(entryLines({ ...entry, events: [a] })).toEqual([
    { kind: 'reference', text: 'linked task', reference: a.reference! },
  ]);
});

test('all homogeneous operations describe their object and never count one task as many tasks', () => {
  const cases = [
    ['unlinked', 'unlinked task', 'unlinked tasks 2 times'],
    ['attached', 'attached file', 'attached 2 files'],
    ['archived', 'archived the task', 'archived this task 2 times'],
    ['deleted', 'moved the task to trash', 'moved this task to trash 2 times'],
    ['restored', 'restored the task', 'restored this task 2 times'],
    [
      'updated',
      'restored the task from the archive',
      'restored this task from the archive 2 times',
    ],
  ];
  for (const [action, summary, expected] of cases)
    expect(groupSummary(group(event('a', action, summary), event('b', action, summary)))).toBe(
      expected,
    );
});

test('mixed field edits name all changed fields and keep reordering visible', () => {
  const entry = group(
    event('a', 'updated', 'updated the task', {
      changes: [{ kind: 'value', field: 'status', label: 'Status', from: 'Todo', to: 'Done' }],
    }),
    event('b', 'updated', 'updated the task', {
      changes: [
        { kind: 'text', field: 'description', label: 'Description', from: 'Before', to: 'After' },
      ],
      details: ['reordered the task'],
    }),
  );
  expect(groupSummary(entry)).toBe('changed Status and Description; reordered the task');
});

test('relation directions, different tasks, invalid time and different actors cannot merge', () => {
  const a = event('a', 'linked', 'linked task', { operation: 'linked:related' });
  for (const extra of [
    { operation: 'linked:blocks' },
    { issue_id: 'other' },
    { actor_id: 'other' },
    { created_at: 'invalid' },
  ])
    expect(groupActivity([event('b', 'linked', 'linked task', extra), a])).toHaveLength(2);
});

test('label-only groups name additions and removals without hiding the operation', () => {
  const label = (id: string, added: string[], removed: string[]) =>
    event(id, 'updated', 'updated the task', {
      changes: [{ kind: 'labels', field: 'labels', label: 'Labels', added, removed }],
    });
  expect(groupSummary(group(label('a', ['Bug'], []), label('b', ['Frontend'], [])))).toBe(
    'added 2 labels: Bug and Frontend',
  );
  expect(groupSummary(group(label('a', ['Bug'], []), label('b', [], ['Backend'])))).toBe(
    'added label Bug; removed label Backend',
  );
});

test('repeated scalar and description edits state the outcome while preserving every intermediate event', () => {
  const change = (id: string, from: string, to: string) =>
    event(id, 'updated', 'updated the task', {
      changes: [{ kind: 'value', field: 'status', label: 'Status', from, to }],
    });
  const first = change('a', 'Todo', 'Done');
  const second = { ...change('b', 'Done', 'Todo'), created_at: '2026-12-04T10:00:01Z' };
  const entry = group(first, second);
  expect(groupSummary(entry)).toBe('changed Status to Todo (2 changes)');
  expect(entry.events).toHaveLength(2);
  expect(
    groupSummary(
      group(
        event('a', 'updated', 'updated the task', {
          changes: [
            { kind: 'text', field: 'description', label: 'Description', from: 'a', to: 'b' },
          ],
        }),
        event('b', 'updated', 'updated the task', {
          changes: [
            { kind: 'text', field: 'description', label: 'Description', from: 'b', to: 'c' },
          ],
        }),
      ),
    ),
  ).toBe('edited the description 2 times');
});

test('historical no-change requests never inflate adjacent real update groups', () => {
  const noChange = (id: string) =>
    event(id, 'updated', 'saved without changing task details', { operation: 'no-task-changes' });
  const actual = event('real', 'updated', 'updated the task', {
    changes: [{ kind: 'value', field: 'status', label: 'Status', from: 'Todo', to: 'Done' }],
  });
  const entries = groupActivity([actual, noChange('second'), noChange('first')]);
  expect(entries.map((entry) => entry.events.length)).toEqual([2, 1]);
  expect(groupSummary(entries[0])).toBe('saved without changing task details (2 requests)');
  expect(entryLines(entries[1])).toHaveLength(1);
});

test('relationship object counts require verified task identities, including unavailable endpoints', () => {
  const ref = (id?: string, deleted = false) => ({
    kind: 'task' as const,
    label: 'TS-42: Historical task',
    ...(id ? { id } : {}),
    ...(deleted ? { unavailable: 'Task deleted' } : {}),
  });
  const linked = (id: string, reference?: Activity['reference'], data: Activity['data'] = {}) =>
    event(id, 'linked', 'linked a task', { operation: 'linked:related', reference, data });
  const cases: [Activity[], string][] = [
    [
      [linked('a', ref('one'), { target: 'TS-42' }), linked('b', ref('two'), { target: 'TS-42' })],
      'linked 2 tasks',
    ],
    [
      [linked('a', ref('one'), { target: 'TS-42' }), linked('b', ref('one'), { target: 'TS-99' })],
      'linked 1 task 2 times',
    ],
    [
      [linked('a', ref(), { target: 'TS-42' }), linked('b', ref(), { target: 'TS-42' })],
      'linked tasks 2 times',
    ],
    [
      [linked('a', ref('one'), { target_id: 'one' }), linked('b', ref(), { target_id: 'one' })],
      'linked tasks 2 times',
    ],
    [[linked('a', ref('one', true)), linked('b', ref('two', true))], 'linked 2 tasks'],
    [[linked('a', ref('one', true)), linked('b', ref('one', true))], 'linked 1 task 2 times'],
  ];
  for (const [events, expected] of cases) expect(groupSummary(group(...events))).toBe(expected);
  const unlink = (id: string, reference?: Activity['reference']) =>
    event(id, 'unlinked', 'removed a task link', {
      operation: 'unlinked:unknown',
      reference,
      data: { relation_id: id, target_id: 'subject' },
    });
  expect(groupSummary(group(unlink('a'), unlink('b')))).toBe('unlinked tasks 2 times');
  expect(groupSummary(group(unlink('a', ref('one')), unlink('b', ref('two'))))).toBe(
    'unlinked 2 tasks',
  );
});

test('timestamp ties do not claim that UUID order establishes the final scalar value', () => {
  const later = event('a-later', 'updated', 'updated the task', {
    changes: [{ kind: 'value', field: 'status', label: 'Status', from: 'Done', to: 'Canceled' }],
  });
  const earlier = event('z-earlier', 'updated', 'updated the task', {
    changes: [{ kind: 'value', field: 'status', label: 'Status', from: 'Todo', to: 'Done' }],
  });
  // API ties sort by UUID descending; reversing produces the wrong causal order.
  const [entry] = groupActivity([earlier, later]);
  expect(groupSummary(entry)).toBe('changed Status (2 changes)');
  expect(entry.events.map((item) => item.id)).toEqual(['a-later', 'z-earlier']);
});

test('unknown or duplicate label names count additions without asserting one label identity', () => {
  const label = (id: string, name: string) =>
    event(id, 'linear_imported_change', 'updated the task', {
      changes: [{ kind: 'labels', field: 'labels', label: 'Labels', added: [name], removed: [] }],
    });
  expect(
    groupSummary(group(label('one', 'Unavailable label'), label('two', 'Unavailable label'))),
  ).toBe('added labels (2 additions): Unavailable label');
  expect(groupSummary(group(label('one', 'Bug'), label('two', 'Bug')))).toBe(
    'added labels (2 additions): Bug',
  );
});

test('collapsed imported groups retain secondary action families and field changes', () => {
  const attachment = (id: string, details: string[] = []) =>
    event(id, 'linear_imported_change', 'updated attachment: ' + id + '.png', { details });
  expect(
    groupSummary(group(attachment('one', ['updated task links: TS-42']), attachment('two'))),
  ).toBe('updated attachments 2 times; updated task links: TS-42');
  const archive = (id: string) =>
    event(id, 'linear_imported_change', 'archived the task', {
      changes: [{ kind: 'value', field: 'status', label: 'Status', from: 'Todo', to: 'Done' }],
      details: ['updated attachment: plan.png', 'updated task links: TS-42'],
    });
  expect(groupSummary(group(archive('one'), archive('two')))).toBe(
    'archived this task 2 times; changed Status (2 changes); updated attachments 2 times; updated task links 2 times',
  );
});

test('attachment captions remain in disclosure without becoming extra actions in the heading', () => {
  const captions = ['Desktop before', 'Phone after', 'updated task links: release-notes.png'];
  const events = captions.map((caption, index) =>
    event(String(index), 'attached', 'attached a file', {
      details: [caption],
    }),
  );
  const entry = group(...events);
  expect(groupSummary(entry)).toBe('attached 3 files');
  for (const [index, item] of events.entries())
    expect(entryLines({ ...entry, events: [item] })).toEqual([
      { kind: 'note', text: 'attached a file' },
      { kind: 'note', text: captions[index] },
    ]);
});
