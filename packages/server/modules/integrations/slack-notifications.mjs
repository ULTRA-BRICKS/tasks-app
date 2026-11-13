import { noteSlackJob } from './slack-wake.mjs';
/** Event-time Slack snapshots, reached from recordActivity inside its mutation transaction.
 * Activation is explicit; imported actors and historical outbox rows cannot publish native events.
 */
import { id, sha256 } from '../../core/crypto.mjs';
import {
  activationKey,
  isSlackPreview,
  slackJsonField,
  nextSlackOrderTime,
} from './slack-state.mjs';
import { isBotProfile } from '../../../../src/shared/lib/canonical-people.mjs';

const fieldLabels = {
  title: 'Title',
  description: 'Description',
  kind: 'Type',
  priority: 'Priority',
  assignee_id: 'Assignee',
  assignee_source_id: 'Assignee',
  project_id: 'Project',
  cycle_id: 'Cycle',
  milestone_id: 'Milestone',
  parent_id: 'Parent',
  estimate: 'Estimate',
  start_date: 'Start date',
  due_date: 'Due date',
  label_ids: 'Labels',
};

async function mappedActorName(tx, actor, config, team) {
  const users = Object.entries(config.user_map ?? {})
    .filter(([, member]) => member === actor.id)
    .map(([user]) => user);
  if (
    !team ||
    users.length !== 1 ||
    Object.hasOwn(config.source_person_map ?? {}, users[0]) ||
    isBotProfile(actor)
  )
    return actor.name;
  const profile = await tx.one(
    "SELECT id,name,email,source_id FROM source_people WHERE workspace_id=? AND provider='slack' AND source_id=?",
    [actor.workspace_id, `${team}:${users[0]}`],
  );
  if (!profile || isBotProfile(profile)) return actor.name;
  const flags =
    tx.dialect === 'postgres'
      ? await tx.one(
          "SELECT config::jsonb->'profiles'->?->>'bot' AS bot FROM module_settings WHERE workspace_id=? AND module='slack-profiles'",
          [profile.source_id, actor.workspace_id],
        )
      : await tx.one(
          "SELECT json_extract(config,?) AS bot FROM module_settings WHERE workspace_id=? AND module='slack-profiles'",
          [`$.profiles.${JSON.stringify(profile.source_id)}.bot`, actor.workspace_id],
        );
  return [true, 1, 'true'].includes(flags?.bot) ? actor.name : profile.name?.trim() || actor.name;
}

export async function syncSlackActivation(tx, workspace, input, env) {
  const key = activationKey(workspace);
  if (!input.notify) return tx.exec('DELETE FROM outbox WHERE id=?', [key]);
  if (workspace !== env.INTEGRATIONS_WORKSPACE_ID || !env.SLACK_CHANNEL_ID) return;
  const row = await tx.one('SELECT payload FROM outbox WHERE id=?', [key]);
  if (row) {
    const active = JSON.parse(row.payload);
    if (active.channel === env.SLACK_CHANNEL_ID) {
      // Explicit notify configuration may refresh server identity without replaying activation.
      if (env.SLACK_TEAM_ID && active.team !== env.SLACK_TEAM_ID)
        await tx.exec('UPDATE outbox SET payload=? WHERE id=?', [
          JSON.stringify({ ...active, team: env.SLACK_TEAM_ID }),
          key,
        ]);
      return;
    }
  }
  const time = new Date().toISOString();
  await tx.exec(
    "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'slack','activation',?,'state',0,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
    [
      key,
      workspace,
      JSON.stringify({
        activated_at: time,
        channel: env.SLACK_CHANNEL_ID,
        generation: id(),
        team: env.SLACK_TEAM_ID || undefined,
      }),
      time,
      time,
    ],
  );
}

const meaningful = [
  'title',
  'description',
  'kind',
  'priority',
  'assignee_id',
  'assignee_source_id',
  'project_id',
  'cycle_id',
  'milestone_id',
  'parent_id',
  'estimate',
  'start_date',
  'due_date',
  'label_ids',
];
const sortedJson = (list) => JSON.stringify([...list].sort((a, b) => a.localeCompare(b)));
function changedFields(changes) {
  return Object.keys(changes).filter(
    (key) =>
      meaningful.includes(key) &&
      (key !== 'label_ids' || sortedJson(changes[key].from) !== sortedJson(changes[key].to)),
  );
}
function notificationEvent(action, changes, fields) {
  if (action === 'created' || action === 'commented') return action;
  if (action !== 'updated') return null;
  if (changes.status_id && changes.status_id.from !== changes.status_id.to) return 'status';
  return fields.length ? 'updated' : null;
}

