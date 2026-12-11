import {
  assertGlideClient,
  glideHandoffCookie,
  glideSessionReady,
} from '../modules/identity/glide-session.mjs';
import { IMPORTED_FILE_ORDER } from '../modules/imported-history/image-files.mjs';
import { json, body } from '../http.mjs';
import { navigationCounts } from '../core/navigation-counts.mjs';
import { identityDirectory } from '../core/source-people.mjs';
import { createIdempotently } from '../core/idempotency.mjs';
import { missing } from '../core/errors.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import { listModules } from '../core/modules.mjs';
import * as knowledge from '../modules/knowledge/service.mjs';
import * as workspacePolicy from '../modules/identity/policy.mjs';

async function currentUser({ run, request, credentials, glideAuth }) {
  const browser = glideAuth && !request.headers.has('authorization');
  if (browser) assertGlideClient(request);
  const actor = await run(true, async (tx, actor) => {
    const { token_hash, ...safe } = actor;
    return safe;
  });
  if (browser) {
    const token = (await credentials()).glideSession?.nativeToken;
    if (token && !glideSessionReady(request, token))
      return json(
        {
          error: {
            code: 'GLIDE_HANDOFF_REQUIRED',
            message: 'Finishing shared Glide sign-in.',
            details: { continuation_url: glideAuth.returnUrl },
          },
        },
        409,
        { 'set-cookie': glideHandoffCookie(token, glideAuth) },
      );
  }
  return json(actor);
}
async function readWorkspacePolicy({ run }) {
  return json(await run(true, (tx, actor) => workspacePolicy.getPolicy(tx, actor)));
}
async function updateWorkspacePolicy({ request, run }) {
  const input = await body(request, schemas.WorkspacePolicyPatch);
  return json(await run(false, (tx, actor) => workspacePolicy.updatePolicy(tx, actor, input)));
}
async function catalog({ run }) {
  return json(
    await run(true, async (tx, actor) => {
      const workspace = actor.workspace_id,
        identity = await identityDirectory(tx, workspace);
      return {
        workspace: await tx.one('SELECT * FROM workspaces WHERE id=?', [workspace]),
        counts: await navigationCounts(tx, actor),
        teams: await tx.all('SELECT * FROM teams WHERE workspace_id=? ORDER BY key', [workspace]),
        statuses: await tx.all(
          'SELECT * FROM statuses WHERE workspace_id=? ORDER BY team_id,position',
          [workspace],
        ),
        labels: await tx.all('SELECT * FROM labels WHERE workspace_id=? ORDER BY name', [
          workspace,
        ]),
        people: identity.inputs.members,
        source_people: identity.inputs.sources,
        identity_bindings: identity.bindings,
        imported_files: await tx.all(
          "SELECT f.id,f.source_url,f.status,f.source_status FROM linear_import_files f JOIN linear_imports r ON r.id=f.import_id AND r.workspace_id=f.workspace_id WHERE f.workspace_id=? AND r.status='completed' AND f.status<>'pending' ORDER BY " +
            IMPORTED_FILE_ORDER,
          [workspace],
        ),
        modules: await listModules(tx, workspace),
      };
    }),
  );
}
async function knowledgeEntry({ request, url, path, method, run }) {
  const kind = path.split('/')[3],
    key = path.split('/')[4];
  if (method === 'GET')
    return json(
      await run(true, (tx, a) =>
        key
          ? knowledge.getKnowledge(tx, a, kind, key)
          : knowledge.listKnowledge(tx, a, kind, url.searchParams.get('archived') === 'true'),
      ),
    );
  else if (method === 'POST' && !key) {
    const input = await body(
      request,
      kind === 'documents' ? schemas.DocumentCreate : schemas.InitiativeCreate,
    );
    return json(
      await run(false, (tx, a) =>
        createIdempotently(
          tx,
          a,
          {
            key: request.headers.get('idempotency-key'),
            operation: kind + ':create',
            module: 'planning',
            input,
          },
          () => knowledge.createKnowledge(tx, a, kind, input),
        ),
      ),
      201,
    );
  } else if (method === 'PATCH' && key) {
    const input = await body(
      request,
      kind === 'documents' ? schemas.DocumentPatch : schemas.InitiativePatch,
    );
    return json(await run(false, (tx, a) => knowledge.updateKnowledge(tx, a, kind, key, input)));
  } else throw missing('Route');
}

export const workspaceRoutes = [
  { method: 'GET', path: '/api/v1/me', handle: currentUser },
  { method: 'GET', path: '/api/v1/workspace/policy', handle: readWorkspacePolicy },
  { method: 'PATCH', path: '/api/v1/workspace/policy', handle: updateWorkspacePolicy },
  { method: 'GET', path: '/api/v1/catalog', handle: catalog },
  { pattern: /^\/api\/v1\/(documents|initiatives)(\/[^/]+)?$/, handle: knowledgeEntry },
];
