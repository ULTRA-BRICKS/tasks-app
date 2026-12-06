import { test, expect } from 'bun:test';
import type { Activity, ActivityChange } from '../../packages/contracts/types.ts';
import {
  entryLines,
  groupActivity,
  labelPhrases,
} from '../../src/widgets/issue-details/activity-model.ts';
import { describeImportedChange } from '../../packages/server/modules/tickets/activity.mjs';
import { diffText } from '../../src/shared/lib/text-diff.ts';

let serial = 0;
const event = (minute: number, patch: Partial<Activity> = {}): Activity => ({
  id: `event-${++serial}`,
  actor_id: 'alex',
  actor_name: 'Alex',
  action: 'updated',
  summary: 'updated the task',
  changes: [{ kind: 'value', field: 'status', label: 'Status', from: 'A', to: 'B' }],
  details: [],
  data: {},
  created_at: new Date(Date.UTC(2026, 8, 29, 10, minute)).toISOString(),
  ...patch,
});
// The API returns newest first.
const newestFirst = (...events: Activity[]) => events.reverse();

test('consecutive updates by one person within ten minutes form one entry keeping every change', () => {
  const first = event(0),
    second = event(9, {
      changes: [{ kind: 'value', field: 'status', label: 'Status', from: 'B', to: 'C' }],
    }),
    third = event(20);
  const entries = groupActivity(newestFirst(first, second, third));
  expect(entries.map((entry) => entry.events.map((e) => e.id))).toEqual([
    [first.id, second.id],
    [third.id],
  ]);
  // Repeated edits of one field are not collapsed into a net change.
  expect(entries[0].events.flatMap((e) => e.changes)).toHaveLength(2);
  expect(entries[0].created_at).toBe(second.created_at);
});

test('another actor, a same-named imported person or a non-update event breaks a group', () => {
  const alex = event(0),
    sam = event(1, { actor_id: 'sam', actor_name: 'Sam' }),
    importedAlex = event(2, {
      actor_id: 'sam',
      actor_source_id: 'imported-alex',
      actor_name: 'Alex',
    }),
    comment = event(3, {
      actor_id: 'sam',
      actor_source_id: 'imported-alex',
      action: 'commented',
      summary: 'added a comment',
      changes: [],
    }),
    after = event(4, { actor_id: 'sam', actor_source_id: 'imported-alex', actor_name: 'Alex' });
  const entries = groupActivity(newestFirst(alex, sam, importedAlex, comment, after));
  expect(entries.map((entry) => entry.events.length)).toEqual([1, 1, 1, 1, 1]);
  expect(entries.map((entry) => entry.summary)).toEqual([
    'updated the task',
    'updated the task',
    'updated the task',
    'added a comment',
    'updated the task',
  ]);
});

test.each([
  ['attached', 'attached a file'],
  ['linked', 'linked a task'],
  ['unlinked', 'removed a task link'],
  ['archived', 'archived the task'],
  ['restored', 'restored the task'],
  ['linear_imported_change', 'archived the task'],
])('consecutive %s operations form one group without losing original events', (action, summary) => {
  const first = event(0, { action, summary, changes: [], details: ['first detail'] }),
    second = event(9, { action, summary, changes: [], details: ['second detail'] });
  const activity = Object.freeze(newestFirst(first, second));
  const snapshot = JSON.stringify(activity);
  const entries = groupActivity(activity);
  expect(entries).toHaveLength(1);
  expect(entries[0].events).toEqual([first, second]);
  expect(entries[0].events[0]).toBe(first);
  expect(entries[0].events[1]).toBe(second);
  expect(entries[0].created_at).toBe(second.created_at);
  expect(JSON.stringify(activity)).toBe(snapshot);
});

test('operation and displayed verb changes break otherwise adjacent groups', () => {
  const entries = groupActivity(
    newestFirst(
      event(0),
      event(1, { action: 'linear_imported_change' }),
      event(2, { action: 'linear_imported_change', summary: 'archived the task' }),
      event(3, { action: 'linear_imported_change' }),
    ),
  );
  expect(entries.map((entry) => entry.events.length)).toEqual([1, 1, 1, 1]);
});

