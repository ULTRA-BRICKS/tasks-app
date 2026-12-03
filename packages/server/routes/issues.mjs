import { resolveLinearTaskReference } from '../modules/tickets/source-reference.mjs';
import { json, body } from '../http.mjs';
import { resolvePreCanonicalCode } from '../modules/linear-numbering/history.mjs';
import { createIdempotently } from '../core/idempotency.mjs';
import { assert, missing, conflict, requirePermission } from '../core/errors.mjs';
import { now } from '../core/crypto.mjs';
import { schemas, filters as filterSchema } from '../../contracts/schemas.mjs';
import { validate } from '../../contracts/validate.mjs';
import * as tickets from '../modules/tickets/service.mjs';
import { validateImagePlacement } from '../modules/attachments/image-placement.mjs';

async function listIssues({ url, run, signingKey }) {
  const filter = {};
  for (const [k, v] of url.searchParams) {
    if (['limit', 'cursor'].includes(k)) continue;
    filter[k] = ['archived', 'deleted'].includes(k)
      ? v === 'true'
        ? true
        : v === 'false'
          ? false
          : v
      : k === 'priority'
        ? Number(v)
        : v;
  }
  validate(filter, filterSchema);
  return json(
    await run(true, (tx, a) =>
      tickets.listIssues(tx, a, filter, {
        limit: Number(url.searchParams.get('limit') ?? 100),
        cursor: url.searchParams.get('cursor'),
        secret: signingKey,
      }),
    ),
  );
}
async function createIssue({ request, run, origin }) {
  const input = await body(request, schemas.IssueCreate);
  return json(
    await run(false, (tx, a) =>
      tickets.createIssue(tx, a, input, {
        idempotencyKey: request.headers.get('idempotency-key'),
        imageOrigin: origin,
      }),
    ),
    201,
  );
}
async function bulkUpdateIssues({ request, run, origin }) {
  const input = await body(request, schemas.IssueBulk);
  return json(
    await run(false, (tx, a) => tickets.bulkUpdate(tx, a, input.updates, { imageOrigin: origin })),
  );
}
async function linearTaskReference({ path, run }) {
  const [, , , , , organizationId, sourceId] = path.split('/');
  return json(
    await run(true, (tx, actor) => resolveLinearTaskReference(tx, actor, organizationId, sourceId)),
  );
}
async function preCanonicalIssue({ path, run }) {
  // Codes are ASCII; any percent-encoded segment is simply not a code, so it is never decoded.
  const code = path.split('/').at(-1);
  return json(await run(true, (tx, a) => resolvePreCanonicalCode(tx, a, code)));
}
async function issue({ request, path, method, run, origin }) {
  const key = decodeURIComponent(path.split('/').at(-1));
  if (method === 'GET') return json(await run(true, (tx, a) => tickets.issueDetails(tx, a, key)));
  else if (method === 'PATCH') {
    const input = await body(request, schemas.IssuePatch);
    return json(
      await run(false, (tx, a) => tickets.updateIssue(tx, a, key, input, { imageOrigin: origin })),
    );
  }
}
async function addComment({ request, path, run, origin }) {
  const input = await body(request, schemas.Comment);
  return json(
    await run(false, (tx, a) =>
      createIdempotently(
        tx,
        a,
        {
          key: request.headers.get('idempotency-key'),
          operation: 'comment:create',
          module: 'tickets',
          input: { issue: path.split('/')[4], ...input },
        },
        () => tickets.addComment(tx, a, path.split('/')[4], input.body, { imageOrigin: origin }),
      ),
    ),
    201,
  );
}
async function editComment({ request, path, run, origin }) {
  const input = await body(request, schemas.CommentPatch);
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'write');
      const c = await tx.one('SELECT * FROM comments WHERE workspace_id=? AND id=?', [
        a.workspace_id,
        path.split('/').at(-1),
      ]);
      if (!c) throw missing('Comment');
      assert(
        c.author_id === a.id || ['owner', 'admin'].includes(a.role),
        403,
        'FORBIDDEN',
        'Only the author or an administrator can edit a comment',
      );
      if (c.version !== input.version) conflict(c);
      const issue = await tickets.getIssue(tx, a, c.issue_id);
      await validateImagePlacement(tx, a, {
        issueId: issue.id,
        priorBody: c.body,
        body: input.body,
        origin,
      });
      await tx.exec('UPDATE comments SET body=?,version=version+1,updated_at=? WHERE id=?', [
        input.body,
        now(),
        c.id,
      ]);
      await tickets.recordActivity(tx, a, issue, 'edited comment', { comment_id: c.id });
      return { ...c, body: input.body, version: c.version + 1 };
    }),
  );
}
async function addRelation({ request, path, run }) {
  const input = await body(request, schemas.Relation);
  return json(
    await run(false, (tx, a) => tickets.addRelation(tx, a, path.split('/')[4], input)),
    201,
  );
}
async function removeRelation({ path, run }) {
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'write');
      const relation = await tx.one('SELECT * FROM relations WHERE workspace_id=? AND id=?', [
        a.workspace_id,
        path.split('/').at(-1),
      ]);
      if (!relation) throw missing('Relation');
      const issue = await tickets.getIssue(tx, a, relation.source_id);
      await tx.exec('DELETE FROM relations WHERE workspace_id=? AND id=?', [
        a.workspace_id,
        relation.id,
      ]);
      await tickets.recordActivity(tx, a, issue, 'unlinked', relation);
      return { ok: true };
    }),
  );
}
async function subscription({ path, method, run }) {
  return json(
    await run(false, async (tx, a) => {
      const issue = await tickets.getIssue(tx, a, path.split('/')[4]);
      if (method === 'POST')
        await tx.exec(
          'INSERT INTO subscriptions(workspace_id,issue_id,user_id) VALUES(?,?,?) ON CONFLICT(issue_id,user_id) DO NOTHING',
          [a.workspace_id, issue.id, a.id],
        );
      else
        await tx.exec(
          'DELETE FROM subscriptions WHERE workspace_id=? AND issue_id=? AND user_id=?',
          [a.workspace_id, issue.id, a.id],
        );
      return { subscribed: method === 'POST' };
    }),
  );
}

export const issuesRoutes = [
  { method: 'GET', path: '/api/v1/issues', handle: listIssues },
  { method: 'POST', path: '/api/v1/issues', handle: createIssue },
  { method: 'PATCH', path: '/api/v1/issues/bulk', handle: bulkUpdateIssues },
  {
    method: 'GET',
    pattern: /^\/api\/v1\/task-references\/linear\/[^/]+\/[^/]+$/,
    handle: linearTaskReference,
  },
  {
    method: 'GET',
    pattern: /^\/api\/v1\/issues\/pre-canonical\/[^/]+$/,
    handle: preCanonicalIssue,
  },
  { pattern: /^\/api\/v1\/issues\/[^/]+$/, handle: issue },
  { method: 'POST', pattern: /^\/api\/v1\/issues\/[^/]+\/comments$/, handle: addComment },
  { method: 'PATCH', pattern: /^\/api\/v1\/comments\/[^/]+$/, handle: editComment },
  { method: 'POST', pattern: /^\/api\/v1\/issues\/[^/]+\/relations$/, handle: addRelation },
  { method: 'DELETE', pattern: /^\/api\/v1\/relations\/[^/]+$/, handle: removeRelation },
  {
    method: ['POST', 'DELETE'],
    pattern: /^\/api\/v1\/issues\/[^/]+\/subscription$/,
    handle: subscription,
  },
];
