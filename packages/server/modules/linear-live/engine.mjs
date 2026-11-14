import { mappedNoticeVerifier } from './migration-notice.mjs';
import { applyMigrationNotice } from './notice-backfill.mjs';
import { ensureIssueLabels } from './provision-labels.mjs';
import { sourceInScope, nativeInScope } from './scope.mjs';
import { exportNativeIssue, exportNativeComment } from './export.mjs';
import { exportNativeMetadata } from './export-metadata.mjs';
import { AppError, assert } from '../../core/errors.mjs';
import { digest, uuid } from '../../../imports/linear-source.mjs';
import {
  requestLinear,
  readSourceEntity,
  verifySourceOrganization,
  SOURCE_MODELS,
  SourceError,
} from './client.mjs';
import {
  claimSyncJob,
  assertJobFence,
  finishSyncJob,
  enqueueSyncJob,
  failSyncJob,
  readEntityState,
  writeEntityState,
} from './store.mjs';
import {
  contextFor,
  sourceMapping,
  loadNative,
  normalizedNative,
  referenceResolver,
} from './context.mjs';
import { sourceReferences, normalizedSource } from './model.mjs';
import { applyNativePatch, createNativeSource, assignLinearCode } from './domain.mjs';
const EXPORTERS = Object.freeze({
  issues: exportNativeIssue,
  comments: exportNativeComment,
  projects: exportNativeMetadata,
  documents: exportNativeMetadata,
  initiatives: exportNativeMetadata,
  issueLabels: exportNativeMetadata,
  workflowStates: exportNativeMetadata,
  cycles: exportNativeMetadata,
  projectMilestones: exportNativeMetadata,
});
export const NATIVE_EXPORT_COLLECTIONS = Object.freeze(Object.keys(EXPORTERS));
const ISSUE_REFS = {
  team_id: ['teamId', 'teams'],
  status_id: ['stateId', 'workflowStates'],
  assignee_id: ['assigneeId', 'users'],
  project_id: ['projectId', 'projects'],
  cycle_id: ['cycleId', 'cycles'],
  milestone_id: ['projectMilestoneId', 'projectMilestones'],
  parent_id: ['parentId', 'issues'],
};
const SOURCE_SIMPLE_FIELDS = {
  issues: {
    title: 'title',
    description: 'description',
    priority: 'priority',
    estimate: 'estimate',
    due_date: 'dueDate',
  },
  comments: { body: 'body' },
  projects: {
    name: 'name',
    description: 'content',
    health: 'health',
    start_date: 'startDate',
    target_date: 'targetDate',
  },
  documents: { title: 'title', body: 'content' },
  initiatives: {
    name: 'name',
    description: 'content',
    target_date: 'targetDate',
    status: 'status',
  },
  issueLabels: { name: 'name', color: 'color' },
  teams: { name: 'name' },
  workflowStates: { name: 'name', color: 'color', position: 'position' },
  projectMilestones: { name: 'name', target_date: 'targetDate', position: 'sortOrder' },
  cycles: { name: 'name', start_date: 'startsAt', end_date: 'endsAt' },
};
const SOURCE_REFERENCE_FIELDS = {
  projects: { lead_id: ['leadId', 'users'] },
  documents: {
    project_id: ['projectId', 'projects'],
    initiative_id: ['initiativeId', 'initiatives'],
  },
  initiatives: { owner_id: ['ownerId', 'users'] },
};
function sourceFieldPatch(collection, field, value, resolver, { teamId } = {}) {
  const output = {},
    simple = SOURCE_SIMPLE_FIELDS[collection] ?? {};
  const referenceFields = SOURCE_REFERENCE_FIELDS;
  if (collection === 'initiatives' && field === 'status') {
    const statuses = {
      planned: 'Planned',
      active: 'Active',
      completed: 'Completed',
      canceled: 'Canceled',
    };
    assert(
      Object.hasOwn(statuses, value),
      422,
      'SYNC_STATUS_INVALID',
      'Unknown native initiative status',
    );
    output.status = statuses[value];
  } else if (collection === 'projects' && field === 'team_ids')
    output.teamIds = value.map((id) => resolver.reverse('teams', id));
  else if (referenceFields[collection]?.[field]) {
    const [name, kind] = referenceFields[collection][field];
    output[name] = value == null ? null : resolver.reverse(kind, value);
  } else if (simple[field]) output[simple[field]] = value;
  else if (collection === 'issues' && ISSUE_REFS[field]) {
    const [name, kind] = ISSUE_REFS[field];
    output[name] = resolver.reverse(kind, value);
  } else if (collection === 'issues' && field === 'label_ids')
    output.labelIds = value.map((id) => resolver.reverse('issueLabels', id, { teamId }));
  else
    assert(
      false,
      409,
      'SYNC_OUTBOUND_FIELD_UNSUPPORTED',
      'This field requires explicit synchronization support',
      { collection, field },
    );
  return output;
}
export function sourcePatch(collection, patch, resolver, options = {}) {
  const output = {};
  for (const [field, value] of Object.entries(patch))
    Object.assign(output, sourceFieldPatch(collection, field, value, resolver, options));
  return output;
}

