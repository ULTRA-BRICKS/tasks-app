// References keep audit identity separate from current display codes. Every lookup is scoped.
import { uuid } from '../../../imports/linear-source.mjs';
import { parseMarkdown } from '../../../generated/server-markdown.mjs';

const codePattern = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,14}$/;
const clean = (value, limit = 300) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const code = (value) => (typeof value === 'string' && codePattern.test(value) ? value : '');
const previousCode = (value) =>
  code(value) ||
  (typeof value === 'string' && value.startsWith('PENDING-') && uuid(value.slice(8)));
const ids = (values) => [...new Set(values.filter(uuid))];
const chunks = (values) =>
  Array.from({ length: Math.ceil(values.length / 400) }, (_, n) =>
    values.slice(n * 400, (n + 1) * 400),
  );
const placeholders = (values) => values.map(() => '?').join(',');
const relationActions = new Set(['linked', 'unlinked']);
const commentActions = new Set(['commented', 'edited comment']);
const blockText = new Set([
  'paragraph',
  'heading',
  'listItem',
  'blockquote',
  'tableRow',
  'tableCell',
]);

function markdownText(node) {
  if (['text', 'inlineCode'].includes(node.type)) return node.value;
  if (node.type === 'break') return '\n';
  if (node.type === 'code') return node.value + '\n';
  if (node.type === 'image' || node.type === 'imageReference') return node.alt || 'Image';
  return (node.children?.map(markdownText).join('') ?? '') + (blockText.has(node.type) ? '\n' : '');
}
export function activityCommentPreview(value) {
  const plain = clean(markdownText(parseMarkdown(typeof value === 'string' ? value : '')), 100000);
  return plain.length > 120 ? plain.slice(0, 120) + '…' : plain;
}

function targetId(row, issueId) {
  if (row.action !== 'unlinked' || !row.data.source_id || !row.data.target_id)
    return row.data.target_id;
  if (row.data.source_id === issueId) return row.data.target_id;
  return row.data.target_id === issueId ? row.data.source_id : null;
}
const relationVerbs = {
  linked: {
    related: 'linked task',
    blocks: 'marked this task as blocking',
    duplicates: 'marked this task as duplicating',
  },
  unlinked: {
    related: 'unlinked task',
    blocks: 'removed blocking relationship to',
    duplicates: 'removed duplicate relationship to',
  },
};
function relationType(row) {
  return ['related', 'blocks', 'duplicates'].includes(row.data.type) ? row.data.type : 'unknown';
}
async function loadRecords(tx, sql, parameters, values) {
  const records = [];
  for (const batch of chunks(values))
    records.push(
      ...(await tx.all(sql + ' IN (' + placeholders(batch) + ')', [...parameters, ...batch])),
    );
  return records;
}
async function loadTasks(tx, workspace, column, values, tasks, byCode) {
  const records = await loadRecords(
    tx,
    `SELECT id,key,title,deleted_at,created_at,updated_at FROM issues WHERE workspace_id=? AND ${column}`,
    [workspace],
    values,
  );
  for (const task of records) {
    tasks.set(task.id, task);
    byCode.set(task.key, task);
  }
}

