import { assert, requirePermission } from '../../core/errors.mjs';
import { canonical, digest, uuid } from '../../../imports/linear-source.mjs';
import { now } from '../../core/crypto.mjs';
import {
  readSyncConfig,
  enqueueSyncJob,
  assertJobFence,
  finishSyncJob,
  readEntityState,
  writeEntityState,
} from './store.mjs';
import { loadNative, sourceMapping } from './context.mjs';
import {
  readSourceEntity,
  verifySourceOrganization,
  requestLinear,
  SOURCE_MODELS,
  SourceError,
} from './client.mjs';
import {
  createMigrationNotice,
  migrationNoticeOrigin,
  MIGRATION_NOTICE_LINK_FORMAT,
} from './migration-notice.mjs';
import { markdownEquivalent } from '../linear-import/source-contract.mjs';
import { parseMarkdown } from '../../../generated/server-markdown.mjs';

const protectedNoticeNodes = new Set(['image', 'imageReference', 'html']);
const mediaExtension =
  /\.(?:pdf|docx?|xlsx?|pptx?|zip|tar|gz|png|jpe?g|gif|webp|avif|svg|mp4|mov|webm|mp3|wav|ogg)$/i;
function knownNoticeMediaUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value, 'https://notice.invalid');
    return (
      url.hostname === 'uploads.linear.app' ||
      url.hostname.endsWith('.uploads.linear.app') ||
      ['file:', 'data:', 'blob:', 'attachment:'].includes(url.protocol) ||
      /^\/api\/(?:v1\/)?(?:attachments|files)\//i.test(url.pathname) ||
      mediaExtension.test(decodeURIComponent(url.pathname))
    );
  } catch {
    // A malformed URL cannot be proved safe for a whole-body rewrite.
    return true;
  }
}
function protectedNoticeContent(node) {
  return (
    protectedNoticeNodes.has(node.type) ||
    knownNoticeMediaUrl(node.url) ||
    (node.children ?? []).some(protectedNoticeContent)
  );
}
function assertNoticeBodyWriteSafe(body) {
  assert(
    !/\buploads\.linear\.app\b/i.test(body) && !protectedNoticeContent(parseMarkdown(body)),
    409,
    'NOTICE_RICH_CONTENT_REQUIRES_OPERATOR',
    'Known file, media or opaque content requires reviewed rich maintenance before a notice write',
  );
}