function mappedSourcePatch(collection, patch, context, remote, baseLocal, conflicts) {
  const input = {};
  // The chosen destination team governs label aliases; if the team cannot map,
  // preserve that field as a conflict and keep the source's current team.
  const fields = [
    ...Object.keys(patch).filter((field) => field === 'team_id'),
    ...Object.keys(patch).filter((field) => field !== 'team_id'),
  ];
  for (const field of fields) {
    try {
      Object.assign(
        input,
        sourcePatch(collection, { [field]: patch[field] }, context.resolver, {
          teamId: input.teamId ?? remote.team?.id,
        }),
      );
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        ![
          'SYNC_REFERENCE_PENDING',
          'SYNC_LABEL_TEAM_UNAVAILABLE',
          'SYNC_SOURCE_ALIAS_AMBIGUOUS',
        ].includes(error.code)
      )
        throw error;
      conflicts[field] = {
        baseline: baseLocal[field],
        local: patch[field],
        source: context.source[field],
        reason: 'native-reference-unmapped',
      };
      delete patch[field];
    }
  }
  return input;
}
async function mutateSource(env, collection, sourceId, input, options) {
  const definition = SOURCE_MODELS[collection],
    operation = definition.one + 'Update',
    type = definition.one[0].toUpperCase() + definition.one.slice(1) + 'UpdateInput';
  const result = await requestLinear(
    env,
    `mutation SyncMutation($id:String!,$input:${type}!){${operation}(id:$id,input:$input){success ${definition.one}{${definition.fields}}}}`,
    { id: sourceId, input },
    options,
  );
  const outcome = result[operation];
  assert(
    outcome?.success && outcome[definition.one]?.id === sourceId,
    502,
    'SOURCE_WRITE_UNCONFIRMED',
    'Source update was not confirmed',
  );
  return outcome[definition.one];
}
async function ensureDependencies(db, env, job, record, options, seen = new Set(), depth = 0) {
  assert(
    depth < 20 && seen.size < 100,
    409,
    'SYNC_DEPENDENCY_BUDGET',
    'Dependency graph needs another bounded pass',
  );
  const refs = sourceReferences(job.data.collection, record);
  for (const ref of refs) {
    assert(uuid(ref.id), 422, 'SOURCE_REFERENCE_INVALID', 'Source reference is not a UUID');
    const key = ref.collection + ':' + ref.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const known = await db.transaction(
      (tx) => sourceMapping(tx, job.config, ref.collection, ref.id),
      { readOnly: true },
    );
    if (known) continue;
    const pendingExport = await db.transaction(
      (tx) => readEntityState(tx, job.workspace_id, ref.collection, ref.id),
      { readOnly: true },
    );
    if (pendingExport?.intent?.kind === 'create')
      throw new SourceError('SYNC_REFERENCE_PENDING', 15);
    const child = await readSourceEntity(env, ref.collection, ref.id, options);
    assert(child, 409, 'SYNC_REFERENCE_MISSING', 'Source dependency is unavailable');
    const childJob = { ...job, data: { ...job.data, collection: ref.collection } };
    await ensureDependencies(db, env, childJob, child, options, seen, depth + 1);
    await db.transaction(async (tx) => {
      await assertJobFence(tx, job);
      if (await sourceMapping(tx, job.config, ref.collection, ref.id)) return;
      const context = await contextFor(tx, job.config, ref.collection, child);
      await createNativeSource(tx, job.config, ref.collection, child, context.source);
    });
  }
}
async function markRemoval(db, env, job, options) {
  const { collection, sourceId, occurredAt, deliveryId } = job.data;
  // Only a verified persisted delivery, never an empty source lookup, authorizes a removal marker.
  assert(
    deliveryId && Number.isFinite(Date.parse(occurredAt)),
    422,
    'SYNC_REMOVAL_PROOF_REQUIRED',
    'A signed source delivery and occurrence time are required',
  );
  await verifySourceOrganization(env, job.config.organizationId, options);
  return db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    const proof = await tx.one(
      "SELECT payload FROM webhook_deliveries WHERE workspace_id=? AND provider='linear' AND delivery_id=?",
      [job.workspace_id, deliveryId],
    );
    const event = proof ? JSON.parse(proof.payload).event : null;
    assert(
      event?.action === 'remove' &&
        event.data?.id === sourceId &&
        event.organizationId === job.config.organizationId,
      403,
      'SYNC_REMOVAL_PROOF_REQUIRED',
      'Stored signed event does not prove this removal',
    );
    const mapping = await sourceMapping(tx, job.config, collection, sourceId),
      state = await readEntityState(tx, job.workspace_id, collection, sourceId);
    const baseTime =
      state?.sourceUpdatedAt ?? (mapping ? JSON.parse(mapping.original).updatedAt : null);
    const lastTime = Math.max(
      Date.parse(baseTime ?? '') || 0,
      Date.parse(state?.removedAt ?? '') || 0,
    );
    if (Date.parse(occurredAt) <= lastTime) {
      await finishSyncJob(tx, job, { ignored: 'older-lifecycle-event' });
      return { status: 'stale' };
    }
    const native = mapping ? await loadNative(tx, job.config, collection, mapping.target_id) : null;
    let conflicts = { ...state?.conflicts };
    if (native) {
      const original = JSON.parse(mapping.original),
        resolver = await referenceResolver(tx, job.config, collection, original, original, native);
      const baseline =
          state?.baseNative ?? normalizedSource(collection, original, resolver.resolve),
        local = normalizedNative(collection, native, Object.keys(baseline));
      if (Object.keys(baseline).some((k) => !resolver.sameField(k, baseline[k], local[k])))
        conflicts.removal = {
          local,
          source: { removedAt: occurredAt },
          reason: 'local-content-changed',
        };
    }
    await writeEntityState(tx, job.workspace_id, collection, sourceId, {
      ...state,
      collection,
      sourceId,
      targetId: mapping?.target_id ?? null,
      removedAt: occurredAt,
      removalProof: deliveryId,
      sourceUpdatedAt: occurredAt,
      conflicts,
    });
    await finishSyncJob(tx, job, {
      sourceRemoved: true,
      retainedLocally: Boolean(native),
      conflict: Boolean(conflicts.removal),
    });
    return { status: 'removed', retained: Boolean(native) };
  });
}
async function finishIgnoredEntity(db, job, ignored, status = ignored) {
  return db.transaction(async (tx) => {
    await finishSyncJob(tx, job, { ignored });
    return { status };
  });
}
async function finishNativeOnly(db, job) {
  return db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    const state = await readEntityState(
      tx,
      job.workspace_id,
      job.data.collection,
      job.data.targetId ?? job.data.sourceId,
    );
    assert(
      state?.intent?.kind !== 'create',
      403,
      'SYNC_NATIVE_EXPORT_DISABLED',
      'Pending source creation requires explicit recovery before a mapped-only handover',
    );
    await finishSyncJob(tx, job, { ignored: 'native-only' });
    return { status: 'native-only' };
  });
}
async function nativeExportInScope(db, job, target) {
  return db.transaction(
    async (tx) =>
      nativeInScope(
        tx,
        job.config,
        job.data.collection,
        await loadNative(tx, job.config, job.data.collection, target),
      ),
    { readOnly: true },
  );
}
async function maybeExportNative(db, env, job, io) {
  if (job.data.side !== 'native' || !NATIVE_EXPORT_COLLECTIONS.includes(job.data.collection))
    return null;
  const known = await db.transaction(
    (tx) => sourceMapping(tx, job.config, job.data.collection, job.data.sourceId),
    { readOnly: true },
  );
  assert(
    !known || !job.data.targetId || known.target_id === job.data.targetId,
    409,
    'SYNC_NATIVE_MAPPING_MISMATCH',
    'Native job identity differs from its source mapping',
  );
  if (known) return null;
  if (job.config.nativeExportMode === 'mapped-only') return finishNativeOnly(db, job);
  if (!(await nativeExportInScope(db, job, job.data.targetId ?? job.data.sourceId)))
    return finishIgnoredEntity(db, job, 'out-of-scope');
  return EXPORTERS[job.data.collection](db, env, job, io);
}
async function recoverSourceCreate(db, env, job, io, remote, lifecycle) {
  // A source webhook may outrun recovery of a lost native-create response.
  if (
    lifecycle?.intent?.kind !== 'create' ||
    lifecycle.targetId !== remote.id ||
    !EXPORTERS[job.data.collection]
  )
    return null;
  const known = await db.transaction(
    (tx) => sourceMapping(tx, job.config, job.data.collection, remote.id),
    { readOnly: true },
  );
  if (known) return null;
  assert(
    await nativeExportInScope(db, job, lifecycle.targetId),
    403,
    'SYNC_SCOPE_UNAVAILABLE',
    'Pending export is not in the configured scope',
  );
  return EXPORTERS[job.data.collection](
    db,
    env,
    { ...job, data: { ...job.data, targetId: lifecycle.targetId } },
    io,
  );
}
async function prepareSourceRecord(db, env, job, io) {
  const remote = await readSourceEntity(env, job.data.collection, job.data.sourceId, io);
  assert(
    remote,
    404,
    'SOURCE_ABSENT_WITHOUT_REMOVAL',
    'The source record is unavailable; no deletion is inferred',
  );
  if (!(await sourceInScope(db, env, job.config, job.data.collection, remote, io)))
    return { result: await finishIgnoredEntity(db, job, 'out-of-scope') };
  const lifecycle = await db.transaction(
    (tx) => readEntityState(tx, job.workspace_id, job.data.collection, remote.id),
    { readOnly: true },
  );
  if (lifecycle?.removedAt && Date.parse(remote.updatedAt) <= Date.parse(lifecycle.removedAt))
    return { result: await finishIgnoredEntity(db, job, 'stale-after-removal', 'stale') };
  const recovered = await recoverSourceCreate(db, env, job, io, remote, lifecycle);
  return recovered ? { result: recovered } : { remote };
}
async function createMappedNative(db, job, remote) {
  return db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    const fresh = await contextFor(tx, job.config, job.data.collection, remote);
    if (fresh.native) throw new SourceError('SYNC_TARGET_CREATED_CONCURRENTLY', 1);
    const row = await createNativeSource(tx, job.config, job.data.collection, remote, fresh.source);
    await writeEntityState(tx, job.workspace_id, job.data.collection, remote.id, {
      collection: job.data.collection,
      sourceId: remote.id,
      targetId: row.id,
      sourceUpdatedAt: remote.updatedAt,
      migrationNotice: remote._migrationNotice ?? null,
      baseNative: fresh.source,
      baseSource: fresh.source,
      sourceCode: remote.identifier ?? null,
      nativeCode: row.key ?? null,
      conflicts: {},
    });
    await finishSyncJob(tx, job, { created: true, targetId: row.id });
    return { status: 'created' };
  });
}
function planFieldChanges(collection, remote, context, state) {
  const original = normalizedSource(collection, context.original, context.resolver.resolve),
    fields = Object.keys(context.source),
    local = normalizedNative(collection, context.native, fields);
  const baseLocal = state?.baseNative ?? original,
    baseSource = state?.baseSource ?? original,
    conflicts = {},
    toNative = {},
    toSource = {};
  const same = context.resolver.sameField;
  for (const field of fields) {
    const l = local[field],
      r = context.source[field];
    if (same(field, l, r)) continue;
    if (state?.conflicts?.[field]) {
      conflicts[field] = { ...state.conflicts[field], local: l, source: r };
      continue;
    }
    // Neither side changed since the last synchronized pair. Their values can still differ
    // because Linear rewrites the Markdown it stores (see readCreationIntent), and copying
    // that rewrite over the authored native text would be a change nobody made.
    if (same(field, l, baseLocal[field]) && same(field, r, baseSource[field])) continue;
    if (same(field, l, baseLocal[field])) toNative[field] = r;
    else if (same(field, r, baseSource[field])) toSource[field] = l;
    else conflicts[field] = { baseline: baseLocal[field], local: l, source: r };
  }
  return { fields, baseLocal, baseSource, conflicts, toNative, toSource };
}
async function writeOutboundFields(db, env, job, io, merge) {
  let { context, remote } = merge;
  const { collection, state, baseLocal, baseSource, conflicts, toSource, localFingerprint } = merge;
  const outbound = { ...io, verifyMigrationNotices: mappedNoticeVerifier(db, job.config) };
  if (
    job.config.nativeExportMode !== 'mapped-only' &&
    collection === 'issues' &&
    Object.hasOwn(toSource, 'label_ids')
  ) {
    const sourceTeamId = Object.hasOwn(toSource, 'team_id')
      ? context.resolver.reverse('teams', toSource.team_id)
      : remote.team?.id;
    await ensureIssueLabels(db, env, job, context.native.id, { ...io, sourceTeamId });
    context = await db.transaction((tx) => contextFor(tx, job.config, collection, remote), {
      readOnly: true,
    });
  }
  const input =
    job.config.nativeExportMode === 'mapped-only'
      ? mappedSourcePatch(collection, toSource, context, remote, baseLocal, conflicts)
      : sourcePatch(collection, toSource, context.resolver, { teamId: remote.team?.id });
  if (Object.keys(input).length) {
    const checked = await readSourceEntity(env, collection, remote.id, outbound);
    if (!checked || checked.updatedAt !== remote.updatedAt)
      throw new SourceError('SOURCE_CHANGED_BEFORE_WRITE', 1);
    await db.transaction(async (tx) => {
      await assertJobFence(tx, job);
      const current = await loadNative(tx, job.config, collection, context.native.id);
      assert(
        digest(current) === localFingerprint,
        409,
        'VERSION_CONFLICT',
        'Native record changed before source write',
      );
      const refreshesNotice =
        collection === 'issues' && remote._migrationNotice && Object.hasOwn(input, 'description');
      assert(
        !refreshesNotice || !current.deleted_at,
        409,
        'NOTICE_TARGET_UNAVAILABLE',
        'A deleted task cannot receive a refreshed managed notice',
      );
      await writeEntityState(tx, job.workspace_id, collection, remote.id, {
        ...state,
        collection,
        sourceId: remote.id,
        targetId: context.native.id,
        baseNative: baseLocal,
        baseSource,
        conflicts,
        intent: {
          input,
          sourceBefore: remote,
          nativeBefore: context.native,
          createdAt: new Date().toISOString(),
        },
      });
    });
    remote = await mutateSource(env, collection, remote.id, input, {
      ...outbound,
      migrationNotice: remote._migrationNotice
        ? { ...remote._migrationNotice, code: remote.identifier }
        : null,
    });
  }
  return { context, remote };
}
async function commitReconciliation(db, job, merge) {
  const {
    collection,
    context,
    remote,
    fields,
    baseLocal,
    baseSource,
    conflicts,
    toNative,
    toSource,
    localFingerprint,
    deferSource,
  } = merge;
  return await db.transaction(async (tx) => {
    await assertJobFence(tx, job);
    const live = await loadNative(tx, job.config, collection, context.native.id);
    assert(
      digest(live) === localFingerprint,
      409,
      'VERSION_CONFLICT',
      'Native record changed during source synchronization',
    );
    const updated = await applyNativePatch(tx, job.config, collection, live, toNative, remote);
    const final =
      collection === 'issues' ? await assignLinearCode(tx, job.config, updated, remote) : updated;
    const finalLocal = normalizedNative(collection, final, fields),
      finalSource = normalizedSource(collection, remote, context.resolver.resolve);
    const nextBaseLocal = { ...baseLocal },
      nextBaseSource = { ...baseSource };
    for (const field of fields)
      if (!conflicts[field] && !(deferSource && Object.hasOwn(toSource, field))) {
        nextBaseLocal[field] = finalLocal[field];
        nextBaseSource[field] = finalSource[field];
      }
    await writeEntityState(tx, job.workspace_id, collection, remote.id, {
      collection,
      sourceId: remote.id,
      targetId: final.id,
      sourceUpdatedAt: remote.updatedAt,
      migrationNotice: remote._migrationNotice ?? null,
      baseNative: nextBaseLocal,
      baseSource: nextBaseSource,
      sourceCode: remote.identifier ?? null,
      nativeCode: final.key ?? null,
      removedAt: null,
      conflicts,
      lastAppliedAt: new Date().toISOString(),
    });
    await finishSyncJob(tx, job, {
      updatedNative: Object.keys(toNative),
      updatedSource: deferSource ? [] : Object.keys(toSource),
      conflicts: Object.keys(conflicts),
    });
    if (deferSource) {
      // Preserve the old field baselines above so a durable follow-up still
      // recognizes the unexported native edit after notice refresh.
      await enqueueSyncJob(
        tx,
        job.workspace_id,
        {
          kind: 'entity',
          collection,
          side: 'native',
          sourceId: remote.id,
          targetId: final.id,
          afterSourceMove: true,
        },
        'native-after-source-move:' + job.id,
      );
    }
    return {
      status: Object.keys(conflicts).length
        ? 'conflict'
        : deferSource
          ? 'deferred-source'
          : 'converged',
    };
  });
}
async function reconcileMappedRecord(db, env, job, io, remote, context) {
  const collection = job.data.collection;
  const state = await db.transaction(
    (tx) => readEntityState(tx, job.workspace_id, collection, remote.id),
    { readOnly: true },
  );
  if (state?.sourceUpdatedAt && Date.parse(remote.updatedAt) < Date.parse(state.sourceUpdatedAt))
    return finishIgnoredEntity(db, job, 'stale-source-read', 'stale');
  const merge = {
    ...planFieldChanges(collection, remote, context, state),
    collection,
    context,
    remote,
    state,
    localFingerprint: digest(context.native),
  };
  // Finish an authenticated source code move before exporting pending native edits.
  merge.deferSource =
    collection === 'issues' &&
    Boolean(remote._migrationNotice) &&
    remote.identifier !== context.native.key &&
    Object.keys(merge.toSource).length > 0;
  if (Object.keys(merge.toSource).length && !merge.deferSource)
    Object.assign(merge, await writeOutboundFields(db, env, job, io, merge));
  return commitReconciliation(db, job, merge);
}
async function reconcileClaimedEntity(db, env, job, io) {
  if (job.data.action === 'migration-notice') return applyMigrationNotice(db, env, job, io);
  if (job.data.action === 'remove') return markRemoval(db, env, job, io);
  await verifySourceOrganization(env, job.config.organizationId, io);
  const exported = await maybeExportNative(db, env, job, io);
  if (exported) return exported;
  const prepared = await prepareSourceRecord(db, env, job, io);
  if (prepared.result) return prepared.result;
  const remote = prepared.remote;
  await ensureDependencies(db, env, job, remote, io);
  const context = await db.transaction(
    (tx) => contextFor(tx, job.config, job.data.collection, remote),
    { readOnly: true },
  );
  if (!context.native) return createMappedNative(db, job, remote);
  return reconcileMappedRecord(db, env, job, io, remote, context);
}
export async function reconcileEntityJob(db, env, jobId, generation, options = {}) {
  const deadline = options.deadline ?? Date.now() + 45000,
    io = { ...options, deadline };
  const job = await claimSyncJob(db, env, jobId, generation);
  if (!job) return { status: 'not-claimed' };
  io.verifyMigrationNotices = mappedNoticeVerifier(db, job.config, {
    allowSourceTeamMove: job.data.side === 'source',
  });
  try {
    return await reconcileClaimedEntity(db, env, job, io);
  } catch (error) {
    await failSyncJob(db, job, error);
    return { status: 'failed', code: error.code ?? 'SYNC_TRANSIENT_ERROR' };
  }
}
