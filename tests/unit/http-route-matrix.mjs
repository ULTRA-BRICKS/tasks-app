// Characterization matrix for the HTTP route table: every route is probed with every method as an
// anonymous browser, as an anonymous browser without the CSRF header, and as the signed-in owner
// with an empty JSON body. Only the status and error code are compared, so the matrix pins the
// authentication, CSRF, method, validation and not-found behavior of each route without depending
// on generated identifiers. The golden includes the pre-decomposition route baseline and
// explicit contracts for routes added later. /api/auth/cli/complete was checked against production
// base e334d483 and this candidate; /api/internal/slack-notifications belongs to the Slack candidate.
// Existing route contracts must not change when routes move.
export const paths = [
  '/api/ready',
  '/api/health',
  '/api/openapi.json',
  '/api/auth/options',
  '/api/auth/slack/start',
  '/api/auth/slack/callback',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/login',
  '/api/auth/accept-invite',
  '/api/auth/logout',
  '/api/auth/cli/device',
  '/api/auth/cli/authorize',
  '/api/auth/cli/device/approve',
  '/api/auth/cli/token',
  '/api/auth/cli/complete',
  '/api/v1/me',
  '/api/v1/workspace/policy',
  '/api/v1/catalog',
  '/api/v1/documents',
  '/api/v1/documents/abc',
  '/api/v1/initiatives',
  '/api/v1/initiatives/abc',
  '/api/webhooks/linear',
  '/api/v1/sync/linear/migration-notices',
  '/api/v1/sync/linear/status',
  '/api/v1/sync/linear/configure',
  '/api/v1/sync/linear/retry',
  '/api/v1/sync/linear/reconcile',
  '/api/internal/linear-sync',
  '/api/internal/slack-notifications',
  '/api/v1/sync/linear/numbering/graph',
  '/api/v1/sync/linear/numbering',
  '/api/v1/imports/linear/bind',
  '/api/v1/imports/linear/append',
  '/api/v1/imports/linear',
  '/api/v1/imports/linear/abc',
  '/api/v1/imports/linear/abc/records',
  '/api/v1/imports/linear/abc/plan',
  '/api/v1/imports/linear/abc/apply',
  '/api/v1/imports/linear/abc/files/def/content',
  '/api/v1/imports/linear/abc/files/def/unavailable',
  '/api/v1/imported-files/abc/content',
  '/api/v1/issues/abc/imported-files/def/image',
  '/api/v1/imported-source/abc/def',
  '/api/v1/teams',
  '/api/v1/teams/abc',
  '/api/v1/statuses',
  '/api/v1/labels',
  '/api/v1/invitations',
  '/api/v1/members/abc',
  '/api/v1/tokens',
  '/api/v1/tokens/abc',
  '/api/v1/issues',
  '/api/v1/issues/',
  '/api/v1/issues/bulk',
  '/api/v1/issues/pre-canonical/ABC-1',
  '/api/v1/issues/abc',
  '/api/v1/issues/abc/comments',
  '/api/v1/comments/abc',
  '/api/v1/issues/abc/relations',
  '/api/v1/relations/abc',
  '/api/v1/issues/abc/subscription',
  '/api/v1/projects',
  '/api/v1/projects/abc',
  '/api/v1/milestones',
  '/api/v1/cycles',
  '/api/v1/cycles/abc',
  '/api/v1/views',
  '/api/v1/views/abc',
  '/api/v1/notifications',
  '/api/v1/notifications/abc/read',
  '/api/v1/modules/abc',
  '/api/v1/issues/abc/attachments',
  '/api/v1/attachments/abc/content',
  '/api/v1/attachments/abc',
  '/api/v1/integrations',
  '/api/v1/integrations/slack/profiles/sync',
  '/api/v1/integrations/slack',
  '/api/v1/integrations/github',
  '/api/v1/integrations/other',
  '/api/v1/issues/abc/export/github',
  '/api/webhooks/github',
  '/api/webhooks/slack',
  '/api/internal/account-email',
  '/api/internal/jobs',
  '/api/nope',
  '/api/v1/issues/abc/nope',
  '/',
];
const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const modes = ['anonymous', 'no-csrf', 'owner'];

async function probe(app, env, session, method, path, mode) {
  const headers = { origin: env.APP_URL, 'content-type': 'application/json' };
  if (mode !== 'no-csrf') headers['x-tickets-csrf'] = '1';
  if (mode === 'owner') headers.cookie = session;
  const response = await app.fetch(
    new Request('http://localhost' + path, {
      method,
      headers,
      ...(['GET', 'HEAD', 'OPTIONS'].includes(method) ? {} : { body: '{}' }),
    }),
  );
  const text = await response.text();
  let code = null;
  try {
    code = JSON.parse(text)?.error?.code ?? null;
  } catch {
    // Non-JSON bodies (redirects, documents) are identified by status alone.
  }
  return [response.status, code];
}
/** Runs the whole matrix; the owner session is last for each path so a logout cannot starve later probes. */
export async function runMatrix(app, env, session) {
  const result = {};
  for (const path of paths)
    for (const mode of modes)
      for (const method of methods) {
        if (mode === 'owner' && path === '/api/auth/logout') continue;
        result[`${mode} ${method} ${path}`] = await probe(app, env, session, method, path, mode);
      }
  return result;
}
