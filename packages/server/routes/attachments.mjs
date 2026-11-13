import { json, rawBody, body } from '../http.mjs';
import { assert, missing, requirePermission } from '../core/errors.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import * as files from '../modules/attachments/service.mjs';

async function reserveAttachment({ request, path, run, env }) {
  const input = await body(request, schemas.Attachment);
  return json(
    await run(false, (tx, a) => files.reserveAttachment(tx, a, path.split('/')[4], input, env)),
    201,
  );
}
async function uploadAttachment({ request, path, run, store }) {
  const bytes = await rawBody(request, files.MAX_UPLOAD);
  return json(
    await run(false, (tx, a) => files.uploadAttachment(tx, a, path.split('/')[4], bytes, store())),
    201,
  );
}
async function downloadAttachment({ path, run, store }) {
  const authorized = await run(true, (tx, a) => files.authorizeDownload(tx, a, path.split('/')[4]));
  const result = await files.downloadAttachment(authorized, store());
  return result.url
    ? new Response(null, { status: 303, headers: { location: result.url } })
    : new Response(result.bytes, {
        headers: {
          'content-type': result.mime,
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        },
      });
}
async function removeAttachment({ path, run }) {
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'write');
      const file = await tx.one('SELECT * FROM attachments WHERE workspace_id=? AND id=?', [
        a.workspace_id,
        path.split('/').at(-1),
      ]);
      if (!file) throw missing('Attachment');
      assert(
        file.owner_id === a.id || ['owner', 'admin'].includes(a.role),
        403,
        'FORBIDDEN',
        'Only the uploader or administrator can remove this attachment',
      );
      await tx.exec("UPDATE attachments SET status='rejected' WHERE id=?", [file.id]);
      return { ok: true, object_retained_for_cleanup: true };
    }),
  );
}

export const attachmentsRoutes = [
  { method: 'POST', pattern: /^\/api\/v1\/issues\/[^/]+\/attachments$/, handle: reserveAttachment },
  { method: 'PUT', pattern: /^\/api\/v1\/attachments\/[^/]+\/content$/, handle: uploadAttachment },
  {
    method: 'GET',
    pattern: /^\/api\/v1\/attachments\/[^/]+\/content$/,
    handle: downloadAttachment,
  },
  { method: 'DELETE', pattern: /^\/api\/v1\/attachments\/[^/]+$/, handle: removeAttachment },
];
