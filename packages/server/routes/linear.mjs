import { readRetainedFile } from '../modules/attachments/retained-file.mjs';
import { originMaintenance } from '../modules/linear-origin/service.mjs';
import { json, rawBody, body } from '../http.mjs';
import { planMigrationNotices } from '../modules/linear-live/notice-backfill.mjs';
import { numberingGraphPage } from '../modules/linear-numbering/graph-page.mjs';
import { canonicalNumbering } from '../modules/linear-numbering/service.mjs';
import { configureSync, readSyncConfig, readSyncStatus } from '../modules/linear-live/store.mjs';
import {
  verifySourceWebhook,
  receiveSourceWebhook,
  readWebhookBytes,
} from '../modules/linear-live/webhook.mjs';
import { verifySourceOrganization } from '../modules/linear-live/client.mjs';
import { startReconciliation } from '../modules/linear-live/scans.mjs';
import { retrySyncJobs } from '../modules/linear-live/retry.mjs';
import { appendLinearRecords } from '../modules/linear-import/append.mjs';
import { bindLinearSources } from '../modules/linear-import/bind.mjs';
import { assert, missing, requirePermission } from '../core/errors.mjs';
import { constantEqual } from '../core/crypto.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import * as importFiles from '../modules/linear-import/files.mjs';
import * as linearImport from '../modules/linear-import/service.mjs';
import * as files from '../modules/attachments/service.mjs';
import { getIssue } from '../modules/tickets/service.mjs';
import { importedIssueImages } from '../modules/imported-history/image-files.mjs';

