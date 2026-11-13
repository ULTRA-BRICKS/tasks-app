import { providerRequestTimeout } from './delivery-budget.mjs';
import { deliveryLock, nextSlackOrderTime } from './slack-state.mjs';
import { noteSlackJob } from './slack-wake.mjs';
import { syncSlackActivation, captureGitHubExternalActivity } from './slack-notifications.mjs';
import { runSlackDelivery } from './slack-delivery.mjs';
import { id, now, sha256, hmac, constantEqual } from '../../core/crypto.mjs';
import { assert, requirePermission } from '../../core/errors.mjs';
import { assertModule } from '../../core/modules.mjs';
import { createIssue, updateIssue, getIssue, addComment } from '../tickets/service.mjs';
import { sessionScopes } from '../identity/service.mjs';
import { isBotProfile } from '../../../../src/shared/lib/canonical-people.mjs';

export function verifyGitHub(raw, signature, secret) {
  assert(secret, 503, 'GITHUB_NOT_CONFIGURED', 'GitHub signing secret is not configured');
  assert(
    constantEqual(signature ?? '', 'sha256=' + hmac(secret, raw)),
    401,
    'BAD_SIGNATURE',
    'Invalid webhook signature',
  );
}
export function verifySlack(raw, timestamp, signature, secret, time = Date.now()) {
  assert(secret, 503, 'SLACK_NOT_CONFIGURED', 'Slack signing secret is not configured');
  assert(
    /^\d+$/.test(timestamp ?? '') && Math.abs(time / 1000 - Number(timestamp)) <= 300,
    401,
    'STALE_REQUEST',
    'Slack request is stale',
  );
  assert(
    constantEqual(signature ?? '', 'v0=' + hmac(secret, `v0:${timestamp}:${raw.toString()}`)),
    401,
    'BAD_SIGNATURE',
    'Invalid Slack signature',
  );
}