/** The armed Slack settings for the actor's workspace, or null when nothing may be announced. */
async function armedActivation(tx, actor) {
  if (actor.integration && actor.syncOrigin !== 'github') return null;
  const setting = await tx.one(
    "SELECT enabled,config FROM module_settings WHERE workspace_id=? AND module='slack'",
    [actor.workspace_id],
  );
  const activation = await tx.one('SELECT payload FROM outbox WHERE id=?', [
    activationKey(actor.workspace_id),
  ]);
  const config = JSON.parse(setting?.config ?? '{}');
  if (!setting?.enabled || !config.notify || !activation) return null;
  const active = JSON.parse(activation.payload);
  // Linear-origin changes are announced like native ones, but only when Linear itself changed
  // after activation: a backlog drained by a restarted worker is history, not news.
  const backlog =
    (actor.syncOrigin === 'linear' || actor.syncOrigin === 'github') &&
    !(Date.parse(actor.sourceOccurredAt) >= Date.parse(active.activated_at));
  return backlog ? null : { config, active };
}

// The synchronization actor is the configuring administrator, so it never names the author.
async function announcedActor(tx, actor, attribution, config, team) {
  if (attribution?.name) return attribution.name;
  if (actor.syncOrigin === 'linear') return 'Linear';
  if (actor.syncOrigin === 'github') return actor.sourceAuthor || 'GitHub';
  return mappedActorName(tx, actor, config, team);
}

async function snapshotParts(tx, actor, issue, event, changes) {
  const workspace = actor.workspace_id;
  const team = await tx.one('SELECT id,name,key FROM teams WHERE workspace_id=? AND id=?', [
    workspace,
    issue.team_id,
  ]);
  const status = await tx.one('SELECT name,category FROM statuses WHERE workspace_id=? AND id=?', [
    workspace,
    issue.status_id,
  ]);
  const project = issue.project_id
    ? await tx.one('SELECT name FROM projects WHERE workspace_id=? AND id=?', [
        workspace,
        issue.project_id,
      ])
    : null;
  const labels = await tx.all(
    'SELECT l.name FROM labels l JOIN issue_labels il ON il.label_id=l.id WHERE l.workspace_id=? AND il.issue_id=? ORDER BY l.name',
    [workspace, issue.id],
  );
  const comment =
    event === 'commented'
      ? await tx.one('SELECT body FROM comments WHERE workspace_id=? AND id=?', [
          workspace,
          changes.comment_id,
        ])
      : null;
  return { team, status, project, labels, comment };
}

/** `attribution.name` names the original author when the actor is the synchronization account. */
export async function captureSlackNotification(
  tx,
  actor,
  issue,
  action,
  changes,
  time,
  attribution,
) {
  const armed = await armedActivation(tx, actor);
  if (!armed) return;
  const { config, active } = armed;
  const fields = changedFields(changes);
  const event = notificationEvent(action, changes, fields);
  if (!event) return;
  const { team, status, project, labels, comment } = await snapshotParts(
    tx,
    actor,
    issue,
    event,
    changes,
  );
  const snapshot = {
    format: 'tasks-slack-v1',
    issue_id: issue.id,
    key: issue.key,
    title: issue.title,
    kind: issue.kind,
    actor: await announcedActor(tx, actor, attribution, config, active.team),
    team,
    status,
    project: project?.name,
    priority: ['None', 'Urgent', 'High', 'Medium', 'Low'][issue.priority],
    labels: labels.map((label) => label.name),
    body: event === 'created' ? issue.description : comment?.body,
    fields: [...new Set(fields.map((field) => fieldLabels[field]))],
    occurred_at: time,
    channel: active.channel,
    activation_generation: active.generation,
  };
  const jobId = id();
  const orderedAt = await nextSlackOrderTime(tx, actor.workspace_id, time);
  await tx.exec(
    "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'slack',?,?,'pending',0,?,?)",
    [jobId, actor.workspace_id, event, JSON.stringify(snapshot), time, orderedAt],
  );
  noteSlackJob(tx, jobId);
}