function parseMigration(row) {
  try {
    const data = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    const at = Date.parse(row.created_at);
    if (!Array.isArray(data?.pairs) || !Number.isFinite(at)) return null;
    if (
      !data.pairs.every(
        (pair) => uuid(pair?.id) && previousCode(pair.oldCode) && code(pair.newCode),
      )
    )
      return null;
    return { at, pairs: data.pairs };
  } catch {
    return null;
  }
}
function legacyIdentity(row, migrations, byCode) {
  const at = Date.parse(row.created_at),
    key = row.data.target;
  if (!Number.isFinite(at)) return null;
  // A same-millisecond event cannot be ordered against a migration (see UB-81).
  const touchesCode = (pair) => pair.oldCode === key || pair.newCode === key;
  if (migrations.some((item) => item.at === at && item.pairs.some(touchesCode))) return null;
  const changedFromCode = (pair) => pair.oldCode === key;
  const migration = migrations.find((item) => item.at > at && item.pairs.some(changedFromCode));
  if (migration) {
    const matches = migration.pairs.filter(changedFromCode);
    // A receipt proves ownership at migration time. Version one also proves that the
    // task was not silently reassigned a code before that migration.
    return matches.length === 1 && matches[0].version === 1 ? matches[0].id : null;
  }
  const current = byCode.get(key);
  // Live source reconciliation can assign a code without a numbering receipt.
  // Every such assignment advances updated_at, so a later-modified row is ambiguous.
  return current && Date.parse(current.updated_at) < at ? current.id : null;
}
function existedAt(task, imports, creations, at) {
  if (!task || !(Date.parse(task.created_at) < at)) return false;
  if (creations.some((item) => item.issue_id === task.id && Date.parse(item.created_at) < at))
    return true;
  const receipts = imports.filter((item) => item.target_id === task.id);
  // Imported rows preserve source timestamps; a completed local receipt proves existence.
  return (
    receipts.length > 0 &&
    receipts.every(
      (item) =>
        item.status === 'completed' && Date.parse(item.completed_at ?? item.created_at) < at,
    )
  );
}
async function legacyTargets(tx, workspace, rows, tasks, byCode) {
  const resolved = new Map();
  if (!rows.length) return resolved;
  const receipts = await tx.all(
    "SELECT payload,created_at FROM outbox WHERE workspace_id=? AND provider='linear-numbering' AND event='canonical-migration' AND status='state' ORDER BY created_at,id",
    [workspace],
  );
  const migrations = receipts.map(parseMigration);
  if (migrations.some((item) => !item)) return resolved;
  for (const row of rows) {
    const id = legacyIdentity(row, migrations, byCode);
    if (id) resolved.set(row, id);
  }
  await loadTasks(
    tx,
    workspace,
    'id',
    ids([...resolved.values()].filter((id) => !tasks.has(id))),
    tasks,
    byCode,
  );
  const imports = await loadRecords(
    tx,
    "SELECT m.target_id,r.created_at,r.completed_at,r.status FROM linear_source_map m JOIN linear_imports r ON r.workspace_id=m.workspace_id AND r.id=m.import_id WHERE m.workspace_id=? AND m.collection='issues' AND m.target_id",
    [workspace],
    ids([...resolved.values()]),
  );
  const creations = await loadRecords(
    tx,
    "SELECT issue_id,created_at FROM activity WHERE workspace_id=? AND action='created' AND issue_id",
    [workspace],
    ids([...resolved.values()]),
  );
  for (const [row, id] of resolved)
    if (!existedAt(tasks.get(id), imports, creations, Date.parse(row.created_at)))
      resolved.delete(row);
  return resolved;
}

