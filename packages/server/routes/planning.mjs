import { json, body } from '../http.mjs';
import { createIdempotently } from '../core/idempotency.mjs';
import { assert, missing, requirePermission } from '../core/errors.mjs';
import { id, now } from '../core/crypto.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import { assertModule } from '../core/modules.mjs';
import * as planning from '../modules/planning/service.mjs';

async function listProjects({ run }) {
  return json(await run(true, planning.listProjects));
}
async function createProject({ request, run }) {
  const input = await body(request, schemas.ProjectCreate);
  return json(
    await run(false, (tx, a) =>
      createIdempotently(
        tx,
        a,
        {
          key: request.headers.get('idempotency-key'),
          operation: 'project:create',
          module: 'planning',
          input,
        },
        () => planning.createProject(tx, a, input),
      ),
    ),
    201,
  );
}
async function updateProject({ request, path, run }) {
  const input = await body(request, schemas.ProjectPatch);
  return json(
    await run(false, (tx, a) => planning.updateProject(tx, a, path.split('/').at(-1), input)),
  );
}
async function listMilestones({ run }) {
  return json(
    await run(true, async (tx, a) => {
      await assertModule(tx, a.workspace_id, 'planning');
      return tx.all('SELECT * FROM milestones WHERE workspace_id=? ORDER BY position', [
        a.workspace_id,
      ]);
    }),
  );
}
async function createMilestone({ request, run }) {
  const input = await body(request, schemas.Milestone);
  return json(
    await run(false, (tx, a) =>
      createIdempotently(
        tx,
        a,
        {
          key: request.headers.get('idempotency-key'),
          operation: 'milestone:create',
          module: 'planning',
          input,
        },
        () => planning.createMilestone(tx, a, input),
      ),
    ),
    201,
  );
}
async function listCycles({ run }) {
  return json(
    await run(true, async (tx, a) => {
      await assertModule(tx, a.workspace_id, 'cycles');
      return tx.all('SELECT * FROM cycles WHERE workspace_id=? ORDER BY start_date DESC', [
        a.workspace_id,
      ]);
    }),
  );
}
async function updateCycle({ request, path, run }) {
  const input = await body(request, schemas.CyclePatch);
  return json(
    await run(false, (tx, actor) =>
      planning.updateCycle(tx, actor, decodeURIComponent(path.split('/').at(-1)), input),
    ),
  );
}
async function createCycle({ request, run }) {
  const input = await body(request, schemas.Cycle);
  return json(
    await run(false, (tx, a) =>
      createIdempotently(
        tx,
        a,
        {
          key: request.headers.get('idempotency-key'),
          operation: 'cycle:create',
          module: 'cycles',
          input,
        },
        () => planning.createCycle(tx, a, input),
      ),
    ),
    201,
  );
}
async function listViews({ run }) {
  return json(
    await run(true, async (tx, a) => {
      await assertModule(tx, a.workspace_id, 'views');
      return (
        await tx.all(
          'SELECT * FROM saved_views WHERE workspace_id=? AND (owner_id=? OR shared=1) ORDER BY name',
          [a.workspace_id, a.id],
        )
      ).map((v) => ({ ...v, filters: JSON.parse(v.filters) }));
    }),
  );
}
async function createView({ request, run }) {
  const input = await body(request, schemas.View);
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'write');
      await assertModule(tx, a.workspace_id, 'views');
      const row = {
        id: id(),
        workspace_id: a.workspace_id,
        owner_id: a.id,
        name: input.name.trim(),
        filters: JSON.stringify(input.filters),
        shared: input.shared ? 1 : 0,
        created_at: now(),
      };
      await tx.exec(
        'INSERT INTO saved_views(id,workspace_id,owner_id,name,filters,shared,created_at) VALUES(?,?,?,?,?,?,?)',
        Object.values(row),
      );
      return { ...row, filters: input.filters };
    }),
    201,
  );
}
async function removeView({ path, run }) {
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'write');
      await assertModule(tx, a.workspace_id, 'views');
      const view = await tx.one('SELECT * FROM saved_views WHERE workspace_id=? AND id=?', [
        a.workspace_id,
        path.split('/').at(-1),
      ]);
      if (!view) throw missing('View');
      assert(
        view.owner_id === a.id || ['owner', 'admin'].includes(a.role),
        403,
        'FORBIDDEN',
        'Only the owner or administrator may remove this view',
      );
      await tx.exec('DELETE FROM saved_views WHERE id=?', [view.id]);
      return { ok: true };
    }),
  );
}
async function listNotifications({ run }) {
  return json(
    await run(true, async (tx, a) => {
      await assertModule(tx, a.workspace_id, 'notifications');
      return tx.all(
        'SELECT n.*,i.key,i.title FROM notifications n JOIN issues i ON i.id=n.issue_id WHERE n.workspace_id=? AND n.user_id=? ORDER BY n.created_at DESC LIMIT 200',
        [a.workspace_id, a.id],
      );
    }),
  );
}
async function markNotificationRead({ path, run }) {
  return json(
    await run(false, async (tx, a) => {
      await assertModule(tx, a.workspace_id, 'notifications');
      await tx.exec(
        'UPDATE notifications SET read_at=? WHERE workspace_id=? AND user_id=? AND id=?',
        [now(), a.workspace_id, a.id, path.split('/')[4]],
      );
      return { ok: true };
    }),
  );
}

export const planningRoutes = [
  { method: 'GET', path: '/api/v1/projects', handle: listProjects },
  { method: 'POST', path: '/api/v1/projects', handle: createProject },
  { method: 'PATCH', pattern: /^\/api\/v1\/projects\/[^/]+$/, handle: updateProject },
  { method: 'GET', path: '/api/v1/milestones', handle: listMilestones },
  { method: 'POST', path: '/api/v1/milestones', handle: createMilestone },
  { method: 'GET', path: '/api/v1/cycles', handle: listCycles },
  { method: 'PATCH', pattern: /^\/api\/v1\/cycles\/[^/]+$/, handle: updateCycle },
  { method: 'POST', path: '/api/v1/cycles', handle: createCycle },
  { method: 'GET', path: '/api/v1/views', handle: listViews },
  { method: 'POST', path: '/api/v1/views', handle: createView },
  { method: 'DELETE', pattern: /^\/api\/v1\/views\/[^/]+$/, handle: removeView },
  { method: 'GET', path: '/api/v1/notifications', handle: listNotifications },
  {
    method: 'POST',
    pattern: /^\/api\/v1\/notifications\/[^/]+\/read$/,
    handle: markNotificationRead,
  },
];