export async function planMigrationNotices(tx, actor, env, input = {}) {
  requirePermission(actor, 'admin');
  const config = await readSyncConfig(tx, env);
  assert(config.workspaceId === actor.workspace_id, 403, 'SYNC_WORKSPACE', 'Workspace mismatch');
  const limit = input.limit ?? 25,
    cursor = input.cursor ?? null;
  assert(
    Number.isInteger(limit) && limit >= 1 && limit <= 50 && (!cursor || uuid(cursor)),
    422,
    'INVALID_NOTICE_PAGE',
    'Invalid migration-notice page',
  );
  assert(
    !input.apply || uuid(input.passId),
    422,
    'NOTICE_PASS_REQUIRED',
    'A stable pass UUID is required for applying a resumable backfill',
  );
  const rows = await tx.all(
    "SELECT m.source_id,m.target_id,i.key,i.deleted_at,t.source_id AS source_team_id FROM linear_source_map m JOIN issues i ON i.workspace_id=m.workspace_id AND i.id=m.target_id JOIN linear_source_map t ON t.workspace_id=i.workspace_id AND t.source_workspace_id=m.source_workspace_id AND t.collection='teams' AND t.target_id=i.team_id WHERE m.workspace_id=? AND m.source_workspace_id=? AND m.collection='issues'" +
      (cursor ? ' AND m.source_id>?' : '') +
      ' ORDER BY m.source_id LIMIT ?',
    [actor.workspace_id, config.organizationId, ...(cursor ? [cursor] : []), limit + 1],
  );
  const page = rows.slice(0, limit),
    planned = [],
    skipped = [];
  if (input.apply) {
    await tx.exec(
      "INSERT INTO module_settings(workspace_id,module,enabled,config) VALUES(?,'linear-migration-notices',1,?) ON CONFLICT(workspace_id,module) DO UPDATE SET enabled=1,config=excluded.config",
      [
        actor.workspace_id,
        canonical({ enabled: true, startedBy: actor.id, startedAt: now(), passId: input.passId }),
      ],
    );
  }
  for (const row of page) {
    if (
      row.deleted_at ||
      row.key.startsWith('PENDING-') ||
      (config.teamIds?.length && !config.teamIds.includes(row.source_team_id))
    ) {
      skipped.push({
        sourceId: row.source_id,
        reason: row.deleted_at
          ? 'native-deleted'
          : row.key.startsWith('PENDING-')
            ? 'awaiting-code'
            : 'outside-team-scope',
      });
      continue;
    }
    // `code` remains the existing native-code alias for response compatibility.
    // The source signing code is read and verified only when the job executes.
    const item = {
      sourceId: row.source_id,
      targetId: row.target_id,
      nativeCode: row.key,
      code: row.key,
    };
    if (input.apply) {
      const job = await enqueueSyncJob(
        tx,
        actor.workspace_id,
        {
          kind: 'entity',
          collection: 'issues',
          sourceId: row.source_id,
          targetId: row.target_id,
          action: 'migration-notice',
          noticeMode: 'explicit',
          side: 'source',
        },
        'migration-notice:' + input.passId + ':' + row.source_id,
      );
      item.jobId = job.id;
    }
    planned.push(item);
  }
  return {
    applied: Boolean(input.apply),
    planned,
    skipped,
    nextCursor: rows.length > limit ? page.at(-1).source_id : null,
    complete: rows.length <= limit,
  };
}

const NOTICE_IDENTITY_FIELDS = ['appOrigin', 'organizationId', 'sourceId', 'targetId'];
const sameNoticeIdentity = (notice, identity) =>
  notice && NOTICE_IDENTITY_FIELDS.every((field) => notice[field] === identity[field]);
const isCanonicalNotice = (notice, identity) =>
  sameNoticeIdentity(notice, identity) &&
  notice.code === identity.code &&
  notice.linkFormat === MIGRATION_NOTICE_LINK_FORMAT;

const provenNotApplied = (proof) =>
  (proof?.code === 'SOURCE_RATE_LIMITED' && proof.requestOutcome === 'rejected') ||
  (proof?.code === 'SYNC_TIME_BUDGET' && proof.requestOutcome === 'not-sent');