const GITHUB_REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const positiveSafeInteger = (value) => Number.isSafeInteger(value) && value > 0;

function isCapturableGitHubTarget({ issue, repository }) {
  if (!issue || issue.pull_request || !repository) return false;
  return (
    GITHUB_REPOSITORY_NAME.test(repository.full_name ?? '') &&
    positiveSafeInteger(issue.number) &&
    positiveSafeInteger(repository.id)
  );
}

// 'created' | 'commented' | 'status' | 'updated', or null when the delivery is not a notifiable activity.
function githubActivityEvent(data, kind) {
  if (kind === 'issue_comment') {
    const valid = data.comment && positiveSafeInteger(data.comment.id) && data.action === 'created';
    return valid ? 'commented' : null;
  }
  if (data.action === 'opened') return 'created';
  if (['closed', 'reopened'].includes(data.action)) return 'status';
  return data.action === 'edited' ? 'updated' : null;
}

function githubOccurredAt(data, event) {
  if (event === 'created') return data.issue.created_at;
  if (event !== 'commented') return data.issue.updated_at;
  return data.comment.created_at;
}

function githubFingerprint(data, event, occurred, deliveryId) {
  const repositoryId = data.repository.id;
  // A status can recur within one timestamp. GitHub preserves the delivery GUID on redelivery.
  if (event === 'status') return [repositoryId, data.issue.number, data.action, deliveryId];
  if (event === 'commented')
    return [repositoryId, 'comment', data.comment.id, data.action, occurred];
  // Distinct source edits may share a timestamp and changed field names.
  // Include their content and prior values; identical-payload redeliveries still deduplicate.
  const changed = Object.keys(data.changes ?? {})
    .sort()
    .join(',');
  const editIdentity =
    event === 'updated'
      ? [data.issue.title, data.issue.body, data.changes?.title?.from, data.changes?.body?.from]
      : [];
  return [repositoryId, data.action, data.issue.number, occurred, changed, ...editIdentity];
}

// UUIDv8 carries a deterministic SHA-256-derived identity, with RFC variant bits.
function githubJobId(digest) {
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    '8' + digest.slice(13, 16),
    ((parseInt(digest[16], 16) & 3) | 8).toString(16) + digest.slice(17, 20),
    digest.slice(20, 32),
  ].join('-');
}

function githubSourceUrl(data, event) {
  const base = 'https://github.com/' + data.repository.full_name + '/issues/' + data.issue.number;
  return event === 'commented' ? base + '#issuecomment-' + data.comment.id : base;
}

function githubChangedFields(data, event) {
  if (event !== 'updated') return [];
  return Object.keys(data.changes ?? {})
    .filter((field) => ['title', 'body'].includes(field))
    .map((field) => (field === 'body' ? 'Description' : 'Title'));
}

function githubStatus(data, event) {
  const category = data.action === 'closed' ? 'completed' : 'started';
  if (event !== 'status') return { name: data.issue.state ?? 'Unknown', category };
  return { name: data.action === 'closed' ? 'Closed' : 'Open', category };
}

function githubSnapshot(data, event, { occurred, fields, active }) {
  const { issue, repository } = data;
  return {
    format: 'tasks-slack-v1',
    source_url: githubSourceUrl(data, event),
    key: repository.full_name + '#' + issue.number,
    title: String(issue.title ?? '').slice(0, 300),
    actor: String(data.sender?.login ?? 'GitHub').slice(0, 300),
    team: { name: repository.full_name },
    status: githubStatus(data, event),
    body: String(
      event === 'commented'
        ? (data.comment.body ?? '')
        : event === 'created'
          ? (issue.body ?? '')
          : '',
    ).slice(0, 100000),
    fields,
    labels: [],
    occurred_at: occurred,
    channel: active.channel,
    activation_generation: active.generation,
  };
}

