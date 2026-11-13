#!/usr/bin/env bun
import { PRODUCT_NAME, PRODUCT_VERSION } from '../config/product.mjs';
import { resolveDevelopment } from '../config/development.mjs';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { saveCredential, withCredentialLock } from './credential-store.mjs';
import { completeStoredCredentialOrWarn } from './credential-completion.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { TicketsClient } from '../sdk/index.mjs';
import { assertStoredOrigin, authLogin } from './auth-login.mjs';
const usage = `${PRODUCT_NAME} CLI ${PRODUCT_VERSION}

  tasks-app auth login --url https://tickets.example.com [--device] [--login-timeout SECONDS]
  tasks-app auth login --url https://tickets.example.com --with-token < token.txt
  tasks-app auth logout
  tasks-app issues list [--q TEXT] [--assignee me] [--status UUID] [--json] [--all]
  tasks-app issues get TKT-1
  tasks-app issues create --team TKT --title TEXT [--body-file FILE] [--idempotency-key KEY]
  tasks-app issues update TKT-1 --version 3 [--status UUID] [--priority 1] [--due YYYY-MM-DD]
  tasks-app issues archive|restore TKT-1 --version 3
  tasks-app issues comment TKT-1 --body-file FILE
  tasks-app issues link TKT-1 --target TKT-2 --type blocks
  tasks-app projects list|create [--name TEXT] [--team TKT]
  tasks-app cycles list|create --name TEXT --team TKT --start YYYY-MM-DD --end YYYY-MM-DD
  tasks-app catalog
  tasks-app api GET /api/v1/issues [--data JSON]

Global: --url URL --json --help --timeout-ms 1..60000 (default15000). Environment: TICKETS_URL, TICKETS_TOKEN.
auth login opens your browser (loopback, state + PKCE) and stores the token it receives; without a browser it prints a URL and a code (--device forces this). --with-token reads a token from stdin, never from an argument. A stored token is refused for any other --url origin. No automatic write retries.
Exit codes: 0 success, 1 error, 2 validation/usage, 3 authentication, 4 conflict.
`;
const types = {
  help: 'boolean',
  json: 'boolean',
  all: 'boolean',
  url: 'string',
  q: 'string',
  team: 'string',
  title: 'string',
  'body-file': 'string',
  body: 'string',
  assignee: 'string',
  status: 'string',
  priority: 'string',
  due: 'string',
  version: 'string',
  target: 'string',
  type: 'string',
  name: 'string',
  start: 'string',
  end: 'string',
  data: 'string',
  'idempotency-key': 'string',
  'timeout-ms': 'string',
  'login-timeout': 'string',
  device: 'boolean',
  'with-token': 'boolean',
};
const dir = process.env.TICKETS_CONFIG_DIR || join(homedir(), '.config', 'tickets-app'),
  configPath = join(dir, 'config.json');
