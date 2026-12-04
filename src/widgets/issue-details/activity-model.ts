import type { Activity, ActivityChange, ActivityReference } from '@tickets/contracts';

// Consecutive operations by one person within this gap read as one entry.
export const GROUP_WINDOW_MS = 10 * 60 * 1000;
const UPDATE = 'updated the task';
const missingUpdateDetails = (event: Activity) =>
  (event.summary ?? UPDATE) === UPDATE && !event.changes?.length && !event.details?.length;

// Imported attachment/link summaries contain values; their operation remains the same.
// Unknown wording stays exact so unrelated operations are never guessed into one group.
function operation(event: Activity) {
  if (event.operation) return event.operation;
  const summary = event.summary ?? UPDATE;
  if (event.action === 'linear_imported_change') {
    if (summary.startsWith('updated attachment: ')) return 'updated attachment';
    if (summary === 'updated task links' || summary.startsWith('updated task links: '))
      return 'updated task links';
  }
  return summary;
}

export interface ActivityEntry {
  id: string;
  actor_name: string;
  summary: string;
  created_at: string;
  // Every grouped event stays in chronological order so each field change remains inspectable.
  events: Activity[];
}

// `activity` arrives newest first; entries are returned oldest first, newest `limit` kept.
export function groupActivity(activity: readonly Activity[], limit = 8): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  const actor = (event: Activity) =>
    `${event.actor_id}\u0000${event.actor_source_id ?? ''}\u0000${event.actor_name}`;
  const isComment = (event: Activity) =>
    event.action.includes('comment') || event.data.sourceCommented === true;
  for (const event of [...activity].reverse()) {
    const summary = event.summary ?? UPDATE,
      last = entries.at(-1),
      previous = last?.events.at(-1),
      gap = previous ? Date.parse(event.created_at) - Date.parse(previous.created_at) : NaN;
    if (
      last &&
      previous &&
      operation(event) === operation(previous) &&
      previous.action === event.action &&
      previous.issue_id === event.issue_id &&
      !isComment(previous) &&
      !isComment(event) &&
      !missingUpdateDetails(previous) &&
      !missingUpdateDetails(event) &&
      actor(previous) === actor(event) &&
      Number.isFinite(gap) &&
      gap >= 0 &&
      gap <= GROUP_WINDOW_MS
    ) {
      last.events.push(event);
      last.created_at = event.created_at;
    } else
      entries.push({
        id: event.id,
        actor_name: event.actor_name,
        summary,
        created_at: event.created_at,
        events: [event],
      });
  }
  return entries.slice(-limit);
}

// One sentence per line (UB-100): a change, or a verb such as `created the task`.
export type ActivityLine =
  | { kind: 'change'; change: ActivityChange }
  | { kind: 'note'; text: string }
  | { kind: 'reference'; text: string; reference: ActivityReference };

// The lines of an entry, first line first. `updated the task` is never a line of its own while
// the entry names what changed: the changes are the sentence. Any other verb leads its changes.
export function entryLines(entry: ActivityEntry): ActivityLine[] {
  const lines: ActivityLine[] = [];
  if (entry.summary !== UPDATE) {
    const reference = entry.events.length === 1 ? entry.events[0].reference : undefined;
    lines.push(
      reference
        ? { kind: 'reference', text: reference.verb ?? entry.summary, reference }
        : { kind: 'note', text: entry.summary },
    );
  }
  // Every change line comes before every detail line.
  const details: ActivityLine[] = [];
  for (const event of entry.events) {
    for (const change of event.changes ?? []) lines.push({ kind: 'change', change });
    for (const text of event.details ?? []) details.push({ kind: 'note', text });
  }
  lines.push(...details);
  return lines.length ? lines : [{ kind: 'note', text: entry.summary + ' (details unavailable)' }];
}

// Inline wording of a label change: `added label Bug`, `added labels A B and removed C`.
export function labelPhrases(change: Extract<ActivityChange, { kind: 'labels' }>) {
  const labelNoun = (names: string[]) => (names.length === 1 ? 'label' : 'labels');
  const phrases: { verb: string; names: string[] }[] = [];
  if (change.added.length)
    phrases.push({ verb: 'added ' + labelNoun(change.added), names: change.added });
  if (change.removed.length)
    phrases.push({
      verb: phrases.length ? 'and removed' : 'removed ' + labelNoun(change.removed),
      names: change.removed,
    });
  return phrases;
}

const joinNames = (names: string[]) =>
  names.length < 3 ? names.join(' and ') : names.slice(0, -1).join(', ') + ' and ' + names.at(-1);
const countNoun = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const relationGroupVerbs = new Map([
  ['linked:blocks', 'marked this task as blocking'],
  ['linked:duplicates', 'marked this task as duplicating'],
  ['unlinked:blocks', 'removed blocking relationships to'],
  ['unlinked:duplicates', 'removed duplicate relationships to'],
]);
const repeatedVerbs = new Map([
  ['created the task', 'created this task'],
  ['created the task in Linear', 'created this task in Linear'],
  ['archived the task', 'archived this task'],
  ['moved the task to trash', 'moved this task to trash'],
  ['restored the task', 'restored this task'],
  ['restored the task from the archive', 'restored this task from the archive'],
  ['restored the task from trash', 'restored this task from trash'],
]);