// Called only by the HMAC-verified, repository-scoped GitHub inbox consumer.
export async function captureGitHubExternalActivity(tx, actor, data, kind, deliveryId) {
  const event = isCapturableGitHubTarget(data) ? githubActivityEvent(data, kind) : null;
  if (!event) return;
  const occurred = githubOccurredAt(data, event);
  actor.syncOrigin = 'github';
  actor.sourceOccurredAt = occurred;
  const armed = await armedActivation(tx, actor);
  if (!armed) return;
  const fields = githubChangedFields(data, event);
  if (event === 'updated' && !fields.length) return;
  const digest = sha256(
    JSON.stringify([actor.workspace_id, ...githubFingerprint(data, event, occurred, deliveryId)]),
  );
  const jobId = githubJobId(digest);
  const snapshot = githubSnapshot(data, event, { occurred, fields, active: armed.active });
  const time = new Date().toISOString();
  const orderedAt = await nextSlackOrderTime(tx, actor.workspace_id, time);
  const inserted = await tx.exec(
    "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'slack',?,?,'pending',0,?,?) ON CONFLICT(id) DO NOTHING",
    [jobId, actor.workspace_id, event, JSON.stringify(snapshot), time, orderedAt],
  );
  if (Number(inserted.changes)) noteSlackJob(tx, jobId);
}

function escape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
// Every pattern is bounded or line-local: this runs on up to 100,000 characters inside the delivery
// transaction, so a quadratic scan (unclosed `[`, blank lines) would block the event loop under
// the delivery lock. Text after a code span is not at a line start, so a sentinel keeps `^` from
// matching there.
const NOT_LINE_START = '\u0001';
export function slackMarkdown(value) {
  return String(value ?? '')
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/g)
    .map((part, index) => {
      if (part.startsWith('`')) return escape(part);
      const afterCode = index > 0;
      const text = ((afterCode ? NOT_LINE_START : '') + escape(part))
        .replace(/^#{1,6}\s+(.+)$/gm, '\u200b*$1*\u200b')
        .replace(/^[ \t]*[-*+][ \t]+/gm, '• ')
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/!?\[([^\]\n]{0,500})\]\(([^)\n]{1,6000})\)/g, '$1 ($2)');
      return afterCode ? text.slice(NOT_LINE_START.length) : text;
    })
    .join('');
}
function bounded(value, limit) {
  if (value.length <= limit) return value;
  let result = value.slice(0, limit - 1);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  result = result.replace(/&[^;]*$/, '');
  result = result.replace(/\(https?:\/\/[^\s)]*$/, '').replace(/https?:\/\/\S*$/, '');
  return result + '…';
}
function controlledLink(url, label, limit = 3000) {
  const safeLabel = bounded(
    escape(label).replaceAll('|', '｜'),
    Math.max(1, limit - url.length - 3),
  );
  return `<${url}|${safeLabel}>`;
}
const mrkdwn = (text, limit = 3000) => ({
  type: 'mrkdwn',
  text: bounded(text, limit),
  verbatim: true,
});
const strong = (value) => `*${bounded(escape(value).replaceAll('*', '∗'), 300)}*`;
// A task in a Linear-numbered team has a placeholder key until the Linear export assigns its
// code; showing it would make this post disagree with Linear's own for the same task.
function taskNames(data) {
  const ref = data.key?.startsWith('PENDING-') ? '' : data.key;
  return {
    ref,
    label: ref ? `${ref} ${data.title}` : data.title,
    plain: ref ? `${ref}: ${data.title}` : data.title,
  };
}
// Plain notification previews omit rich card navigation and marker syntax.
function plainHeader(event, data, ref) {
  if (event === 'created')
    return `${data.actor} created an issue in ${data.team?.name ?? 'the team'}`;
  if (event === 'status')
    return `${data.actor} changed issue status to ${data.status?.name ?? 'Unknown'}`;
  return `${data.actor} ${event === 'commented' ? 'commented on' : 'updated'} ${ref || data.title}`;
}
function teamLink(data, env) {
  if (!data.team?.id) return bounded(escape(data.team?.name ?? 'the team'), 300);
  const url = `${env.APP_URL}/tasks?team_id=${encodeURIComponent(data.team.id)}`;
  return controlledLink(url, data.team.name, 1200);
}
function cardHeader(event, data, { taskLink, team }) {
  const actor = strong(data.actor);
  if (event === 'created') return `${actor} created an issue in the ${team} team`;
  if (event === 'status') {
    const done = data.status?.category === 'completed' ? ':white_check_mark:  ' : '';
    return `${done}${actor} changed issue status to ${strong(data.status?.name ?? 'Unknown')} in ${team} team`;
  }
  return `${actor} ${event === 'commented' ? 'commented on' : 'updated'} ${taskLink}`;
}
function labelSummary(labels) {
  if (!labels?.length) return null;
  const more = labels.length > 4 ? ` and ${labels.length - 4} more` : '';
  return labels.slice(0, 4).join(', ') + more;
}
function detailFields(event, data) {
  const values = [
    ['State', data.status?.name],
    ['Priority', data.priority === 'None' ? null : data.priority],
    ['Project', data.project],
    ['Labels', labelSummary(data.labels)],
    ['Updated', event === 'updated' ? data.fields.join(', ') : null],
  ].filter(([, value]) => value);
  return values.map(([name, value]) => mrkdwn(`*${name}*\n${escape(value)}`, 2000));
}
function cardBlocks(job, data, { link, label, taskLink, team }) {
  const blocks = [
    { type: 'section', text: mrkdwn(cardHeader(job.event, data, { taskLink, team })) },
    { type: 'section', text: mrkdwn(controlledLink(link, label)) },
  ];
  if (data.body)
    blocks.push({ type: 'section', text: mrkdwn(slackMarkdown(String(data.body).slice(0, 6000))) });
  const fields = detailFields(job.event, data);
  if (fields.length) blocks.push({ type: 'section', fields });
  const action = data.source_url
    ? 'Open in GitHub'
    : job.event === 'commented'
      ? 'Reply in Tasks'
      : 'Open in Tasks';
  const when = `<!date^${Math.floor(Date.parse(data.occurred_at) / 1000)}^{date_short_pretty} at {time}|${data.occurred_at}>`;
  blocks.push({
    type: 'context',
    elements: [mrkdwn(`${when} · <${link}|${action}>`)],
  });
  return blocks;
}
export function renderSlackNotification(job, env) {
  const data = JSON.parse(job.payload),
    reference = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,14}$/i.test(data.key ?? '')
      ? data.key
      : data.issue_id,
    link =
      /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+(?:#issuecomment-\d+)?$/.test(
        data.source_url ?? '',
      )
        ? data.source_url
        : `${env.APP_URL}/tasks/${encodeURIComponent(reference)}`;
  const { ref, label, plain } = taskNames(data);
  if (job.event === 'confirmation')
    return { text: `${bounded(escape(plain), Math.max(1, 3999 - link.length))}\n${link}` };
  const context = {
    link,
    label,
    taskLink: controlledLink(link, label, 2000),
    team: teamLink(data, env),
  };
  return {
    text: bounded(`${escape(plainHeader(job.event, data, ref))}\n${escape(plain)}\n${link}`, 4000),
    blocks: cardBlocks(job, data, context),
  };
}