function taskReference(task, snapshot = {}) {
  const key = code(snapshot.target) || code(task?.key);
  // Unknown/foreign IDs never expose an unverified payload title.
  const title = task ? clean(snapshot.target_title) || clean(task.title) : '';
  const label = key ? key + (title ? ': ' + title : '') : title;
  const availability =
    task && !task.deleted_at
      ? { href: '/tasks/' + task.id }
      : { unavailable: task?.deleted_at ? 'Task deleted' : 'Task unavailable' };
  return {
    kind: 'task',
    ...(task ? { id: task.id } : {}),
    label: label || 'Task details unavailable',
    ...availability,
  };
}
function relationReference(row, issueId, tasks, legacyIds) {
  const rawId = targetId(row, issueId);
  const task = tasks.get(uuid(rawId) ? rawId : legacyIds.get(row));
  const type = relationType(row);
  return {
    operation: row.action + ':' + type,
    reference: {
      ...taskReference(task, row.data),
      verb: relationVerbs[row.action][type] ?? relationVerbs[row.action].related,
    },
  };
}
function fileReference(row, file) {
  return {
    reference: {
      kind: 'attachment',
      verb: 'attached file',
      ...(file ? { id: file.id, href: '/api/v1/attachments/' + file.id + '/content' } : {}),
      label: clean(row.data.filename) || clean(file?.filename) || 'Filename unavailable',
      ...(!file && row.data.attachment_id ? { unavailable: 'File unavailable' } : {}),
    },
  };
}
function commentReference(row, comment) {
  if (!comment && !row.data.comment_id) return {};
  const preview = comment
    ? clean(row.data.comment_preview) || activityCommentPreview(comment.body)
    : '';
  const label = preview ? '“' + preview + '”' : comment ? 'View comment' : 'Comment unavailable';
  return {
    reference: {
      kind: 'comment',
      verb: row.action === 'commented' ? 'added comment' : 'edited comment',
      label,
      ...(comment
        ? { id: comment.id, href: '#comment-' + comment.id }
        : { unavailable: 'Comment unavailable' }),
    },
  };
}
function rowReference(row, issueId, tasks, legacyIds, files, comments) {
  if (relationActions.has(row.action)) return relationReference(row, issueId, tasks, legacyIds);
  if (row.action === 'attached') return fileReference(row, files.get(row.data.attachment_id));
  if (commentActions.has(row.action))
    return commentReference(row, comments.get(row.data.comment_id));
  const parent = row.data.parent_id;
  if (!parent) return {};
  const before = tasks.get(parent.from),
    after = tasks.get(parent.to);
  return {
    parents: {
      ...(before ? { from: taskReference(before) } : {}),
      ...(after ? { to: taskReference(after) } : {}),
    },
  };
}

export async function nativeActivityReferences(tx, workspace, issueId, rows) {
  const tasks = new Map(),
    byCode = new Map();
  const relations = rows.filter((row) => relationActions.has(row.action));
  const legacy = relations.filter((row) => !uuid(targetId(row, issueId)) && code(row.data.target));
  const targetIds = ids([
    ...relations.map((row) => targetId(row, issueId)),
    ...rows.flatMap((row) => [row.data.parent_id?.from, row.data.parent_id?.to]),
  ]);
  await loadTasks(tx, workspace, 'id', targetIds, tasks, byCode);
  await loadTasks(
    tx,
    workspace,
    'key',
    [...new Set(legacy.map((row) => row.data.target))],
    tasks,
    byCode,
  );
  const legacyIds = await legacyTargets(tx, workspace, legacy, tasks, byCode);
  const files = await loadRecords(
    tx,
    "SELECT id,filename FROM attachments WHERE workspace_id=? AND issue_id=? AND status='ready' AND NOT EXISTS (SELECT 1 FROM module_settings m WHERE m.workspace_id=attachments.workspace_id AND m.module='attachments' AND m.enabled=0) AND id",
    [workspace, issueId],
    ids(rows.filter((row) => row.action === 'attached').map((row) => row.data.attachment_id)),
  );
  const comments = await loadRecords(
    tx,
    'SELECT id,body FROM comments WHERE workspace_id=? AND issue_id=? AND id',
    [workspace, issueId],
    ids(rows.filter((row) => commentActions.has(row.action)).map((row) => row.data.comment_id)),
  );
  const fileById = new Map(files.map((file) => [file.id, file]));
  const commentById = new Map(comments.map((comment) => [comment.id, comment]));
  return new Map(
    rows.map((row) => [row, rowReference(row, issueId, tasks, legacyIds, fileById, commentById)]),
  );
}

export function decorateActivityReferences(presentation, metadata = {}) {
  const { parents, ...references } = metadata;
  const changes = presentation.changes.map((change) => {
    if (change.field !== 'parent' || !parents) return change;
    return {
      ...change,
      ...(parents.from ? { from: parents.from.label, from_reference: parents.from } : {}),
      ...(parents.to ? { to: parents.to.label, to_reference: parents.to } : {}),
    };
  });
  return { ...presentation, ...references, changes };
}