test.each([
  { action: 'commented', summary: 'added a comment' },
  { action: 'edited comment', summary: 'edited a comment' },
  { action: 'linear_imported_change', data: { sourceCommented: true } },
] as Partial<Activity>[])(
  'comments remain separate even for matching operations and authors: %j',
  (patch) => {
    const entries = groupActivity(newestFirst(event(0, patch), event(1, patch), event(2, patch)));
    expect(entries.map((entry) => entry.events.length)).toEqual([1, 1, 1]);
  },
);

test('invalid or reversed timestamps break grouping without reordering history', () => {
  const first = event(0),
    invalid = event(1, { created_at: 'unknown' }),
    later = event(4),
    earlier = event(3),
    after = event(5);
  const entries = groupActivity(newestFirst(first, invalid, later, earlier, after));
  expect(entries.map((entry) => entry.events.map((item) => item.id))).toEqual([
    [first.id],
    [invalid.id],
    [later.id],
    [earlier.id, after.id],
  ]);
});

test('the existing ten-minute session boundary is inclusive and gaps separate groups', () => {
  const entries = groupActivity(newestFirst(event(0), event(10), event(21)));
  expect(entries.map((entry) => entry.events.length)).toEqual([2, 1]);
});

test('only the newest entries are kept, oldest first', () => {
  const events = Array.from({ length: 12 }, (_, i) => event(i * 20, { actor_id: `person-${i}` }));
  const entries = groupActivity(newestFirst(...events), 8);
  expect(entries.map((entry) => entry.id)).toEqual(events.slice(4).map((e) => e.id));
});

// UB-100: an entry is one sentence per line, never an `updated the task` heading above its changes.
test('a single change is the whole entry: one change line and no summary heading', () => {
  const [entry] = groupActivity([event(0)]);
  expect(entryLines(entry)).toEqual([
    {
      kind: 'change',
      change: { kind: 'value', field: 'status', label: 'Status', from: 'A', to: 'B' },
    },
  ]);
});

test('expanded entry details retain every change and note', () => {
  const labels: ActivityChange = {
      kind: 'labels',
      field: 'labels',
      label: 'Labels',
      added: ['Bug'],
      removed: [],
    },
    description: ActivityChange = {
      kind: 'text',
      field: 'description',
      label: 'Description',
      from: 'a',
      to: 'b',
    };
  const [entry] = groupActivity(
    newestFirst(
      event(0),
      event(1, { changes: [labels, description] }),
      event(2, { changes: [], details: ['reordered the task'] }),
    ),
  );
  expect(
    entryLines(entry).map((line) => (line.kind === 'change' ? line.change : line.text)),
  ).toEqual([
    { kind: 'value', field: 'status', label: 'Status', from: 'A', to: 'B' },
    labels,
    description,
    'reordered the task',
  ]);
});

test('events without field changes read as their verb; another verb leads its changes', () => {
  const line = (patch: Partial<Activity>) => entryLines(groupActivity([event(0, patch)])[0]);
  expect(line({ changes: [], details: ['reordered the task'] })).toEqual([
    { kind: 'note', text: 'reordered the task' },
  ]);
  // A legacy row that recorded nothing presentable makes its missing details explicit.
  expect(line({ changes: undefined, details: undefined })).toEqual([
    { kind: 'note', text: 'updated the task (details unavailable)' },
  ]);
  expect(line({ action: 'created', summary: 'created the task', changes: [] })).toEqual([
    { kind: 'note', text: 'created the task' },
  ]);
  expect(
    line({
      action: 'linear_imported_change',
      summary: 'archived the task',
      details: ['moved the task to trash'],
    }),
  ).toEqual([
    { kind: 'note', text: 'archived the task' },
    {
      kind: 'change',
      change: { kind: 'value', field: 'status', label: 'Status', from: 'A', to: 'B' },
    },
    { kind: 'note', text: 'moved the task to trash' },
  ]);
});

test('label changes read inline with singular and plural wording', () => {
  const labels = (added: string[], removed: string[]) =>
    labelPhrases({ kind: 'labels', field: 'labels', label: 'Labels', added, removed });
  expect(labels(['Bug'], [])).toEqual([{ verb: 'added label', names: ['Bug'] }]);
  expect(labels([], ['Backend', 'Search'])).toEqual([
    { verb: 'removed labels', names: ['Backend', 'Search'] },
  ]);
  expect(labels(['Bug', 'Frontend'], ['Backend'])).toEqual([
    { verb: 'added labels', names: ['Bug', 'Frontend'] },
    { verb: 'and removed', names: ['Backend'] },
  ]);
});