export async function slackActivationStatus(tx, workspace, env) {
  const row = await tx.one('SELECT payload FROM outbox WHERE id=?', [activationKey(workspace)]);
  const data = row ? JSON.parse(row.payload) : null;
  const settings = await tx.one(
    "SELECT enabled,config FROM module_settings WHERE workspace_id=? AND module='slack'",
    [workspace],
  );
  const channelMatches = Boolean(data && data.channel === env.SLACK_CHANNEL_ID);
  const ready = Boolean(
    data &&
    settings?.enabled &&
    JSON.parse(settings.config).notify &&
    workspace === env.INTEGRATIONS_WORKSPACE_ID &&
    channelMatches &&
    env.SLACK_BOT_TOKEN &&
    !isSlackPreview(env),
  );
  const channelField = slackJsonField(tx, 'channel');
  const generationField = slackJsonField(tx, 'activation_generation');
  const delivered =
    data && channelMatches
      ? await tx.all(
          `SELECT payload FROM outbox WHERE workspace_id=? AND provider='slack' AND event IN ('created','status','updated','commented') AND status='done' AND created_at>=? AND ${channelField}=? AND ${generationField}=? ORDER BY created_at DESC LIMIT 1`,
          [workspace, data.activated_at, data.channel, data.generation],
        )
      : [];
  const deliveryVerified = delivered.some((job) => {
    const payload = JSON.parse(job.payload);
    return (
      payload.format === 'tasks-slack-v1' &&
      payload.channel === data.channel &&
      payload.activation_generation === data.generation &&
      payload.receipt?.channel === data.channel &&
      /^[0-9]+\.[0-9]+$/.test(payload.receipt.ts ?? '')
    );
  });
  return {
    armed: Boolean(data),
    ready,
    delivery_verified: deliveryVerified,
    active: ready && deliveryVerified,
    activated_at: data?.activated_at ?? null,
    channel_matches: channelMatches,
  };
}