// Inbound allowlist is explicit and belongs to exactly INTEGRATIONS_WORKSPACE_ID.
// GITHUB_REPOSITORY remains the single outbound export target for compatibility.
export function githubInboundRepositories(env) {
  const configured = env.GITHUB_REPOSITORIES?.trim() || env.GITHUB_REPOSITORY || '';
  const repos = configured.split(',').map((name) => name.trim().toLowerCase());
  assert(
    repos.length && repos.every((name) => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(name)),
    503,
    'GITHUB_REPOSITORIES_INVALID',
    'GitHub repository allowlist is invalid',
  );
  return new Set(repos);
}
// The allowlist as status output; null when it is absent or malformed (every delivery is refused).
export function configuredGitHubRepositories(env) {
  try {
    return [...githubInboundRepositories(env)];
  } catch {
    return null;
  }
}
export function configuredGitHubDeliveryMode(env) {
  const mode = env.GITHUB_DELIVERY_MODE ?? 'integration';
  return ['integration', 'notifications'].includes(mode) ? mode : null;
}
function githubDeliveryEvent(event, env) {
  const mode = configuredGitHubDeliveryMode(env);
  assert(
    mode,
    503,
    'GITHUB_DELIVERY_MODE_INVALID',
    'GitHub delivery mode must be integration or notifications',
  );
  if (mode === 'integration') return event;
  return ['issues', 'issue_comment'].includes(event) ? 'slack:' + event : null;
}
function parseGitHubWebhook(headers, raw, env) {
  let payload, event, deliveryId;
  verifyGitHub(raw, headers.get('x-hub-signature-256'), env.GITHUB_WEBHOOK_SECRET);
  try {
    payload = JSON.parse(raw);
  } catch {
    assert(false, 400, 'INVALID_JSON', 'Invalid webhook payload');
  }
  assert(
    githubInboundRepositories(env).has(payload.repository?.full_name?.toLowerCase()),
    403,
    'REPOSITORY_NOT_ALLOWED',
    'Repository is not configured for this workspace',
  );
  event = headers.get('x-github-event');
  deliveryId = headers.get('x-github-delivery');
  assert(
    deliveryId && deliveryId.length <= 160,
    400,
    'MISSING_DELIVERY',
    'GitHub delivery ID required',
  );
  // Persist the chosen behavior at intake. Either worker must honor it even after a mode change.
  event = githubDeliveryEvent(event, env);
  return { payload, event, deliveryId };
}
function parseSlackWebhook(headers, raw, env) {
  let payload, event, deliveryId;
  verifySlack(
    raw,
    headers.get('x-slack-request-timestamp'),
    headers.get('x-slack-signature'),
    env.SLACK_SIGNING_SECRET,
  );
  const form = new URLSearchParams(raw.toString());
  try {
    payload = form.has('payload') ? JSON.parse(form.get('payload')) : Object.fromEntries(form);
  } catch {
    assert(false, 400, 'INVALID_PAYLOAD', 'Invalid Slack payload');
  }
  const teamId = typeof payload.team === 'object' ? payload.team.id : payload.team_id;
  const channelId = typeof payload.channel === 'object' ? payload.channel.id : payload.channel_id;
  assert(
    teamId === env.SLACK_TEAM_ID && channelId === env.SLACK_CHANNEL_ID,
    403,
    'SLACK_CONTEXT_NOT_ALLOWED',
    'Slack workspace or channel is not allowed',
  );
  // Do not persist response_url or trigger_id: they are credentials, and a user-controlled response_url is an SSRF risk.
  delete payload.response_url;
  delete payload.trigger_id;
  event = payload.type === 'message_action' ? 'message_action' : 'slash_command';
  assert(
    event === 'message_action' || payload.command === '/tickets',
    400,
    'UNKNOWN_COMMAND',
    'Expected /tickets command',
  );
  deliveryId = sha256(headers.get('x-slack-request-timestamp') + ':' + raw.toString());
  return { payload, event, deliveryId };
}
export async function receiveWebhook(tx, provider, headers, raw, env) {
  const workspace = env.INTEGRATIONS_WORKSPACE_ID;
  assert(workspace, 503, 'INTEGRATIONS_NOT_CONFIGURED', 'Integration workspace is not configured');
  await tx.lock(workspace);
  await assertModule(tx, workspace, provider);
  const { payload, event, deliveryId } =
    provider === 'github'
      ? parseGitHubWebhook(headers, raw, env)
      : parseSlackWebhook(headers, raw, env);
  if (event === null) return { accepted: true, ignored: true };
  const result = await tx.exec(
    "INSERT INTO webhook_deliveries(id,workspace_id,provider,delivery_id,payload,event,status,attempts,next_attempt_at,created_at) VALUES(?,?,?,?,?,?,'pending',0,?,?) ON CONFLICT(workspace_id,provider,delivery_id) DO NOTHING",
    [id(), workspace, provider, deliveryId, JSON.stringify(payload), event, now(), now()],
  );
  return { accepted: true, duplicate: Number(result.changes) === 0 };
}
async function config(tx, workspace, module) {
  return JSON.parse(
    (
      await tx.one('SELECT config FROM module_settings WHERE workspace_id=? AND module=?', [
        workspace,
        module,
      ])
    )?.config ?? '{}',
  );
}
async function actorFor(tx, workspace, userId) {
  const user = await tx.one(
    `SELECT u.id,u.name,u.email,m.role,m.workspace_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? ${userId ? 'AND m.user_id=?' : "AND m.role='owner'"} ORDER BY u.created_at LIMIT 1`,
    userId ? [workspace, userId] : [workspace],
  );
  assert(user, 422, 'USER_NOT_MAPPED', 'Integration user is not a workspace member');
  return { ...user, scopes: sessionScopes(user.role), integration: true };
}
async function addExternalLink(tx, actor, issue, provider, externalId, url, title) {
  assert(/^https:\/\//.test(url), 422, 'INVALID_URL', 'External link must use HTTPS');
  await tx.exec(
    'INSERT INTO external_links(id,workspace_id,issue_id,provider,external_id,url,title) VALUES(?,?,?,?,?,?,?) ON CONFLICT(workspace_id,provider,external_id,issue_id) DO UPDATE SET title=excluded.title',
    [id(), actor.workspace_id, issue.id, provider, String(externalId), url, title],
  );
}
async function findIssueByKey(tx, actor, key) {
  try {
    return await getIssue(tx, actor, key);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}
function pullRequestIssueKeys(pr) {
  const text = `${pr.title ?? ''} ${pr.body ?? ''} ${pr.head?.ref ?? ''}`;
  return [...new Set(text.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) ?? [])].slice(0, 100);
}
function pullRequestTargetStatus(pr, action, settings) {
  if (pr.merged && action === 'closed') return settings.done_status_id;
  const opening = ['opened', 'reopened', 'ready_for_review'].includes(action) && !pr.draft;
  return opening ? settings.review_status_id : null;
}
async function moveIssueToMappedStatus(tx, actor, issue, nextStatus) {
  if (!nextStatus) return;
  const status = await tx.one(
    'SELECT id FROM statuses WHERE workspace_id=? AND team_id=? AND id=?',
    [actor.workspace_id, issue.team_id, nextStatus],
  );
  if (status && issue.status_id !== nextStatus)
    await updateIssue(tx, actor, issue.id, { version: issue.version, status_id: nextStatus });
}
async function handleGitHubPullRequest(tx, actor, data, settings) {
  const pr = data.pull_request;
  if (!pr) return;
  for (const key of pullRequestIssueKeys(pr)) {
    const issue = await findIssueByKey(tx, actor, key);
    if (!issue) continue;
    await addExternalLink(
      tx,
      actor,
      issue,
      'github',
      `pr:${data.repository.full_name}:${pr.number}`,
      pr.html_url,
      `#${pr.number} ${pr.title}`,
    );
    await moveIssueToMappedStatus(
      tx,
      actor,
      issue,
      pullRequestTargetStatus(pr, data.action, settings),
    );
  }
}
function linkGitHubIssue(tx, actor, issue, data, externalId) {
  return addExternalLink(
    tx,
    actor,
    issue,
    'github',
    externalId,
    data.issue.html_url,
    `#${data.issue.number} ${data.issue.title}`,
  );
}
// A GitHub echo may arrive before the exporting worker has committed its link.
// Only a marker backed by OUR workspace's outgoing job may claim an existing issue.
async function claimExportedGitHubIssue(tx, actor, job, data, externalId) {
  const marker = String(data.issue.body ?? '').match(
    /<!-- tickets-outbox:([0-9a-f-]{36}) -->/i,
  )?.[1];
  if (!marker) return false;
  const exported = await tx.one(
    "SELECT payload,status FROM outbox WHERE id=? AND workspace_id=? AND provider='github' AND event='export'",
    [marker, job.workspace_id],
  );
  // A finished export committed its link together with 'done', so a genuine echo would already
  // have matched that link; an echo of a finished export is a copied marker and imports normally.
  // Retries reuse the marker while the job is unfinished, so every echo of it links the original.
  if (!exported || exported.status === 'done') return false;
  const original = await getIssue(tx, actor, JSON.parse(exported.payload).issue_id);
  await linkGitHubIssue(tx, actor, original, data, externalId);
  return true;
}
async function importOpenedGitHubIssue(tx, actor, job, data, externalId) {
  if (await claimExportedGitHubIssue(tx, actor, job, data, externalId)) return;
  const team = await tx.one('SELECT id FROM teams WHERE workspace_id=? ORDER BY key LIMIT 1', [
    job.workspace_id,
  ]);
  const issue = await createIssue(
    tx,
    actor,
    {
      team_id: team.id,
      title: data.issue.title.slice(0, 300),
      description: (data.issue.body ?? '').slice(0, 100000),
    },
    { idempotencyKey: `github:${data.repository.id}:${data.issue.number}` },
  );
  await linkGitHubIssue(tx, actor, issue, data, externalId);
}
async function handleGitHubIssue(tx, actor, job, data) {
  if (data.action === 'edited')
    return captureGitHubExternalActivity(tx, actor, data, job.event, job.delivery_id);
  if (!data.issue) return;
  // Keep the integration identity while allowing normal outbound Linear synchronization.
  if (data.action === 'opened') {
    actor.syncOrigin = 'github';
    actor.sourceOccurredAt = data.issue.created_at;
    actor.sourceAuthor = data.sender?.login;
  }
  const externalId = `issue:${data.repository.full_name}:${data.issue.number}`;
  const link = await tx.one(
    'SELECT issue_id FROM external_links WHERE workspace_id=? AND provider=? AND LOWER(external_id)=LOWER(?)',
    [job.workspace_id, 'github', externalId],
  );
  if (data.action === 'opened' && !link)
    return importOpenedGitHubIssue(tx, actor, job, data, externalId);
  if (!['closed', 'reopened'].includes(data.action)) return;
  // Existing linked issues receive explicit comments, not silent overwrites of local descriptions/statuses.
  if (link)
    await addComment(
      tx,
      actor,
      link.issue_id,
      `GitHub issue #${data.issue.number} was ${data.action}. ${data.issue.html_url}`,
    );
  await captureGitHubExternalActivity(tx, actor, data, job.event, job.delivery_id);
}
async function handleGitHub(tx, job) {
  const data = JSON.parse(job.payload),
    actor = await actorFor(tx, job.workspace_id);
  if (['slack:issues', 'slack:issue_comment'].includes(job.event))
    return captureGitHubExternalActivity(
      tx,
      actor,
      data,
      job.event.slice('slack:'.length),
      job.delivery_id,
    );
  const settings = await config(tx, job.workspace_id, 'github');
  if (job.event === 'pull_request') return handleGitHubPullRequest(tx, actor, data, settings);
  if (job.event === 'issue_comment')
    return captureGitHubExternalActivity(tx, actor, data, job.event, job.delivery_id);
  if (job.event === 'issues') return handleGitHubIssue(tx, actor, job, data);
}
async function handleSlack(tx, job) {
  const data = JSON.parse(job.payload),
    settings = await config(tx, job.workspace_id, 'slack');
  const slackId = data.user?.id ?? data.user_id;
  assert(
    settings.user_map?.[slackId],
    403,
    'USER_NOT_MAPPED',
    'Slack user must be explicitly mapped by an administrator',
  );
  const actor = await actorFor(tx, job.workspace_id, settings.user_map[slackId]);
  requirePermission(actor, 'write');
  const text = String(data.message?.text ?? data.text ?? '').trim();
  assert(text.length > 0, 422, 'EMPTY_COMMAND', 'Specify an issue title');
  const issue = await createIssue(
    tx,
    actor,
    {
      team_id: settings.team_id,
      title: text.split('\n')[0].slice(0, 300),
      description: job.event === 'message_action' ? text.slice(0, 100000) : '',
    },
    { idempotencyKey: `slack:${job.delivery_id}` },
  );
  const channel = data.channel?.id ?? data.channel_id,
    ts = data.message?.ts;
  if (ts)
    await addExternalLink(
      tx,
      actor,
      issue,
      'slack',
      `${channel}:${ts}`,
      `https://app.slack.com/archives/${encodeURIComponent(channel)}/p${ts.replace('.', '')}`,
      'Slack source message',
    );
  const confirmationId = id();
  const confirmationTime = now();
  const orderedAt = await nextSlackOrderTime(tx, job.workspace_id, confirmationTime);
  await tx.exec(
    "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,?,'confirmation',?,'pending',0,?,?)",
    [
      confirmationId,
      job.workspace_id,
      'slack',
      JSON.stringify({
        issue_id: issue.id,
        key: issue.key,
        title: issue.title,
        actor: actor.name,
        channel,
      }),
      confirmationTime,
      orderedAt,
    ],
  );
  noteSlackJob(tx, confirmationId);
}
async function validateSlackMappedPerson(tx, actor, userMap, targets, slackUserId, personId) {
  assert(
    !Object.hasOwn(userMap, slackUserId),
    422,
    'AMBIGUOUS_MAPPING',
    'A Slack user maps to a member or to an imported person, not to both',
  );
  assert(
    !targets.has(personId),
    422,
    'AMBIGUOUS_MAPPING',
    'Two Slack users cannot map to the same imported person',
  );
  targets.add(personId);
  const person = await tx.one(
    'SELECT id,name,provider,source_id,email FROM source_people WHERE workspace_id=? AND id=?',
    [actor.workspace_id, personId],
  );
  assert(
    person && person.provider !== 'slack',
    422,
    'INVALID_SOURCE_PERSON',
    'Mapped person must be an imported person of this workspace from a source other than Slack',
  );
  assert(!isBotProfile(person), 422, 'BOT_MAPPING', 'A bot cannot be mapped to a Slack user');
}
async function validateSlackConfig(tx, actor, input) {
  assert(
    await tx.one('SELECT id FROM teams WHERE workspace_id=? AND id=?', [
      actor.workspace_id,
      input.team_id,
    ]),
    422,
    'INVALID_TEAM',
    'Team not found',
  );
  const userMap = input.user_map ?? {},
    sourceMap = input.source_person_map ?? {};
  for (const user of Object.values(userMap))
    assert(
      await tx.one('SELECT user_id FROM memberships WHERE workspace_id=? AND user_id=?', [
        actor.workspace_id,
        user,
      ]),
      422,
      'INVALID_MEMBER',
      'Mapped user must be a member',
    );
  // An imported person is a Linear (or other non-Slack) author of this workspace; the lookup is
  // workspace-scoped, so another workspace's person reads as missing. Never matched by name.
  // Stored bot flags cover Slack profiles only, so a non-Slack target is judged by its own data.
  const targets = new Set();
  for (const [slackUserId, personId] of Object.entries(sourceMap))
    await validateSlackMappedPerson(tx, actor, userMap, targets, slackUserId, personId);
}
async function validateGitHubConfig(tx, actor, input) {
  for (const field of ['review_status_id', 'done_status_id'])
    if (input[field])
      assert(
        await tx.one('SELECT id FROM statuses WHERE workspace_id=? AND id=?', [
          actor.workspace_id,
          input[field],
        ]),
        422,
        'INVALID_STATUS',
        'Mapped status not found',
      );
}
export async function setIntegrationConfig(tx, actor, provider, input, env = {}) {
  requirePermission(actor, 'admin');
  if (provider === 'slack') await tx.lock(deliveryLock(actor.workspace_id));
  await assertModule(tx, actor.workspace_id, provider);
  const activationIntent = Object.hasOwn(input, 'notify') ? { notify: input.notify } : null;
  input = { ...(await config(tx, actor.workspace_id, provider)), ...input };
  if (provider === 'slack') await validateSlackConfig(tx, actor, input);
  else await validateGitHubConfig(tx, actor, input);
  await tx.exec(
    'INSERT INTO module_settings(workspace_id,module,enabled,config) VALUES(?,?,1,?) ON CONFLICT(workspace_id,module) DO UPDATE SET config=excluded.config',
    [actor.workspace_id, provider, JSON.stringify(input)],
  );
  if (provider === 'slack' && activationIntent)
    await syncSlackActivation(tx, actor.workspace_id, activationIntent, env);
  return { provider, config: input };
}
async function processIncoming(db, job, { clock, deadline }) {
  await db.transaction(
    async (tx) => {
      if (clock() >= deadline)
        throw Object.assign(Error('Worker budget expired'), { code: 'DB_TRANSACTION_TIMEOUT' });
      await tx.lock(job.workspace_id);
      await assertModule(tx, job.workspace_id, job.provider);
      const live = await tx.one('SELECT status FROM webhook_deliveries WHERE id=?', [job.id]);
      if (live?.status !== 'processing') return;
      if (job.provider === 'github') await handleGitHub(tx, job);
      else await handleSlack(tx, job);
      await tx.exec("UPDATE webhook_deliveries SET status='done',last_error=NULL WHERE id=?", [
        job.id,
      ]);
    },
    { timeoutMs: Math.max(1, deadline - clock()) },
  );
}
async function postGitHub(job, env, fetcher, signal) {
  assert(
    job.workspace_id === env.INTEGRATIONS_WORKSPACE_ID,
    403,
    'WORKSPACE_NOT_CONFIGURED',
    'Refusing to deliver data from an unconfigured workspace',
  );
  const data = JSON.parse(job.payload);
  if (job.event === 'export') {
    assert(
      env.GITHUB_TOKEN && /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? ''),
      503,
      'GITHUB_NOT_CONFIGURED',
      'GitHub token and repository required',
    );
    const endpoint = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/issues`;
    const headers = {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'content-type': 'application/json',
    };
    // Outgoing calls are at-least-once. Marker is stable for manual reconciliation after an ambiguous timeout.
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        title: `[${data.key}] ${data.title}`,
        body: `${data.description ?? ''}\n\n<!-- tickets-outbox:${job.id} -->\n${env.APP_URL}/tasks/${data.issue_id}`,
      }),
    });
    assert(response.ok, 502, 'GITHUB_DELIVERY_FAILED', 'GitHub refused the issue export');
    return await response.json();
  }
}
async function sendOutgoing(job, env, fetcher, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let aborted;
  const timeout = new Promise((_, reject) => {
    aborted = () =>
      reject(Object.assign(Error('GitHub request timed out'), { code: 'GITHUB_UNREACHABLE' }));
    signal.addEventListener('abort', aborted, { once: true });
  });
  try {
    return await Promise.race([postGitHub(job, env, fetcher, signal), timeout]);
  } finally {
    signal.removeEventListener('abort', aborted);
  }
}
function claimFilter(table, githubInboxOnly) {
  if (githubInboxOnly)
    return "provider='github' AND workspace_id=? AND event IN ('slack:issues','slack:issue_comment')";
  return table === 'outbox' ? "provider='github'" : "provider IN ('github','slack')";
}
async function claimJob(db, table, env, { clock, deadline, githubInboxOnly }) {
  return db
    .transaction(
      async (tx) => {
        if (clock() >= deadline) return null;
        await tx.lock('tickets-app:worker:' + table);
        const scope = claimFilter(table, githubInboxOnly);
        const args = githubInboxOnly ? [env.INTEGRATIONS_WORKSPACE_ID] : [];
        await tx.exec(
          `UPDATE ${table} SET status='failed',last_error='DELIVERY_ATTEMPTS_EXHAUSTED' WHERE ${scope} AND status IN ('pending','processing') AND attempts>=5 AND next_attempt_at<=?`,
          [...args, new Date(clock()).toISOString()],
        );
        if (table === 'outbox' && providerRequestTimeout(clock, deadline) === null) return null;
        const row = await tx.one(
          `SELECT * FROM ${table} WHERE ${scope} AND status IN ('pending','processing') AND next_attempt_at<=? AND attempts<5 ORDER BY created_at,id LIMIT 1`,
          [...args, new Date(clock()).toISOString()],
        );
        if (!row) return null;
        const lease = new Date(clock() + 60000).toISOString();
        await tx.exec(
          `UPDATE ${table} SET status='processing',attempts=attempts+1,next_attempt_at=? WHERE id=?`,
          [lease, row.id],
        );
        return { ...row, attempts: row.attempts + 1, lease };
      },
      { timeoutMs: Math.max(1, deadline - clock()) },
    )
    .catch((error) => {
      if (error.code === 'DB_TRANSACTION_TIMEOUT') return null;
      throw error;
    });
}
async function deliverOutgoing(db, job, env, fetcher, { clock, deadline }) {
  await db.transaction(
    async (tx) => {
      await assertModule(tx, job.workspace_id, job.provider);
    },
    { timeoutMs: Math.max(1, deadline - clock()) },
  );
  const timeoutMs = providerRequestTimeout(clock, deadline);
  if (timeoutMs === null) {
    await db.transaction(
      (tx) =>
        tx.exec(
          "UPDATE outbox SET status='pending',attempts=attempts-1,next_attempt_at=? WHERE id=? AND workspace_id=? AND status='processing' AND attempts=? AND next_attempt_at=?",
          [new Date(clock()).toISOString(), job.id, job.workspace_id, job.attempts, job.lease],
        ),
      { timeoutMs: Math.max(1, deadline - clock()) },
    );
    return false;
  }
  const external = await sendOutgoing(job, env, fetcher, timeoutMs);
  await db.transaction(
    async (tx) => {
      await tx.lock(job.workspace_id);
      if (external?.html_url) {
        const actor = await actorFor(tx, job.workspace_id);
        const issue = await getIssue(tx, actor, JSON.parse(job.payload).issue_id);
        await addExternalLink(
          tx,
          actor,
          issue,
          'github',
          `issue:${env.GITHUB_REPOSITORY}:${external.number}`,
          external.html_url,
          `#${external.number} ${external.title}`,
        );
      }
      await tx.exec("UPDATE outbox SET status='done',last_error=NULL WHERE id=?", [job.id]);
    },
    { timeoutMs: Math.max(1, deadline - clock()) },
  );
  return true;
}
async function recordJobFailure(db, table, job, error, { clock, deadline }) {
  // Log only machine error codes; provider responses can contain credentials or private text.
  await db.transaction(
    (tx) =>
      tx.exec(`UPDATE ${table} SET status=?,next_attempt_at=?,last_error=? WHERE id=?`, [
        job.attempts >= 5 ? 'failed' : 'pending',
        new Date(clock() + Math.min(3600, 2 ** job.attempts * 15) * 1000).toISOString(),
        error.code ?? 'DELIVERY_FAILED',
        job.id,
      ]),
    { timeoutMs: Math.max(1, deadline - clock()) },
  );
}
async function drainTable(db, table, env, options, results) {
  const { limit, fetcher, clock, deadline, githubInboxOnly } = options;
  for (let n = 0; n < limit && clock() < deadline; n++) {
    const job = await claimJob(db, table, env, { clock, deadline, githubInboxOnly });
    if (!job) return;
    try {
      if (table === 'webhook_deliveries') await processIncoming(db, job, { clock, deadline });
      else if (!(await deliverOutgoing(db, job, env, fetcher, { clock, deadline }))) return;
      results.processed++;
    } catch (error) {
      if (clock() >= deadline || error.code === 'DB_TRANSACTION_TIMEOUT') return;
      await recordJobFailure(db, table, job, error, { clock, deadline });
      results.failed++;
    }
  }
}
export async function runWorker(
  db,
  env,
  {
    limit = 20,
    fetcher = fetch,
    slackFetcher = fetcher,
    clock = Date.now,
    sleep,
    waitForPacing = true,
    deadline = clock() + 55000,
    githubInboxOnly = false,
  } = {},
) {
  const results = { processed: 0, failed: 0 };
  if (githubInboxOnly && !env.INTEGRATIONS_WORKSPACE_ID) return results;
  // Incoming Slack jobs stay here; Slack outbox delivery owns its separate leases and pacing.
  const tables = githubInboxOnly ? ['webhook_deliveries'] : ['webhook_deliveries', 'outbox'];
  for (const table of tables)
    await drainTable(db, table, env, { limit, fetcher, clock, deadline, githubInboxOnly }, results);
  if (githubInboxOnly) return results;
  const slack = await runSlackDelivery(db, env, {
    limit,
    fetcher: slackFetcher,
    clock,
    sleep,
    deadline,
    waitForPacing,
  });
  results.processed += slack.processed;
  results.failed += slack.failed;
  return results;
}

// Process only verified notification-only GitHub inbox jobs for the configured workspace.
// Ordinary integration jobs remain owned by the general worker.
export async function runGithubInboxOnly(db, env, options = {}) {
  if (!env.INTEGRATIONS_WORKSPACE_ID) return { processed: 0, failed: 0 };
  const { inspectReadiness } = await import('../../readiness.mjs');
  const readiness = await inspectReadiness(db);
  if (readiness.status !== 'ready') return { status: 'not_ready', code: readiness.code };
  return runWorker(db, env, { ...options, githubInboxOnly: true });
}