function retryPermission(pendingWrite) {
  const rejection = pendingWrite?.writeRejection;
  const retryAt = provenNotApplied(rejection) ? Date.parse(rejection.retryAt) : NaN;
  const safeToRetry = Number.isFinite(retryAt);
  if (safeToRetry && retryAt > Date.now())
    throw new SourceError(rejection.code, Math.ceil((retryAt - Date.now()) / 1000));
  return safeToRetry;
}
async function prepareNativeNotice(db, job) {
  return db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    const mapping = await sourceMapping(tx, job.config, 'issues', job.data.sourceId);
    assert(
      mapping,
      409,
      'SYNC_REFERENCE_PENDING',
      'Only a confirmed source mapping can be marked migrated',
    );
    assert(
      !job.data.targetId || mapping.target_id === job.data.targetId,
      409,
      'SYNC_IDENTITY_CONFLICT',
      'Migration target changed',
    );
    const native = await loadNative(tx, job.config, 'issues', mapping.target_id);
    assert(
      native && !native.deleted_at && !native.key.startsWith('PENDING-'),
      409,
      'NOTICE_TARGET_UNAVAILABLE',
      'Migration target is not ready',
    );
    return {
      native,
      fingerprint: digest(native),
      noticeState: await readEntityState(
        tx,
        job.workspace_id,
        'migration-notice',
        job.data.sourceId,
      ),
    };
  });
}
async function unchangedNoticeTarget(tx, job, prepared) {
  const mapping = await sourceMapping(tx, job.config, 'issues', job.data.sourceId);
  assert(
    mapping?.target_id === prepared.native.id,
    409,
    'SYNC_IDENTITY_CONFLICT',
    'Migration target changed',
  );
  const current = await loadNative(tx, job.config, 'issues', prepared.native.id);
  assert(
    current && !current.deleted_at,
    409,
    'NOTICE_TARGET_UNAVAILABLE',
    'Migration target is unavailable; preserve any write evidence',
  );
  assert(
    digest(current) === prepared.fingerprint,
    409,
    'VERSION_CONFLICT',
    'Task changed while placing its notice',
  );
  return current;
}
// A notice changes only its own source header. Unlike ordinary field reconciliation,
// its immutable mapping may join independently assigned source and native codes.
// Keep this verifier private to the explicit notice-only job, with a full native CAS.
function noticeOnlyVerifier(db, job, prepared) {
  return async (entries) =>
    db.transaction(
      async (tx) => {
        await assertJobFence(tx, job);
        await unchangedNoticeTarget(tx, job, prepared);
        assert(
          entries.length === 1 &&
            entries.every(
              ({ record, notice }) =>
                record.id === job.data.sourceId &&
                notice.organizationId === job.config.organizationId &&
                notice.sourceId === job.data.sourceId &&
                notice.targetId === prepared.native.id,
            ),
          409,
          'SYNC_MIGRATION_NOTICE_INVALID',
          'Migration notice does not match the active task mapping',
        );
      },
      { readOnly: true },
    );
}
async function readNoticeSource(env, job, options, prepared, appOrigin) {
  const source = await readSourceEntity(env, 'issues', job.data.sourceId, options);
  assert(
    source,
    409,
    'NOTICE_SOURCE_UNAVAILABLE',
    'Source task is unavailable; no migration notice written',
  );
  assert(
    !job.config.teamIds?.length || job.config.teamIds.includes(source.team?.id),
    403,
    'SYNC_SCOPE_UNAVAILABLE',
    'Source task is outside configured teams',
  );
  assert(
    job.data.noticeMode === 'explicit' || source.identifier === prepared.native.key,
    409,
    'NOTICE_CODE_MISMATCH',
    'Automatic and legacy notice jobs require matching source and native codes',
  );
  const identity = {
    appOrigin,
    organizationId: job.config.organizationId,
    sourceId: source.id,
    targetId: prepared.native.id,
    code: source.identifier,
  };
  const existing = source._migrationNotice;
  if (existing)
    assert(
      existing.organizationId === identity.organizationId &&
        existing.targetId === identity.targetId,
      409,
      'SYNC_IDENTITY_CONFLICT',
      'Existing notice points to a different task',
    );
  return { source, identity, existing };
}
function recoverPendingNotice(pendingWrite, identity, source, existing, safeToRetry) {
  let written = false,
    writeRequired = !existing || existing.code !== identity.code;
  if (!pendingWrite) return { written, writeRequired };
  const before = pendingWrite.attemptBefore ?? pendingWrite.sourceBefore;
  assert(
    sameNoticeIdentity(pendingWrite.identity, identity) &&
      typeof before?.description === 'string' &&
      before.code === pendingWrite.identity.code,
    409,
    'NOTICE_PENDING_IDENTITY_CHANGED',
    'Pending notice identity changed; preserve the existing intent for reconciliation',
  );
  if (
    (isCanonicalNotice(existing, pendingWrite.identity) || isCanonicalNotice(existing, identity)) &&
    markdownEquivalent(source.description ?? '', before.description)
  ) {
    // A rejected or unsent attempt did not perform a write. An independently
    // observed canonical notice resolves it without claiming another mutation.
    written = !safeToRetry;
    // Resolve the original signed tuple before refreshing its mutable code.
    writeRequired = existing.code !== identity.code;
  } else {
    // Only a proven rejection or an unsent mutation permits another attempt.
    // Unknown results and contradictory readbacks keep their durable intent.
    assert(
      safeToRetry,
      409,
      'NOTICE_WRITE_OUTCOME_UNKNOWN',
      'Pending notice write has no confirmed outcome; do not send another mutation',
    );
    assert(
      pendingWrite.identity.appOrigin === identity.appOrigin,
      409,
      'NOTICE_READBACK_MISMATCH',
      'Pending notice origin changed; preserve its intent for reconciliation',
    );
    // Proven nonapplication permits a fresh plan, never replay of the old body.
    // The write path re-reads this source and rechecks the native fingerprint
    // and protected media before recording a new attempt. An already-current
    // notice needs no write, even when its business body changed independently.
  }
  return { written, writeRequired };
}
async function prepareNoticeMutation(env, job, options, source, identity, pendingWrite) {
  const before = source.description ?? '';
  const existing = source._migrationNotice;
  const checked = await readSourceEntity(env, 'issues', source.id, options);
  if (
    !checked ||
    checked.updatedAt !== source.updatedAt ||
    checked.identifier !== source.identifier ||
    checked.team?.id !== source.team?.id ||
    checked.description !== source.description ||
    canonical(checked._migrationNotice ?? null) !== canonical(existing ?? null)
  )
    throw new SourceError('SOURCE_CHANGED_BEFORE_WRITE', 2);
  // Markdown writes cannot prove preservation of native media/opaque attributes.
  // Canonical readback never enters this write path, and a refusal keeps older intents.
  assertNoticeBodyWriteSafe(before);
  // Pure construction must succeed before a durable writing intent exists.
  const description = createMigrationNotice(before, {
    ...identity,
    secret: env.LINEAR_WEBHOOK_SECRET,
  });
  const currentBefore = {
    description: before,
    updatedAt: source.updatedAt,
    code: source.identifier,
    notice: existing ?? null,
  };
  const intent = {
    sourceId: source.id,
    targetId: identity.targetId,
    phase: 'writing',
    sourceBefore: pendingWrite?.sourceBefore ?? currentBefore,
    // Preserve the original evidence while binding every later attempt to its
    // own freshly checked body, source version, code and notice.
    ...(pendingWrite ? { attemptBefore: currentBefore } : {}),
    identity,
    at: now(),
  };
  return { businessBody: before, description, intent };
}
async function recordNoticeIntent(db, job, prepared, source, intent) {
  return db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    await unchangedNoticeTarget(tx, job, prepared);
    // Clear an earlier rejection before sending the new request, so an
    // ambiguous response cannot inherit permission to retry an old rejection.
    await writeEntityState(tx, job.workspace_id, 'migration-notice', source.id, intent);
  });
}
async function recordProvenRejection(db, job, source, intent, error) {
  if (!(error instanceof SourceError) || !provenNotApplied(error)) return;
  const retryAfterSeconds = Number.isFinite(error.retryAfterSeconds)
    ? Math.max(0, error.retryAfterSeconds)
    : 30;
  await db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    const current = await readEntityState(tx, job.workspace_id, 'migration-notice', source.id);
    assert(
      digest(current) === digest(intent),
      409,
      'VERSION_CONFLICT',
      'Notice intent changed before recording its rejection',
    );
    await writeEntityState(tx, job.workspace_id, 'migration-notice', source.id, {
      ...intent,
      writeRejection: {
        code: error.code,
        requestOutcome: error.requestOutcome,
        ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}),
        retryAt: new Date(Date.now() + retryAfterSeconds * 1000).toISOString(),
      },
    });
  });
}
async function writeNoticeMutation(
  db,
  env,
  job,
  options,
  prepared,
  source,
  identity,
  pendingWrite,
) {
  const { businessBody, description, intent } = await prepareNoticeMutation(
    env,
    job,
    options,
    source,
    identity,
    pendingWrite,
  );
  await recordNoticeIntent(db, job, prepared, source, intent);
  let update;
  try {
    update = await requestLinear(
      env,
      `mutation MigrationNoticeWrite($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success issue{${SOURCE_MODELS.issues.fields}}}}`,
      { id: source.id, input: { description } },
      options,
    );
  } catch (error) {
    await recordProvenRejection(db, job, source, intent, error);
    throw error;
  }
  assert(
    update.issueUpdate?.success && update.issueUpdate.issue?.id === source.id,
    502,
    'SOURCE_WRITE_UNCONFIRMED',
    'Migration notice was not confirmed',
  );
  const observed = await readSourceEntity(env, 'issues', source.id, options);
  assert(
    observed?.identifier === identity.code &&
      observed.team?.id === source.team?.id &&
      isCanonicalNotice(observed._migrationNotice, identity) &&
      markdownEquivalent(observed.description ?? '', businessBody),
    409,
    'NOTICE_READBACK_MISMATCH',
    'Notice verification did not preserve the source body',
  );
  return observed;
}
async function completeNotice(
  db,
  job,
  prepared,
  source,
  identity,
  observed,
  pendingWrite,
  written,
) {
  // Origin-only upgrades of existing rich source descriptions use the guarded
  // AST migration. An unchanged signed block is valid, but is not proof that
  // its links have moved to the canonical origin and source-identity format.
  const observedNotice = observed._migrationNotice;
  const canonicalNotice = isCanonicalNotice(observedNotice, identity);
  const receipt = {
    marked: true,
    code: identity.code,
    nativeCode: prepared.native.key,
    written,
    canonical: canonicalNotice,
    noticeOrigin: observedNotice.appOrigin,
    noticeLinkFormat: observedNotice.linkFormat,
  };
  await db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    await unchangedNoticeTarget(tx, job, prepared);
    await writeEntityState(tx, job.workspace_id, 'migration-notice', source.id, {
      sourceId: source.id,
      targetId: identity.targetId,
      phase: canonicalNotice ? 'verified' : 'legacy-verified',
      canonical: canonicalNotice,
      identity: observedNotice,
      sourceBefore: pendingWrite?.sourceBefore ?? {
        description: source.description ?? '',
        updatedAt: source.updatedAt,
        code: source.identifier,
      },
      sourceBodyHash: digest(observed.description ?? ''),
      sourceUpdatedAt: observed.updatedAt,
      verifiedAt: now(),
    });
    await finishSyncJob(tx, job, receipt);
  });
  return receipt;
}
export async function applyMigrationNotice(db, env, job, options = {}) {
  assert(
    job.data.action === 'migration-notice' && job.data.collection === 'issues',
    422,
    'INVALID_NOTICE_JOB',
    'Unexpected migration-notice operation',
  );
  assert(
    job.data.noticeMode === undefined || ['automatic', 'explicit'].includes(job.data.noticeMode),
    422,
    'INVALID_NOTICE_MODE',
    'Unknown migration-notice mode',
  );
  const appOrigin = migrationNoticeOrigin(env.APP_URL);
  const prepared = await prepareNativeNotice(db, job);
  options = {
    ...options,
    verifyMigrationNotices: noticeOnlyVerifier(db, job, prepared),
  };
  const pendingWrite = prepared.noticeState?.phase === 'writing' ? prepared.noticeState : null;
  const safeToRetry = retryPermission(pendingWrite);
  await verifySourceOrganization(env, job.config.organizationId, options);
  const { source, identity, existing } = await readNoticeSource(
    env,
    job,
    options,
    prepared,
    appOrigin,
  );
  let { written, writeRequired } = recoverPendingNotice(
    pendingWrite,
    identity,
    source,
    existing,
    safeToRetry,
  );
  let observed = source;
  if (writeRequired) {
    observed = await writeNoticeMutation(
      db,
      env,
      job,
      options,
      prepared,
      source,
      identity,
      pendingWrite,
    );
    written = true;
  }
  return completeNotice(db, job, prepared, source, identity, observed, pendingWrite, written);
}