function relationSummary(entry: ActivityEntry) {
  const first = entry.events[0],
    count = entry.events.length;
  const type = first.operation?.split(':')[1] ?? first.data.type;
  const verb = relationGroupVerbs.get(first.action + ':' + String(type)) ?? first.action;
  const identities = entry.events.map((event) =>
    event.reference?.kind === 'task' ? event.reference.id : undefined,
  );
  // Stored codes and relation endpoints do not prove a distinct historical target.
  if (!identities.every(Boolean)) return `${verb} tasks ${count} times`;
  const distinct = new Set(identities).size;
  return `${verb} ${countNoun(distinct, 'task')}${distinct < count ? ` ${count} times` : ''}`;
}

type LabelChange = Extract<ActivityChange, { kind: 'labels' }>;
function labelOperation(changes: LabelChange[], direction: 'added' | 'removed') {
  const occurrences = changes.flatMap((change) => change[direction]);
  const names = [...new Set(occurrences)];
  if (!names.length) return '';
  const shown = names.slice(0, 3);
  if (names.length > 3) shown.push(`${names.length - 3} more`);
  // Repeated display names, especially unavailable placeholders, are not label IDs.
  if (names.length < occurrences.length || names.includes('Unavailable label')) {
    const unit = direction === 'added' ? 'addition' : 'removal';
    return `${direction} labels (${countNoun(occurrences.length, unit)}): ${joinNames(shown)}`;
  }
  return (
    direction +
    ' ' +
    (names.length === 1 ? 'label ' : countNoun(names.length, 'label') + ': ') +
    joinNames(shown)
  );
}
function labelsSummary(changes: ActivityChange[]) {
  const labels = changes.filter((change): change is LabelChange => change.kind === 'labels');
  if (!labels.length || labels.length !== changes.length) return '';
  return [labelOperation(labels, 'added'), labelOperation(labels, 'removed')]
    .filter(Boolean)
    .join('; ');
}
function finalValueIsOrdered(entry: ActivityEntry) {
  const times = entry.events
    .filter((event) => event.changes?.some((change) => change.kind === 'value'))
    .map((event) => Date.parse(event.created_at));
  const last = times.at(-1);
  return last !== undefined && Number.isFinite(last) && times.slice(0, -1).every((at) => at < last);
}
function singleFieldSummary(entry: ActivityEntry, fields: string[], changes: ActivityChange[]) {
  if (fields.length !== 1 || !changes.length) return '';
  if (changes.every((change) => change.kind === 'text'))
    return `edited the description ${changes.length} times`;
  const last = changes.at(-1);
  if (last?.kind !== 'value') return '';
  const outcome = finalValueIsOrdered(entry) ? ` to ${last.to}` : '';
  return `changed ${fields[0]}${outcome} (${countNoun(changes.length, 'change')})`;
}
function changesSummary(entry: ActivityEntry) {
  const changes = entry.events.flatMap((event) => event.changes ?? []);
  const fields = [...new Set(changes.map((change) => change.label))];
  return (
    labelsSummary(changes) ||
    singleFieldSummary(entry, fields, changes) ||
    (fields.length ? 'changed ' + joinNames(fields) : '')
  );
}

function noteFamily(note: string) {
  if (note.startsWith('updated attachment: ')) return 'updated attachment';
  if (note === 'updated task links' || note.startsWith('updated task links: '))
    return 'updated task links';
  return note;
}
function repeatedSummary(summary: string, count: number) {
  if (summary === 'updated attachment') return `updated attachments ${count} times`;
  if (summary === 'updated task links') return `updated task links ${count} times`;
  if (summary === 'reordered the task') return `reordered this task ${count} times`;
  const verb = repeatedVerbs.get(summary);
  return verb ? `${verb} ${count} times` : '';
}
function secondaryActions(event: Activity) {
  // Imported details are action notes from describeImportedChange. Native field
  // events only add reordering; other details (for example file captions) stay in disclosure.
  if (event.action === 'linear_imported_change') return event.details ?? [];
  if (!['updated', 'deleted', 'restored'].includes(event.action)) return [];
  return (event.details ?? []).filter((note) => note === 'reordered the task');
}
function detailSummaries(entry: ActivityEntry) {
  const families = new Map<string, string[]>();
  for (const note of entry.events.flatMap(secondaryActions)) {
    const family = noteFamily(note);
    families.set(family, [...(families.get(family) ?? []), note]);
  }
  return [...families].map(([family, notes]) =>
    notes.length > 1 ? repeatedSummary(family, notes.length) || notes.join('; ') : notes[0],
  );
}
function primarySummary(entry: ActivityEntry) {
  const count = entry.events.length,
    first = entry.events[0],
    op = operation(first);
  if (['linked', 'unlinked'].includes(first.action)) return relationSummary(entry);
  if (op === 'no-task-changes')
    return 'saved without changing task details (' + countNoun(count, 'request') + ')';
  if (first.action === 'attached') return 'attached ' + countNoun(count, 'file');
  if (entry.summary === UPDATE) return '';
  return repeatedSummary(op, count) || `${entry.summary} ${count} times`;
}

// Describe every action family before disclosure. Unknown target identities count
// operations; a distinct-object count requires verified references.
export function groupSummary(entry: ActivityEntry): string {
  const parts = [primarySummary(entry), changesSummary(entry), ...detailSummaries(entry)];
  return (
    parts.filter(Boolean).join('; ') ||
    `updated task details ${entry.events.length} times (details unavailable)`
  );
}
