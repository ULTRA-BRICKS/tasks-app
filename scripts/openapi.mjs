import { PRODUCT_NAME, PRODUCT_VERSION } from '../packages/config/product.mjs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { schemas, filters } from '../packages/contracts/schemas.mjs';
import { TASK_CODE_PATTERN } from '../packages/server/modules/linear-numbering/history.mjs';
export function toType(schema) {
  if (schema.anyOf) return schema.anyOf.map(toType).join(' | ');
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (schema.type === 'null') return 'null';
  if (schema.type === 'string') return 'string';
  if (['number', 'integer'].includes(schema.type)) return 'number';
  if (schema.type === 'boolean') return 'boolean';
  if (schema.type === 'array') return `Array<${toType(schema.items)}>`;
  if (schema.type === 'object') {
    const fields = Object.entries(schema.properties ?? {})
      .map(
        ([key, value]) =>
          `${JSON.stringify(key)}${schema.required?.includes(key) ? '' : '?'}: ${toType(value)}`,
      )
      .join('; ');
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object')
      return `Record<string, ${toType(schema.additionalProperties)}>`;
    return `{ ${fields} }`;
  }
  throw new Error('Unrecognized request schema');
}
const operations = [
  [
    '/v1/task-references/linear/{organizationId}/{sourceId}',
    'get',
    null,
    'Resolve an exact Linear identity in the authenticated workspace to its current task',
    'read',
  ],
  [
    '/v1/sync/linear/migration-notices',
    'post',
    'LinearNoticeBackfill',
    'Preview or enqueue signed migration notices without changing business descriptions',
    'admin',
  ],
  [
    '/v1/sync/linear/retry',
    'post',
    'LinearSyncRetry',
    'Retry selected terminal synchronization jobs without dropping proof',
    'admin',
  ],
  ['/v1/sync/linear/status', 'get', null, 'Read bidirectional synchronization status', 'admin'],
  [
    '/v1/sync/linear/configure',
    'post',
    'LinearSyncConfig',
    'Configure verified Linear organization and writer',
    'admin',
  ],
  ['/v1/sync/linear/reconcile', 'post', null, 'Schedule bounded durable catch-up', 'admin'],
  [
    '/v1/sync/linear/origin-maintenance',
    'post',
    'OriginMaintenance',
    'Preview or apply canonical-origin references with source and version guards',
    'admin',
  ],
  [
    '/v1/sync/linear/numbering/graph',
    'get',
    null,
    'Read bounded workspace identity and reference graph',
    'admin',
  ],
  [
    '/v1/sync/linear/numbering',
    'post',
    'LinearNumbering',
    'Preview or apply Linear canonical numbering',
    'admin',
  ],
  [
    '/v1/imports/linear/append',
    'post',
    'LinearAppend',
    'Preview or append missing source UUID records',
    'admin',
  ],
  [
    '/v1/imports/linear/bind',
    'post',
    'LinearBind',
    'Bind exported source UUIDs to existing native records',
    'admin',
  ],
  ['/v1/workspace/policy', 'get', null, 'Read workspace invitation-domain policy', 'admin'],
  [
    '/v1/workspace/policy',
    'patch',
    'WorkspacePolicyPatch',
    'Update versioned invitation-domain policy',
    'admin',
  ],
  ['/health', 'get', null, 'Service health', 'public'],
  ['/ready', 'get', null, 'Read-only schema and owner readiness', 'public'],
  [
    '/v1/imports/linear/{id}/files/{fileId}/content',
    'put',
    null,
    'Upload and checksum-verify a private source file; max 3 MiB',
    'admin',
  ],
  [
    '/v1/imports/linear/{id}/files/{fileId}/unavailable',
    'post',
    'LinearFileUnavailable',
    'Record a source 404/410 without removing its reference',
    'admin',
  ],
  [
    '/v1/imported-files/{id}/content',
    'get',
    null,
    'Download a verified imported file; workspace authorization required',
    'read',
  ],
  [
    '/v1/issues/{id}/imported-files/{fileId}/image',
    'get',
    null,
    'Preview a verified raster image referenced by the current task; workspace authorization required',
    'read',
  ],
  ['/v1/documents', 'get', null, 'List workspace documents', 'read'],
  ['/v1/documents', 'post', 'DocumentCreate', 'Create a Markdown document', 'write'],
  ['/v1/documents/{id}', 'get', null, 'Read an authorized document', 'read'],
  ['/v1/documents/{id}', 'patch', 'DocumentPatch', 'Edit or archive a versioned document', 'write'],
  ['/v1/initiatives', 'get', null, 'List workspace initiatives', 'read'],
  ['/v1/initiatives', 'post', 'InitiativeCreate', 'Create an initiative', 'write'],
  ['/v1/initiatives/{id}', 'get', null, 'Read an initiative and its project links', 'read'],
  [
    '/v1/initiatives/{id}',
    'patch',
    'InitiativePatch',
    'Edit or archive a versioned initiative',
    'write',
  ],
  [
    '/v1/imports/linear',
    'post',
    'LinearImportCreate',
    'Start an immutable source snapshot import',
    'admin',
  ],
  [
    '/v1/imports/linear/{id}',
    'get',
    null,
    'Read import progress and reconciliation counts',
    'admin',
  ],
  [
    '/v1/imports/linear/{id}/records',
    'post',
    'LinearImportBatch',
    'Stage idempotent source batches without changing application objects',
    'admin',
  ],
  [
    '/v1/imports/linear/{id}/plan',
    'post',
    null,
    'Validate the complete snapshot and compute a deterministic import plan',
    'admin',
  ],
  [
    '/v1/imports/linear/{id}/apply',
    'post',
    'LinearImportApply',
    'Apply the approved plan transactionally; reject missing private files',
    'admin',
  ],
  [
    '/v1/imported-source/{collection}/{id}',
    'get',
    null,
    'Read original imported metadata and history in this workspace',
    'read',
  ],
  ['/auth/options', 'get', null, 'Read available account recovery options', 'public'],
  [
    '/auth/forgot-password',
    'post',
    'ForgotPassword',
    'Queue a reset email; same 202 response for known and unknown emails',
    'public',
  ],
  [
    '/auth/reset-password',
    'post',
    'ResetPassword',
    'Consume single-use proof, change password and revoke all sessions and API tokens',
    'public',
  ],
  ['/auth/login', 'post', 'Login', 'Create an HttpOnly session', 'public'],
  ['/auth/logout', 'post', null, 'Revoke current session', 'read'],
  [
    '/auth/cli/complete',
    'post',
    'CliComplete',
    'The authenticated CLI token acknowledges durable local storage and becomes valid until revoked; idempotent for the same completed CLI token',
    'read',
  ],
  [
    '/auth/cli/device',
    'post',
    'CliDeviceStart',
    'Start a CLI device-code sign-in and register its bounded approval window; returns a signed device code and a user code',
    'public',
  ],
  [
    '/auth/cli/authorize',
    'post',
    'CliAuthorize',
    'Browser SESSION (cookie; bearer tokens are refused) approves a CLI loopback sign-in (PKCE, exact 127.0.0.1 callback); returns the redirect carrying a one-time code',
    'read',
  ],
  [
    '/auth/cli/device/approve',
    'post',
    'CliDeviceApprove',
    'Browser SESSION (cookie; bearer tokens are refused) approves the user code shown by a CLI device-code sign-in',
    'read',
  ],
  [
    '/auth/cli/token',
    'post',
    'CliToken',
    "Exchange a one-time code (PKCE) or an approved device code for a finite pending CLI token bound to this origin; exact response recovery lasts sixty seconds and authenticated completion after durable storage makes it valid until revoked with the approver's read/write scopes (viewers: read), never admin; a device code is single use",
    'public',
  ],
  ['/auth/accept-invite', 'post', 'AcceptInvite', 'Accept a single-use invitation', 'public'],
  ['/v1/me', 'get', null, 'Current user and permissions', 'read'],
  ['/v1/catalog', 'get', null, 'Workspace, people, teams, workflows, labels and modules', 'read'],
  ['/v1/teams', 'post', 'Team', 'Create a team and its default workflow', 'admin'],
  ['/v1/statuses', 'post', 'Status', 'Create a team workflow state', 'admin'],
  ['/v1/labels', 'post', 'Label', 'Create a workspace label', 'write'],
  [
    '/v1/invitations',
    'get',
    null,
    'List workspace invitations without exposing one-time tokens',
    'admin',
  ],
  ['/v1/teams/{id}', 'get', null, 'Inspect team dependencies before removal', 'read'],
  [
    '/v1/teams/{id}',
    'patch',
    'TeamRename',
    'Rename a team with a concurrent-change check',
    'admin',
  ],
  ['/v1/teams/{id}', 'delete', 'TeamDelete', 'Remove an explicitly confirmed empty team', 'admin'],

  ['/v1/invitations', 'post', 'Invite', 'Create a single-use invitation link', 'admin'],
  [
    '/v1/members/{id}',
    'patch',
    'MemberRole',
    'Change member role with last-owner protection',
    'admin',
  ],
  ['/v1/tokens', 'get', null, 'List own personal API tokens without secrets', 'read'],
  [
    '/v1/tokens',
    'post',
    'Token',
    'Create a scoped token, finite by default; never_expires only from a browser session or a workspace owner (otherwise 403 NEVER_EXPIRES_FORBIDDEN); secret returned once',
    'read',
  ],
  ['/v1/tokens/{id}', 'delete', null, 'Revoke own API token', 'read'],
  ['/v1/issues', 'get', null, 'List issues with filters and signed keyset pagination', 'read'],
  [
    '/v1/issues',
    'post',
    'IssueCreate',
    'Create issue or epic with optional idempotency key',
    'write',
  ],
  [
    '/v1/issues/{id}',
    'get',
    null,
    'Get issue, comments, history, children, files and relationships',
    'read',
  ],
  [
    '/v1/issues/pre-canonical/{code}',
    'get',
    null,
    'List every task that held a code before canonical renumbering, with its code chain',
    'read',
  ],
  [
    '/v1/issues/{id}',
    'patch',
    'IssuePatch',
    'Update, archive, soft-delete or restore using expected version',
    'write',
  ],
  ['/v1/issues/bulk', 'patch', 'IssueBulk', 'Atomically update up to 100 issues', 'write'],
  [
    '/v1/issues/{id}/comments',
    'post',
    'Comment',
    'Add Markdown comment and subscribe author',
    'write',
  ],
  [
    '/v1/comments/{id}',
    'patch',
    'CommentPatch',
    'Edit comment with ownership and version checks',
    'write',
  ],
  [
    '/v1/issues/{id}/relations',
    'post',
    'Relation',
    'Add directed or symmetric relationship; prevent cycles',
    'write',
  ],
  ['/v1/relations/{id}', 'delete', null, 'Remove an issue relationship', 'write'],
  ['/v1/issues/{id}/subscription', 'post', null, 'Subscribe current user', 'read'],
  ['/v1/issues/{id}/subscription', 'delete', null, 'Unsubscribe current user', 'read'],
  ['/v1/projects', 'get', null, 'List projects and completion counts', 'read'],
  ['/v1/projects', 'post', 'ProjectCreate', 'Create cross-team project', 'write'],
  [
    '/v1/projects/{id}',
    'patch',
    'ProjectPatch',
    'Update project with optimistic concurrency',
    'write',
  ],
  ['/v1/milestones', 'get', null, 'List project milestones', 'read'],
  ['/v1/milestones', 'post', 'Milestone', 'Create project milestone', 'write'],
  ['/v1/cycles', 'get', null, 'List team cycles', 'read'],
  ['/v1/cycles/{id}', 'patch', 'CyclePatch', 'Update cycle using expected version', 'write'],
  ['/v1/cycles', 'post', 'Cycle', 'Create time-boxed cycle', 'write'],
  ['/v1/views', 'get', null, 'List own and shared saved views', 'read'],
  ['/v1/views', 'post', 'View', 'Create a private or shared saved filter', 'write'],
  ['/v1/views/{id}', 'delete', null, 'Delete own saved view; admin override allowed', 'write'],
  ['/v1/notifications', 'get', null, 'List current user inbox', 'read'],
  ['/v1/notifications/{id}/read', 'post', null, 'Mark own notification read', 'read'],
  [
    '/v1/modules/{id}',
    'patch',
    'Module',
    'Enable or disable a module without deleting data',
    'admin',
  ],
  [
    '/v1/issues/{id}/attachments',
    'post',
    'Attachment',
    'Reserve private upload within workspace quota',
    'write',
  ],
  [
    '/v1/attachments/{id}/content',
    'put',
    'binary',
    'Upload reserved bytes, validate size and signature; maximum 3 MiB',
    'write',
  ],
  [
    '/v1/attachments/{id}/content',
    'get',
    null,
    'Download authorized private object or redirect to 60-second signed URL',
    'read',
  ],
  [
    '/v1/attachments/{id}',
    'delete',
    null,
    'Soft-remove attachment; object retained for explicit cleanup',
    'write',
  ],
  [
    '/v1/integrations',
    'get',
    null,
    'View non-secret connection readiness and queue summaries',
    'admin',
  ],
  [
    '/v1/integrations/github',
    'patch',
    'GitHubConfig',
    'Configure GitHub workflow mapping',
    'admin',
  ],
  [
    '/v1/integrations/slack',
    'patch',
    'SlackConfig',
    'Configure Slack team and explicit member and imported-person mappings',
    'admin',
  ],
  [
    '/v1/integrations/slack/profiles/sync',
    'post',
    null,
    'Sync names and photos of mapped Slack users (users:read; never emails)',
    'admin',
  ],
  [
    '/v1/issues/{id}/export/github',
    'post',
    null,
    'Queue an explicit outbound GitHub issue export',
    'admin',
  ],
  [
    '/webhooks/github',
    'post',
    'webhook',
    'Receive HMAC-verified GitHub events into durable inbox',
    'webhook',
  ],
  [
    '/webhooks/slack',
    'post',
    'slack',
    'Receive signed Slack command or message shortcut',
    'webhook',
  ],
  [
    '/internal/jobs',
    'post',
    null,
    'Process a bounded batch using CRON_SECRET, not a personal API token',
    'worker',
  ],
];
function setOperationResponses(operation, path) {
  if (path === '/v1/issues/{id}/imported-files/{fileId}/image') {
    operation.responses[200] = {
      description: 'Verified raster bytes associated with the current task',
      content: Object.fromEntries(
        ['image/png', 'image/jpeg', 'image/webp'].map((mime) => [
          mime,
          { schema: { type: 'string', format: 'binary' } },
        ]),
      ),
    };
    operation.responses[415] = { description: 'Stored MIME does not match raster bytes' };
    operation.responses[502] = { description: 'Verified private source bytes are unavailable' };
  }
  if (path === '/ready') {
    operation.responses[200] = {
      description: 'Exact schema and workspace owner are ready',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['status'],
            additionalProperties: false,
            properties: { status: { const: 'ready' } },
          },
        },
      },
    };
    operation.responses[503] = {
      description:
        'Database, migrations, or first owner still require setup; no initialization is performed',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['status', 'code'],
            additionalProperties: false,
            properties: {
              status: { const: 'not_ready' },
              code: {
                enum: [
                  'MIGRATION_REQUIRED',
                  'OWNER_SETUP_REQUIRED',
                  'DATABASE_SETUP_REQUIRED',
                  'PRODUCTION_CONFIG_REQUIRED',
                ],
              },
            },
          },
        },
      },
    };
  }
  if (path === '/v1/integrations/slack/profiles/sync')
    operation.responses[502] = {
      description:
        'Slack refused users.list or could not be reached: SLACK_MISSING_SCOPE, SLACK_AUTH_FAILED, SLACK_REQUEST_FAILED or SLACK_UNREACHABLE (docs/SLACK-PROFILES.md)',
    };
}
function addPathParameters(operation, path) {
  const names = new Set([...path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]));
  for (const name of names) {
    const parameter = { name, in: 'path', required: true, schema: { type: 'string' } };
    if (['organizationId', 'sourceId', 'fileId'].includes(name)) parameter.schema.format = 'uuid';
    if (name === 'id')
      parameter.description = path.startsWith('/v1/issues/')
        ? 'Issue UUID or human-readable key, e.g. TKT-42'
        : 'Resource identifier';
    if (name === 'code') {
      parameter.schema.pattern = TASK_CODE_PATTERN;
      parameter.description = 'Task code as it was before canonical renumbering, e.g. UB-27';
    }
    operation.parameters.push(parameter);
  }
}