async function linearWebhook({ request, db, env }) {
  const raw = await readWebhookBytes(request);
  const event = verifySourceWebhook(request.headers, raw, env);
  const received = await db.transaction((tx) => receiveSourceWebhook(tx, event, env));
  assert(
    !received.mismatch,
    409,
    'WEBHOOK_REPLAY_MISMATCH',
    'Delivery ID was reused with different contents',
  );
  return json(received);
}
async function migrationNotices({ request, run, env }) {
  const input = await body(request, schemas.LinearNoticeBackfill);
  return json(await run(!input.apply, (tx, a) => planMigrationNotices(tx, a, env, input)));
}
async function syncStatus({ run, env }) {
  return json(await run(true, (tx, a) => readSyncStatus(tx, a, env)));
}
async function configureLinearSync({ request, run, env }) {
  const input = await body(request, schemas.LinearSyncConfig);
  await run(true, async (tx, a) => {
    requirePermission(a, 'admin');
    assert(
      a.workspace_id === env.LINEAR_SYNC_WORKSPACE_ID,
      403,
      'SYNC_WORKSPACE',
      'Workspace is not configured',
    );
  });
  await verifySourceOrganization(env, input.organizationId, { deadline: Date.now() + 10000 });
  return json(await run(false, (tx, a) => configureSync(tx, a, input, env)));
}
async function retryLinearSync({ request, run, env }) {
  const input = await body(request, schemas.LinearSyncRetry);
  return json(await run(false, (tx, a) => retrySyncJobs(tx, a, env, input)));
}
async function reconcileLinearSync({ run, env }) {
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'admin');
      const config = await readSyncConfig(tx, env);
      assert(config.workspaceId === a.workspace_id, 403, 'SYNC_WORKSPACE', 'Workspace mismatch');
      return { jobs: await startReconciliation(tx, config) };
    }),
  );
}
async function cronLinearSync({ bearer, db, env }) {
  assert(
    env.CRON_SECRET && constantEqual(bearer ?? '', env.CRON_SECRET),
    401,
    'UNAUTHORIZED',
    'Cron authorization required',
  );
  return json(
    await db.transaction(async (tx) => {
      const config = await readSyncConfig(tx, env);
      return { jobs: await startReconciliation(tx, config) };
    }),
  );
}
async function numberingGraph({ url, run }) {
  return json(
    await run(true, (tx, a) =>
      numberingGraphPage(tx, a, {
        section: url.searchParams.get('section'),
        cursor: url.searchParams.get('cursor'),
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 100,
      }),
    ),
  );
}
async function maintainLinearOrigin({ request, run, env }) {
  const input = await body(request, schemas.OriginMaintenance);
  return json(await run(!input.plan_hash, (tx, a) => originMaintenance(tx, a, input, env)));
}
async function canonicalNumberingRoute({ request, run, origin }) {
  const input = await body(request, schemas.LinearNumbering);
  return json(
    await run(!input.plan_hash, (tx, a) => canonicalNumbering(tx, a, input, { appOrigin: origin })),
  );
}
async function bindSources({ request, run }) {
  const input = await body(request, schemas.LinearBind);
  return json(await run(!input.plan_hash, (tx, a) => bindLinearSources(tx, a, input)));
}
async function appendRecords({ request, run }) {
  const input = await body(request, schemas.LinearAppend);
  return json(await run(!input.plan_hash, (tx, a) => appendLinearRecords(tx, a, input)));
}
async function linearImportRun({ request, path, method, run }) {
  const key = path.split('/')[5],
    action = path.split('/')[6];
  if (!key && method === 'POST') {
    const input = await body(request, schemas.LinearImportCreate);
    return json(await run(false, (tx, a) => linearImport.createImport(tx, a, input.manifest)), 201);
  } else if (key && !action && method === 'GET')
    return json(await run(true, (tx, a) => linearImport.importStatus(tx, a, key)));
  else if (key && method === 'POST' && action === 'records') {
    const input = await body(request, schemas.LinearImportBatch);
    return json(
      await run(
        false,
        (tx, a) => linearImport.stageRecords(tx, a, key, input.collection, input.records),
        key,
      ),
    );
  } else if (key && method === 'POST' && action === 'plan')
    return json(await run(false, (tx, a) => linearImport.planImport(tx, a, key), key));
  else if (key && method === 'POST' && action === 'apply') {
    const input = await body(request, schemas.LinearImportApply);
    return json(
      await run(
        false,
        (tx, a) =>
          linearImport.applyImport(tx, a, key, input.plan_hash, {
            acceptMissing: input.accept_missing_source_files === true,
          }),
        key,
      ),
    );
  } else throw missing('Route');
}
async function importFile({ request, path, method, run, db, store }) {
  const runId = path.split('/')[5],
    fileId = path.split('/')[7],
    action = path.split('/')[8];
  if (method === 'PUT' && action === 'content') {
    const actor = await run(true, async (tx, a) => {
      requirePermission(a, 'admin');
      await linearImport.getImport(tx, a, runId);
      return a;
    });
    const bytes = await rawBody(request, files.MAX_UPLOAD);
    return json(
      await importFiles.uploadImportFile(db, store(), actor, runId, fileId, bytes, {
        sha256: request.headers.get('x-file-sha256'),
        mime: request.headers.get('content-type') ?? 'application/octet-stream',
        filename: request.headers.get('x-file-name') ?? 'source-file.bin',
      }),
    );
  } else if (method === 'POST' && action === 'unavailable') {
    const input = await body(request, schemas.LinearFileUnavailable);
    return json(
      await run(false, (tx, a) =>
        importFiles.markUnavailable(tx, a, runId, fileId, input.source_status),
      ),
    );
  } else throw missing('Route');
}
async function importedFileContent({ path, run, store }) {
  const file = await run(true, (tx, a) => importFiles.getImportedFile(tx, a, path.split('/')[4]));
  const bytes = await readRetainedFile(file, store());
  return new Response(bytes, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename ?? 'source-file.bin')}`,
      'content-security-policy': "sandbox; default-src 'none'",
    },
  });
}
// This preview route is intentionally task-scoped. The original download endpoint stays
// attachment-only for arbitrary imported files, including SVG/HTML and unavailable sources.
async function importedIssueImage({ path, run, store }) {
  const [, , , , issueId, , fileId] = path.split('/');
  const file = await run(true, async (tx, actor) => {
    const issue = await getIssue(tx, actor, issueId);
    const images = await importedIssueImages(tx, actor, issue);
    if (!images.some((image) => image.id === fileId)) throw missing('Task image');
    return importFiles.getImportedFile(tx, actor, fileId);
  });
  const bytes = await readRetainedFile(file, store());
  files.inspectFile(bytes, file.mime);
  return new Response(bytes, {
    headers: {
      'content-type': file.mime,
      'content-disposition': 'inline',
      'content-security-policy': "sandbox; default-src 'none'",
      'cache-control': 'private, no-store',
    },
  });
}
async function importedSource({ path, run }) {
  return json(
    await run(true, (tx, a) =>
      linearImport.sourceRecord(tx, a, path.split('/')[4], path.split('/')[5]),
    ),
  );
}

export const linearRoutes = [
  {
    method: 'GET',
    pattern: /^\/api\/v1\/issues\/[^/]+\/imported-files\/[^/]+\/image$/,
    handle: importedIssueImage,
  },
  { method: 'POST', path: '/api/webhooks/linear', handle: linearWebhook },
  { method: 'POST', path: '/api/v1/sync/linear/migration-notices', handle: migrationNotices },
  { method: 'GET', path: '/api/v1/sync/linear/status', handle: syncStatus },
  { method: 'POST', path: '/api/v1/sync/linear/configure', handle: configureLinearSync },
  { method: 'POST', path: '/api/v1/sync/linear/retry', handle: retryLinearSync },
  { method: 'POST', path: '/api/v1/sync/linear/reconcile', handle: reconcileLinearSync },
  { method: 'GET', path: '/api/internal/linear-sync', handle: cronLinearSync },
  { method: 'GET', path: '/api/v1/sync/linear/numbering/graph', handle: numberingGraph },
  {
    method: 'POST',
    path: '/api/v1/sync/linear/origin-maintenance',
    handle: maintainLinearOrigin,
  },
  { method: 'POST', path: '/api/v1/sync/linear/numbering', handle: canonicalNumberingRoute },
  { method: 'POST', path: '/api/v1/imports/linear/bind', handle: bindSources },
  { method: 'POST', path: '/api/v1/imports/linear/append', handle: appendRecords },
  {
    pattern: /^\/api\/v1\/imports\/linear(?:\/[^/]+(?:\/(?:records|plan|apply))?)?$/,
    handle: linearImportRun,
  },
  {
    pattern: /^\/api\/v1\/imports\/linear\/[^/]+\/files\/[^/]+\/(content|unavailable)$/,
    handle: importFile,
  },
  {
    method: 'GET',
    pattern: /^\/api\/v1\/imported-files\/[^/]+\/content$/,
    handle: importedFileContent,
  },
  { method: 'GET', pattern: /^\/api\/v1\/imported-source\/[^/]+\/[^/]+$/, handle: importedSource },
];