async function load() {
  try {
    return JSON.parse(await readFile(configPath, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('Cannot read CLI configuration');
  }
}
async function body(o) {
  return o['body-file'] ? readFile(o['body-file'], 'utf8') : (o.body ?? '');
}
function required(v, name) {
  if (v === undefined || v === '')
    throw Object.assign(new Error(`${name} is required`), { status: 422 });
  return v;
}
function terminal(v) {
  // oxlint-disable-next-line no-control-regex -- Intentionally remove untrusted terminal/path control characters.
  return String(v ?? '').replace(/[\x00-\x1f\x7f\x9b]/g, ' ');
}
function print(v, json) {
  if (json) {
    console.log(JSON.stringify(v, null, 2));
    return;
  }
  const rows = Array.isArray(v) ? v : v?.data;
  if (rows) {
    for (const r of rows)
      console.log(
        [r.key ?? r.id, r.title ?? r.name, r.status_name ?? r.status ?? '']
          .map(terminal)
          .join('\t'),
      );
    if (v.next_cursor) console.error('More results available; pass --all.');
  } else console.log(JSON.stringify(v, null, 2));
}
async function save(content) {
  await saveCredential(configPath, content);
}
/** Every local credential change runs inside this one lock (see credential-store.mjs). */
function lock(action) {
  return withCredentialLock(configPath, action);
}
function timeoutMs(o) {
  const timeout = o['timeout-ms'] === undefined ? 15000 : Number(o['timeout-ms']);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60000)
    throw Object.assign(new Error('--timeout-ms must be an integer from1 to60000'), {
      status: 422,
    });
  return timeout;
}
async function logout() {
  await lock(() => save({}));
  console.log('Local credential removed. Revoke the server token in Settings if needed.');
}
/** The client for every command except auth; a pending stored sign-in is completed first. */
async function signedInClient({ url, config, timeout }) {
  assertStoredOrigin(url, config);
  const token = required(process.env.TICKETS_TOKEN || config.token, 'TICKETS_TOKEN or auth login'),
    client = new TicketsClient({ url, token, timeout });
  if (!process.env.TICKETS_TOKEN)
    await completeStoredCredentialOrWarn({ config, save, load, lock, client }, terminal);
  return client;
}
/** Per-run state shared by the command handlers; the catalog is fetched at most once. */
function commandContext(client, o) {
  let cached;
  const catalog = () => (cached ??= client.catalog());
  return {
    client,
    o,
    catalog,
    async team(v) {
      required(v, '--team');
      return required(
        (await catalog()).teams.find((t) => t.id === v || t.key === v)?.id,
        'valid team',
      );
    },
    async person(v) {
      if (v === 'none') return null;
      return required(
        (await catalog()).people.find((u) => u.id === v || u.email === v)?.id,
        'valid assignee',
      );
    },
  };
}

async function listIssues({ client, o, team }) {
  const filter = {
    q: o.q,
    assignee_id: o.assignee,
    status_id: o.status,
    team_id: o.team ? await team(o.team) : undefined,
  };
  if (!o.all) return client.listIssues(filter);
  const issues = [];
  for await (const issue of client.issues(filter)) issues.push(issue);
  return issues;
}
async function createIssue({ client, o, team, person }) {
  return client.createIssue(
    {
      team_id: await team(o.team),
      title: required(o.title, '--title'),
      description: await body(o),
      ...(o.assignee ? { assignee_id: await person(o.assignee) } : {}),
      ...(o.status ? { status_id: o.status } : {}),
      ...(o.priority ? { priority: Number(o.priority) } : {}),
    },
    { idempotencyKey: o['idempotency-key'] },
  );
}
async function updateFields(patch, { o, person }) {
  if (o.title) patch.title = o.title;
  if (o.status) patch.status_id = o.status;
  if (o.priority !== undefined) patch.priority = Number(o.priority);
  if (o.due) patch.due_date = o.due === 'none' ? null : o.due;
  if (o.assignee) patch.assignee_id = await person(o.assignee);
  if (o.body !== undefined || o['body-file']) patch.description = await body(o);
}
/** update, archive and restore are one versioned PATCH with different fields. */
async function patchIssue(context, key, action) {
  const patch = { version: Number(required(context.o.version, '--version')) };
  if (action === 'archive') patch.archived = true;
  else if (action === 'restore') {
    patch.archived = false;
    patch.deleted = false;
  } else await updateFields(patch, context);
  return context.client.updateIssue(required(key, 'issue key'), patch);
}
async function commentOnIssue({ client, o }, key) {
  return client.comment(
    required(key, 'issue key'),
    required(await body(o), '--body or --body-file'),
  );
}
async function linkIssue({ client, o }, key) {
  const target = await client.issue(required(o.target, '--target'));
  return client.request(
    `/api/v1/issues/${encodeURIComponent(required(key, 'issue key'))}/relations`,
    {
      method: 'POST',
      body: { target_id: target.id, type: required(o.type, '--type') },
    },
  );
}
// Maps, not object literals: a subcommand such as "constructor" must be unknown, not inherited.
const issueCommands = new Map([
  ['list', listIssues],
  ['get', ({ client }, key) => client.issue(required(key, 'issue key'))],
  ['create', createIssue],
  ['update', patchIssue],
  ['archive', patchIssue],
  ['restore', patchIssue],
  ['comment', commentOnIssue],
  ['link', linkIssue],
]);
async function runIssueCommand(context, [, action, key]) {
  const command = issueCommands.get(action);
  if (!command) throw new Error('Unknown issues command');
  return command(context, key, action);
}

async function collectionBody(name, { o, team }) {
  if (name === 'projects')
    return {
      name: required(o.name, '--name'),
      description: await body(o),
      team_ids: [await team(o.team)],
    };
  return {
    name: required(o.name, '--name'),
    team_id: await team(o.team),
    start_date: required(o.start, '--start'),
    end_date: required(o.end, '--end'),
  };
}
/** projects and cycles share list and create. */
async function runCollectionCommand(context, [name, action]) {
  if (action === 'list') return context.client.request('/api/v1/' + name);
  if (action !== 'create') throw new Error('Unknown command');
  const payload = await collectionBody(name, context);
  return context.client.request('/api/v1/' + name, { method: 'POST', body: payload });
}

const commands = new Map([
  ['catalog', ({ catalog }) => catalog()],
  [
    'api',
    async ({ client, o }, [, method, path]) =>
      client.request(required(path, 'path'), {
        method: required(method, 'method').toUpperCase(),
        body: o.data ? JSON.parse(o.data) : undefined,
      }),
  ],
  ['issues', runIssueCommand],
  ['projects', runCollectionCommand],
  ['cycles', runCollectionCommand],
]);
async function runCommand(context, positionals) {
  const command = commands.get(positionals[0]);
  if (!command) throw new Error('Unknown command. Run tickets --help.');
  return command(context, positionals);
}

async function main() {
  const { values: o, positionals: p } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: Object.fromEntries(Object.entries(types).map(([key, type]) => [key, { type }])),
  });
  if (o.help || !p.length) {
    console.log(usage);
    return;
  }
  const timeout = timeoutMs(o);
  const config = await load(),
    url =
      o.url || process.env.TICKETS_URL || config.url || resolveDevelopment(process.env).apiTarget;
  if (p[0] === 'auth' && p[1] === 'login')
    return authLogin({ o, url, config, timeout, required, terminal, save, load, lock });
  if (p[0] === 'auth' && p[1] === 'logout') return logout();
  const client = await signedInClient({ url, config, timeout });
  const result = await runCommand(commandContext(client, o), p);
  print(result, o.json || !process.stdout.isTTY);
}
main().catch((e) => {
  console.error(
    JSON.stringify({
      error: { code: e.code ?? 'CLI_ERROR', message: e.message, details: e.details },
    }),
  );
  process.exitCode =
    e.status === 409
      ? 4
      : [401, 403].includes(e.status)
        ? 3
        : [400, 422].includes(e.status) || String(e.code).startsWith('ERR_PARSE_ARGS_')
          ? 2
          : 1;
});