function addCollectionParameters(operation, path, method) {
  if (path === '/v1/issues' && method === 'get')
    for (const [name, schema] of Object.entries({
      ...filters.properties,
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
      cursor: { type: 'string' },
    }))
      operation.parameters.push({ name, in: 'query', schema });
  if (['/v1/issues', '/v1/labels', '/v1/milestones'].includes(path) && method === 'post')
    operation.parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      schema: { type: 'string', maxLength: 160 },
      description: 'Optional stable key. Reusing with a different body returns 409.',
    });
}
function setOperationBody(operation, path, method, schema) {
  if (schema) {
    const contentType =
      schema === 'binary'
        ? 'application/octet-stream'
        : schema === 'slack'
          ? 'application/x-www-form-urlencoded'
          : 'application/json';
    operation.requestBody = {
      required: schema !== 'CliDeviceStart',
      content: {
        [contentType]: {
          schema: ['binary', 'slack', 'webhook'].includes(schema)
            ? { type: 'string', ...(schema === 'binary' ? { format: 'binary' } : {}) }
            : { $ref: '#/components/schemas/' + schema },
        },
      },
    };
  }
  if (schema === 'binary')
    operation.responses['413'] = {
      description: 'Maximum 3 MiB; reservation byte count must match',
    };
  if (method === 'post' && !['/auth/login', '/auth/logout'].includes(path))
    operation.responses['201'] = { description: 'Created' };
}
function operationFor(path, method, schema, summary, scope) {
  const operation = {
    summary,
    operationId: method + path.replace(/[^a-z0-9]/gi, '_'),
    'x-required-scope': scope,
    tags: [path.split('/')[path.startsWith('/v1/') ? 2 : 1]],
    responses: {
      200: {
        description:
          'Successful operation. Creates usually return 201; queued GitHub export and webhook requests return 202.',
      },
      400: { description: 'Malformed request' },
      401: { description: 'Unauthenticated' },
      403: { description: 'Insufficient scope, role, or CSRF protection' },
      404: { description: 'Resource not found in this workspace' },
      409: {
        description: 'Version conflict (error.details.current), dependency conflict, or duplicate',
      },
      410: { description: 'Expired or already-used account link' },
      202: { description: 'Accepted for background processing; not a delivery receipt' },
      422: { description: 'Validation error' },
      429: { description: 'Rate limit' },
      503: { description: 'Provider or production configuration missing' },
    },
  };
  setOperationResponses(operation, path);
  if (['public', 'webhook'].includes(scope)) operation.security = [];
  if (scope === 'worker') operation.security = [{ workerSecret: [] }];
  operation.parameters = [];
  addPathParameters(operation, path);
  addCollectionParameters(operation, path, method);
  setOperationBody(operation, path, method, schema);
  if (path === '/auth/logout') {
    operation.requestBody = {
      required: false,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/GlideLogout' } } },
    };
    operation.description =
      'Shared mode is browser-only and rejects Authorization headers. Current members require X-Tickets-Actor. Access-denied recovery requires the expiring error.details.glide_logout_proof returned with GLIDE_NOT_A_MEMBER, submitted as logout_proof; stale proofs return ACCOUNT_CHANGED. Native revocation does not expire parent cookies in delayed responses.';
  }
  if (['/auth/login', '/v1/me'].includes(path)) {
    operation.parameters.push({
      name: 'X-Tickets-Client',
      in: 'header',
      required: false,
      schema: { type: 'string', const: 'glide-browser-v1' },
      description:
        'Required for shared browser login and current-user reads. A missing revision returns 426 CLIENT_UPDATE_REQUIRED before session issuance; independent bearer reads are unchanged.',
    });
    operation.responses['426'] = {
      description:
        'Installed client must use the existing Reload to update flow before shared sign-in.',
    };
  }
  if (path === '/v1/me')
    operation.description =
      'A shared browser session with incomplete cross-app cleanup returns409 GLIDE_HANDOFF_REQUIRED and error.details.continuation_url, plus a fresh short-lived handoff cookie. Complete that configured continuation and retry; no native session token is returned.';
  if (path === '/auth/login') {
    operation.requestBody.content['application/json'].schema = {
      anyOf: [{ $ref: '#/components/schemas/Login' }, { $ref: '#/components/schemas/GlideLogin' }],
    };
    operation.description =
      'Standalone mode uses Login. Shared Glide mode uses GlideLogin (email or username and optional native MFA token). Shared success returns sharedReturnUrl for mandatory browser continuation.';
  }
  if (
    !['get', 'head', 'options'].includes(method) &&
    !['public', 'webhook', 'worker'].includes(scope)
  )
    operation.parameters.push({
      name: 'X-Tickets-Actor',
      in: 'header',
      required: false,
      schema: { type: 'string' },
      description:
        'Required for shared browser mutations: current Tasks user ID + colon + workspace ID. API tokens remain independent.',
    });
  return operation;
}
export function generateOpenAPI() {
  const paths = {};
  for (const [path, method, schema, summary, scope] of operations) {
    paths[path] ??= {};
    paths[path][method] = operationFor(path, method, schema, summary, scope);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: PRODUCT_NAME + ' API',
      version: PRODUCT_VERSION,
      description:
        'Modular workspace-scoped issue tracker. JSON snake_case fields, UUID identifiers, date-only YYYY-MM-DD values, ISO UTC timestamps. PATCH issue/project/comment requires expected version. Cookie mutations require X-Tickets-CSRF: 1 and a matching Origin when provided; shared browser mutations also require X-Tickets-Actor: userId:workspaceId. Local invitation and password-reset endpoints return SHARED_SIGNIN_ENABLED in shared mode. Personal tokens use Authorization: Bearer. All endpoints are private except health, readiness, OpenAPI, login, invitation acceptance, CLI sign-in start and code exchange (both proof-gated) and signature-verified webhook receivers. Errors use {error:{code,message,details?,request_id}}. This API is not wire-compatible with Linear GraphQL.',
    },
    servers: [{ url: '/api' }],
    security: [{ sessionCookie: [] }, { glideSessionCookie: [] }, { bearer: [] }],
    paths,
    components: {
      securitySchemes: {
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'tickets_session',
          description: 'Standalone mode only',
        },
        glideSessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'MMAUTHTOKEN',
          description: 'Shared Glide mode: native Chat session validated for every request',
        },
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'Personal API token' },
        workerSecret: { type: 'http', scheme: 'bearer', bearerFormat: 'CRON_SECRET' },
      },
      schemas,
    },
  };
}
export function outputs() {
  return {
    'docs/openapi.json': JSON.stringify(generateOpenAPI(), null, 2) + '\n',
    'packages/contracts/request-types.ts':
      '// Generated from schemas.mjs. Run bun run api:generate.\n' +
      Object.entries(schemas)
        .map(([name, schema]) => `export type ${name} = ${toType(schema)};`)
        .join('\n') +
      '\n',
  };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url)),
    check = process.argv.includes('--check');
  for (const [path, content] of Object.entries(outputs())) {
    const file = resolve(root, path);
    if (check) {
      if ((await readFile(file, 'utf8').catch(() => null)) !== content)
        throw new Error('Generated API files are stale: ' + path);
    } else {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  }
  console.log(
    check ? 'API contracts are up to date.' : 'Generated OpenAPI and TypeScript request contracts.',
  );
}