test('description diff marks changed lines and only the words that changed', () => {
  const rows = diffText('Intro\nShip on Monday\nOutro', 'Intro\nShip on Friday\nOutro\nNew line');
  expect(rows).toEqual([
    { type: 'same', parts: [{ type: 'same', text: 'Intro' }] },
    {
      type: 'removed',
      parts: [
        { type: 'same', text: 'Ship on ' },
        { type: 'removed', text: 'Monday' },
      ],
    },
    {
      type: 'added',
      parts: [
        { type: 'same', text: 'Ship on ' },
        { type: 'added', text: 'Friday' },
      ],
    },
    { type: 'same', parts: [{ type: 'same', text: 'Outro' }] },
    { type: 'added', parts: [{ type: 'added', text: 'New line' }] },
  ]);
});

test('description diff summarizes distant unchanged lines and handles empty and huge texts', () => {
  const body = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const changed = [...body];
  changed[10] = 'line ten';
  const rows = diffText(body.join('\n'), changed.join('\n'))!;
  // Collapsed context keeps its lines so the reader can expand them in place.
  expect(rows[0]).toEqual({ type: 'skip', lines: body.slice(0, 8) });
  expect(rows.at(-1)).toEqual({ type: 'skip', lines: body.slice(13) });
  expect(rows.filter((row) => row.type !== 'skip').map((row) => row.type)).toEqual([
    'same',
    'same',
    'removed',
    'added',
    'same',
    'same',
  ]);
  expect(diffText('', 'First')).toEqual([
    { type: 'added', parts: [{ type: 'added', text: 'First' }] },
  ]);
  expect(diffText('Gone', '')).toEqual([
    { type: 'removed', parts: [{ type: 'removed', text: 'Gone' }] },
  ]);
  // Line-ending conversions alone are not content changes.
  expect(diffText('a\r\nb', 'a\nb')).toEqual([{ type: 'skip', lines: ['a', 'b'] }]);
  const huge = (seed: string) => Array.from({ length: 1200 }, (_, i) => `${seed} ${i}`).join('\n');
  expect(diffText(huge('old'), huge('new'))).toBeNull();
  // A pasted document has no pairs to compare but would still render one row per line.
  const pasted = Array.from({ length: 4001 }, (_, i) => `pasted ${i}`).join('\n');
  expect(diffText('', pasted)).toBeNull();
  expect(diffText(pasted, '')).toBeNull();
});

test('known imported attachment and task-link operations group across different values', () => {
  const first = event(0, {
    action: 'linear_imported_change',
    summary: 'updated attachment: Desktop layout',
    changes: [],
  });
  const second = event(1, {
    action: 'linear_imported_change',
    summary: 'updated attachment: Phone layout',
    changes: [],
  });
  const link = event(2, {
    action: 'linear_imported_change',
    summary: 'updated task links: GL-1',
    changes: [],
  });
  const nextLink = event(3, {
    action: 'linear_imported_change',
    summary: 'updated task links: GL-2',
    changes: [],
  });
  const unknown = event(4, {
    action: 'linear_imported_change',
    summary: 'Future operation: A',
    changes: [],
  });
  const another = event(5, {
    action: 'linear_imported_change',
    summary: 'Future operation: B',
    changes: [],
  });
  const input = Object.freeze(newestFirst(first, second, link, nextLink, unknown, another));
  const snapshot = JSON.stringify(input);
  expect(groupActivity(input).map((group) => group.events.map((event) => event.summary))).toEqual([
    [first.summary, second.summary],
    [link.summary, nextLink.summary],
    [unknown.summary],
    [another.summary],
  ]);
  expect(JSON.stringify(input)).toBe(snapshot);
});

test('actual imported comment presentation stays separate regardless of the tracker wording', () => {
  const raw = { sourceCommented: true, fromPriority: 1, toPriority: 2 };
  const presentation = describeImportedChange(raw);
  const first = event(0, {
    ...presentation,
    action: 'linear_imported_change',
    data: raw,
  } as Partial<Activity>);
  const second = event(1, { ...first, id: 'next-imported-comment' });
  const snapshot = JSON.stringify([first, second]);
  const groups = groupActivity(newestFirst(first, second));
  expect(groups.map((group) => group.events.length)).toEqual([1, 1]);
  expect(groups[0].events[0]).toBe(first);
  expect(groups[1].events[0]).toBe(second);
  expect(JSON.stringify([first, second])).toBe(snapshot);
});
