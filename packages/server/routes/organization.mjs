import { json, body } from '../http.mjs';
import { syncSlackActivation } from '../modules/integrations/slack-notifications.mjs';
import { listInvitations } from '../modules/identity/invitation-list.mjs';
import { queueNativeLinearChange } from '../core/linear-events.mjs';
import { emailConfiguration, enqueueAccountEmail } from '../modules/email/service.mjs';
import { createIdempotently } from '../core/idempotency.mjs';
import { AppError, assert, requirePermission } from '../core/errors.mjs';
import { id } from '../core/crypto.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import { setModule } from '../core/modules.mjs';
import * as teamManagement from '../modules/identity/teams.mjs';
import * as identity from '../modules/identity/service.mjs';

async function team({ request, path, method, run }) {
  const teamId = path.split('/').at(-1);
  if (method === 'GET')
    return json(await run(true, (tx, actor) => teamManagement.inspectTeam(tx, actor, teamId)));
  else if (method === 'PATCH') {
    const input = await body(request, schemas.TeamRename);
    return json(
      await run(false, (tx, actor) => teamManagement.renameTeam(tx, actor, teamId, input)),
    );
  } else if (method === 'DELETE') {
    const input = await body(request, schemas.TeamDelete);
    return json(
      await run(false, (tx, actor) => teamManagement.removeEmptyTeam(tx, actor, teamId, input)),
    );
  } else throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Unsupported team operation');
}
async function createTeam({ request, run }) {
  const input = await body(request, schemas.Team);
  return json(await run(false, (tx, a) => identity.createTeam(tx, a, input)), 201);
}
async function createStatus({ request, run }) {
  const input = await body(request, schemas.Status);
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'admin');
      assert(
        await tx.one('SELECT id FROM teams WHERE workspace_id=? AND id=?', [
          a.workspace_id,
          input.team_id,
        ]),
        422,
        'INVALID_TEAM',
        'Team not found',
      );
      const row = {
        id: id(),
        workspace_id: a.workspace_id,
        team_id: input.team_id,
        name: input.name.trim(),
        category: input.category,
        color: input.color,
        position: input.position ?? 100,
      };
      await tx.exec(
        'INSERT INTO statuses(id,workspace_id,team_id,name,category,color,position) VALUES(?,?,?,?,?,?,?)',
        Object.values(row),
      );
      await queueNativeLinearChange(tx, a, 'workflowStates', row.id, 1);
      return row;
    }),
    201,
  );
}
async function createLabel({ request, run }) {
  const input = await body(request, schemas.Label);
  return json(
    await run(false, (tx, a) =>
      createIdempotently(
        tx,
        a,
        {
          key: request.headers.get('idempotency-key'),
          operation: 'label:create',
          module: 'tickets',
          input,
        },
        async () => {
          const row = {
            id: id(),
            workspace_id: a.workspace_id,
            name: input.name.trim(),
            color: input.color,
          };
          await tx.exec(
            'INSERT INTO labels(id,workspace_id,name,color) VALUES(?,?,?,?)',
            Object.values(row),
          );
          await queueNativeLinearChange(tx, a, 'issueLabels', row.id, 1);
          return row;
        },
      ),
    ),
    201,
  );
}
async function listInvitationsRoute({ run, glideAuth }) {
  const invitations = await run(true, (tx, actor) => listInvitations(tx, actor));
  return json(
    glideAuth
      ? invitations.map((item) =>
          item.status === 'pending' ? { ...item, status: 'unavailable' } : item,
        )
      : invitations,
  );
}
async function queueInvitationEmail(tx, actor, invitation, env, origin) {
  const link = new URL('/invite', origin);
  link.hash = new URLSearchParams({ token: invitation.token }).toString();
  await enqueueAccountEmail(tx, env, {
    kind: 'invitation',
    workspaceId: actor.workspace_id,
    to: invitation.email,
    subject: 'You are invited to Tasks',
    expiresAt: new Date(Date.now() + 12 * 3600000).toISOString(),
    text: `You have been invited to a Tasks workspace.\n\nChoose your password and accept the invitation: ${link.href}\n\nThe invitation expires in seven days. Existing accounts must use their existing password.\n`,
  });
}
async function inviteMember(tx, actor, input, env, origin) {
  const emailOnly = input.delivery === 'email';
  const invitation = await identity.invite(tx, actor, input);
  const configured = emailConfiguration(env).configured;
  if (configured) await queueInvitationEmail(tx, actor, invitation, env, origin);
  const result = {
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    expires_at: invitation.expires_at,
    email_queued: configured,
  };
  return emailOnly ? result : { ...result, token: invitation.token };
}
function invitationTransaction(tx, actor, { request, input, env, origin }) {
  requirePermission(actor, 'admin');
  if (input.delivery !== 'email') return inviteMember(tx, actor, input, env, origin);
  assert(
    emailConfiguration(env).configured,
    503,
    'MAIL_NOT_CONFIGURED',
    'Email invitations are unavailable until the workspace sender is configured.',
  );
  return createIdempotently(
    tx,
    actor,
    {
      key: request.headers.get('idempotency-key'),
      operation: 'email-invitation',
      module: 'identity',
      input,
    },
    () => inviteMember(tx, actor, input, env, origin),
  );
}
async function createInvitation({ request, run, env, origin, dispatchMail, glideAuth }) {
  assert(
    !glideAuth,
    409,
    'SHARED_SIGNIN_ENABLED',
    'Add teammates through Glide administration and bind their existing account to Tasks. Local password invitations are not used.',
  );
  const input = await body(request, schemas.Invite);
  const response = json(
    await run(false, (tx, a) => invitationTransaction(tx, a, { request, input, env, origin })),
    201,
  );
  dispatchMail();
  return response;
}
async function changeMemberRole({ request, path, run }) {
  const input = await body(request, schemas.MemberRole);
  return json(
    await run(false, (tx, a) => identity.changeRole(tx, a, path.split('/').at(-1), input.role)),
  );
}
async function issueToken({ request, run }) {
  const input = await body(request, schemas.Token);
  return json(await run(false, (tx, a) => identity.issueToken(tx, a, input)), 201);
}
async function listTokens({ run }) {
  return json(
    await run(true, (tx, a) =>
      tx.all(
        'SELECT id,name,scopes,CASE WHEN never_expires=1 THEN NULL ELSE expires_at END AS expires_at,created_at FROM api_tokens WHERE workspace_id=? AND user_id=? ORDER BY created_at DESC',
        [a.workspace_id, a.id],
      ),
    ),
  );
}
async function revokeToken({ path, run }) {
  return json(
    await run(false, async (tx, a) => {
      await tx.exec('DELETE FROM api_tokens WHERE workspace_id=? AND user_id=? AND id=?', [
        a.workspace_id,
        a.id,
        path.split('/').at(-1),
      ]);
      return { ok: true };
    }),
  );
}
async function setModuleEnabled({ request, path, run, env }) {
  const input = await body(request, schemas.Module);
  return json(
    await run(false, async (tx, a) => {
      const module = path.split('/').at(-1);
      const result = await setModule(tx, a, module, input.enabled);
      if (module === 'slack' && !input.enabled)
        await syncSlackActivation(tx, a.workspace_id, { notify: false }, env);
      return result;
    }),
  );
}

export const organizationRoutes = [
  { pattern: /^\/api\/v1\/teams\/[^/]+$/, handle: team },
  { method: 'POST', path: '/api/v1/teams', handle: createTeam },
  { method: 'POST', path: '/api/v1/statuses', handle: createStatus },
  { method: 'POST', path: '/api/v1/labels', handle: createLabel },
  { method: 'GET', path: '/api/v1/invitations', handle: listInvitationsRoute },
  { method: 'POST', path: '/api/v1/invitations', handle: createInvitation },
  { method: 'PATCH', pattern: /^\/api\/v1\/members\/[^/]+$/, handle: changeMemberRole },
  { method: 'POST', path: '/api/v1/tokens', handle: issueToken },
  { method: 'GET', path: '/api/v1/tokens', handle: listTokens },
  { method: 'DELETE', pattern: /^\/api\/v1\/tokens\/[^/]+$/, handle: revokeToken },
  { method: 'PATCH', pattern: /^\/api\/v1\/modules\/[^/]+$/, handle: setModuleEnabled },
];
