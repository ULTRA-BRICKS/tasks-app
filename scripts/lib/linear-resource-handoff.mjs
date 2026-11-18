import {
  insist,
  WORKSPACE,
  ORGANIZATION,
  UUID,
  HASH,
  ORIGINAL_WORKSPACE,
  PROVIDER_VIEWER,
  RESOURCE_BATCH_LIMIT,
  assertProviderPrincipal,
  hash,
} from './selected-import-common.mjs';

const OLD_ORIGIN = 'https://tasks-ultrabricks.vercel.app';
const NEW_ORIGIN = 'https://tasks.glide.vc';
export const RESOURCE_TITLE = 'Open task in Tasks-app';
// Bulk import (packages/imports/linear-projection.mjs) writes 'linear_attachment';
// live sync (packages/server/modules/linear-live/domain.mjs) writes 'linear-attachment'.
export const RESOURCE_PROVIDERS = Object.freeze(['linear_attachment', 'linear-attachment']);
export const RESOURCE_SELECTION =
  'id title subtitle url metadata source sourceType groupBySource createdAt updatedAt archivedAt creator{id} issue{id} bodyData externalUserCreator{id} originalIssue{id}';
const proofs = new WeakMap();
const sourceFields =
  'archivedAt,bodyData,createdAt,creator,externalUserCreator,groupBySource,id,issue,metadata,originalIssue,source,sourceType,subtitle,title,updatedAt,url';
const rowFields =
  'issueMapBefore,nativeBefore,newSource,oldSource,originalAuthority,parentBefore,providerReceiptSha256,sourceMapBefore';
const requestFields = new Set([
  'format',
  'source_workspace_id',
  'authority_sha256',
  'runtime_proof_sha256',
  'handoffs',
  'plan_hash',
]);
const rawMapFields =
  'collection,import_id,payload_hash,source_id,source_workspace_id,target_id,workspace_id';
// Caps parse memory for the whole outbox read; ~8x the largest completed receipt seen (4.16 MB).
const OUTBOX_PARSE_LIMIT = 32 * 1024 * 1024;
// Immutable 'state' receipts the deployed origin-maintenance release writes after a completed
// operation: packages/server/modules/linear-origin/service.mjs persistOriginChanges and
// asset-plan.mjs recordAssetReceipt (branch fix/UB-132-test-fixture-20261114, not in this tree).
// Every container and result field is checked so only writer-shaped receipts are fingerprinted.
const changeFields =
  'after,afterHash,before,beforeHash,businessAfterHash,businessBeforeHash,businessReplacements,changedTuples,field,id,primaryRemoved,rowHash,table,version';
const fileFields =
  'bytes,canonicalOwnerId,createdAt,filename,id,mime,objectKey,sha256,sourceAssetId,sourceIssueId,sourceOwnerEmail,sourceOwnerId,targetIssueId';
const COMPLETED_RECEIPTS = new Map([
  [
    'origin-maintenance',
    {
      keys: 'afterRowsHash,assetProofs,authoritySha256,beforeRowsHash,changes,mappingDigest,requestHash,result,runtimeProofSha256',
      result:
        'actor_id,applied,appliedAt,changes,mapping_digest,plan_hash,recordsChanged,recordsChecked',
      hashes: [
        'afterRowsHash',
        'authoritySha256',
        'beforeRowsHash',
        'mappingDigest',
        'requestHash',
        'runtimeProofSha256',
      ],
      contents: ({ changes, assetProofs, mappingDigest, result }, published) =>
        listOf(
          changes,
          (change) =>
            keyed(change, changeFields) &&
            ['table', 'id', 'field', 'before', 'after'].every(
              (key) => typeof change[key] === 'string',
            ),
        ) &&
        listOf(
          assetProofs,
          (proof) =>
            keyed(proof, 'id,proofHash,rows') &&
            hex(proof.proofHash) &&
            listOf(proof.rows, plainObject),
        ) &&
        result.mapping_digest === mappingDigest &&
        result.recordsChanged === changes.length &&
        Number.isSafeInteger(result.recordsChecked) &&
        result.recordsChecked >= changes.length &&
        published.digest(result.changes) === published.digest(changes),
    },
  ],
  [
    'origin-assets',
    {
      keys: 'afterGraphHash,authoritySha256,files,requestHash,result,runtimeProofSha256,source_native_workspace_id,source_workspace_id',
      result: 'actor_id,applied,appliedAt,files,plan_hash,receipt_id,source_workspace_id',
      hashes: ['afterGraphHash', 'authoritySha256', 'requestHash', 'runtimeProofSha256'],
      contents: (payload, published, id) =>
        listOf(payload.files, (file) => keyed(file, fileFields)) &&
        typeof payload.source_native_workspace_id === 'string' &&
        UUID.test(payload.source_native_workspace_id) &&
        payload.source_workspace_id === ORGANIZATION &&
        payload.result.source_workspace_id === ORGANIZATION &&
        payload.result.receipt_id === id &&
        published.digest(payload.result.files) === published.digest(payload.files),
    },
  ],
]);

function same(actual, expected, published, message) {
  insist(published.digest(actual) === published.digest(expected), message);
}
function requestHash(input, published) {
  return published.digest({ ...input, plan_hash: null });
}
function validTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function keyed(value, keys) {
  return plainObject(value) && Object.keys(value).sort().join(',') === keys;
}
function listOf(value, check) {
  return Array.isArray(value) && value.every(check);
}
function hex(value) {
  return typeof value === 'string' && HASH.test(value);
}
function completedReceipt(job, payload, published) {
  const schema = COMPLETED_RECEIPTS.get(job.event);
  if (!schema || job.status !== 'state' || !keyed(payload, schema.keys)) return false;
  const { result } = payload;
  return (
    keyed(result, schema.result) &&
    schema.hashes.every((key) => hex(payload[key])) &&
    result.applied === true &&
    hex(result.plan_hash) &&
    typeof result.actor_id === 'string' &&
    validTime(result.appliedAt) &&
    // The writer derives the receipt ID from its own completed plan.
    job.id === published.targetId(WORKSPACE, ORGANIZATION, job.event, result.plan_hash) &&
    schema.contents(payload, published, job.id) &&
    // Only the writer's exact canonical text may be pinned by its UTF-8 digest; canonical output
    // escapes lone surrogates, so equality also rules out text whose UTF-8 encoding is lossy.
    typeof job.payload === 'string' &&
    job.payload === published.canonical(payload)
  );
}
function resourceShape(record) {
  insist(
    record && Object.keys(record).sort().join(',') === sourceFields,
    'Use the exact complete Resource selection',
  );
  insist(
    UUID.test(record.id) && UUID.test(record.issue?.id) && UUID.test(record.creator?.id),
    'Resource identity is incomplete',
  );
  insist(
    typeof record.title === 'string' && record.title.length > 0 && record.title.length <= 1000,
    'Resource title is invalid',
  );
  insist(
    record.subtitle === null || typeof record.subtitle === 'string',
    'Resource subtitle is invalid',
  );
  insist(
    validTime(record.createdAt) && validTime(record.updatedAt),
    'Resource timestamps are invalid',
  );
  insist(
    record.source === null && record.sourceType === 'unknown' && record.groupBySource === false,
    'Integration-owned Resources cannot be recreated by this operation',
  );
  insist(
    record.bodyData === null &&
      record.externalUserCreator === null &&
      record.originalIssue === null &&
      record.archivedAt === null,
    'Protected Resource content or history requires a different reviewed operation',
  );
}
function validateOriginal(row, published) {
  const original = row.originalAuthority,
    old = row.oldSource;
  insist(
    Object.keys(original).sort().join(',') === 'code,organizationId,sourceId,targetId,workspaceId',
    'Original Resource authority shape differs',
  );
  insist(
    original.organizationId === ORGANIZATION &&
      original.workspaceId === ORIGINAL_WORKSPACE &&
      original.sourceId === old.issue.id &&
      UUID.test(original.targetId),
    'Original Resource authority belongs to another identity',
  );
  const metadata = old.metadata;
  insist(
    Object.keys(metadata).sort().join(',') ===
      'direction,tasksCreatedAt,tasksId,tasksKey,tasksVersion,tasksWorkspace',
    'Legacy publisher metadata is incomplete',
  );
  insist(
    metadata.tasksId === original.targetId &&
      metadata.tasksKey === original.code &&
      metadata.tasksWorkspace === ORIGINAL_WORKSPACE &&
      metadata.direction === 'tasks-to-linear',
    'Legacy Resource metadata differs from original authority',
  );
  const url = new URL(old.url);
  insist(
    url.origin === OLD_ORIGIN && !url.username && !url.password && !url.search && !url.hash,
    'Original Resource URL is outside the retired origin',
  );
  insist(
    ['/issues/' + original.targetId, '/tasks/' + original.code].includes(url.pathname),
    'Original Resource URL points at another task',
  );
  insist(
    Number.isSafeInteger(metadata.tasksVersion) &&
      metadata.tasksVersion > 0 &&
      validTime(metadata.tasksCreatedAt),
    'Original publisher snapshot is invalid',
  );
  insist(
    published.canonical(row).length <= 200000,
    'One Resource authority frame exceeds the size bound',
  );
}
function validateCanonical(row, published) {
  const parent = row.parentBefore,
    old = row.oldSource,
    next = row.newSource;
  insist(
    parent.workspace_id === WORKSPACE && UUID.test(parent.id) && !parent.deleted_at,
    'Canonical Resource parent is absent or deleted',
  );
  insist(
    Number.isSafeInteger(parent.version) && parent.version > 0 && validTime(parent.created_at),
    'Canonical parent snapshot is invalid',
  );
  insist(
    old.id !== next.id && old.issue.id === next.issue.id,
    'Replacement Resource must keep its source issue and use a new UUID',
  );
  insist(
    next.creator.id === PROVIDER_VIEWER,
    'Replacement creator must be the verified normal provider principal',
  );
  same(
    next.metadata,
    {
      tasksId: parent.id,
      tasksKey: parent.key,
      direction: 'tasks-to-linear',
      tasksVersion: parent.version,
      tasksCreatedAt: parent.created_at,
      tasksWorkspace: WORKSPACE,
    },
    published,
    'Replacement publisher metadata must truthfully describe the canonical parent snapshot',
  );
  insist(
    next.title === RESOURCE_TITLE && next.subtitle === old.subtitle,
    'Use the reviewed neutral Resource title and preserve its subtitle',
  );
  const expectedUrl = NEW_ORIGIN + '/tasks/source/linear/' + ORGANIZATION + '/' + old.issue.id;
  insist(
    next.url === expectedUrl && row.nativeBefore.url === expectedUrl,
    'Canonical native URL maintenance must precede Resource identity handoff',
  );
  insist(
    !/tasks-ultrabricks\.vercel\.app/i.test(published.canonical(next)),
    'A current replacement Resource still contains the retired hostname',
  );
  const native = row.nativeBefore;
  insist(
    native.workspace_id === WORKSPACE &&
      UUID.test(native.id) &&
      native.issue_id === parent.id &&
      RESOURCE_PROVIDERS.includes(native.provider) &&
      native.external_id === old.id &&
      native.title === old.title,
    'Native external-link identity or presentation does not match the source Resource',
  );
}
function validateMappings(row) {
  const old = row.sourceMapBefore,
    issue = row.issueMapBefore;
  for (const map of [old, issue]) {
    insist(
      Object.keys(map).sort().join(',') === rawMapFields,
      'Use raw source-map rows without derived fields',
    );
    insist(
      map.workspace_id === WORKSPACE &&
        map.source_workspace_id === ORGANIZATION &&
        UUID.test(map.import_id) &&
        HASH.test(map.payload_hash),
      'Source map belongs to another authority',
    );
  }
  insist(
    old.collection === 'attachments' &&
      old.source_id === row.oldSource.id &&
      old.target_id === row.nativeBefore.id,
    'Old attachment mapping differs from the existing native link',
  );
  insist(
    issue.collection === 'issues' &&
      issue.source_id === row.oldSource.issue.id &&
      issue.target_id === row.parentBefore.id,
    'Canonical source parent mapping differs',
  );
}
export function validateResourceInput(input, published) {
  insist(
    input && Object.keys(input).every((key) => requestFields.has(key)),
    'Unexpected Resource operation field',
  );
  insist(
    input.format === 'ub132-resource-handoff-v1' && input.source_workspace_id === ORGANIZATION,
    'Resource operation organization or format differs',
  );
  insist(
    HASH.test(input.authority_sha256) &&
      HASH.test(input.runtime_proof_sha256) &&
      (!input.plan_hash || HASH.test(input.plan_hash)),
    'Resource proof hashes are required',
  );
  insist(
    Array.isArray(input.handoffs) &&
      input.handoffs.length > 0 &&
      input.handoffs.length <= RESOURCE_BATCH_LIMIT,
    'Select one to twenty Resource handoffs',
  );
  insist(
    published.canonical(input).length <= 2000000,
    'Resource batch exceeds the bounded evidence size',
  );
  const sourceIds = [],
    targets = [];
  for (const row of input.handoffs) {
    insist(
      Object.keys(row).sort().join(',') === rowFields && HASH.test(row.providerReceiptSha256),
      'Resource evidence frame is incomplete',
    );
    resourceShape(row.oldSource);
    resourceShape(row.newSource);
    validateOriginal(row, published);
    validateCanonical(row, published);
    validateMappings(row);
    sourceIds.push(row.oldSource.id, row.newSource.id);
    targets.push(row.nativeBefore.id);
  }
  insist(
    new Set(sourceIds).size === sourceIds.length && new Set(targets).size === targets.length,
    'Resource identities or native targets repeat',
  );
}
/** Only native public provider queries; never creates, deletes or edits a Linear entity. */
export async function verifyCurrentResources(input, published, env) {
  validateResourceInput(input, published);
  const ids = input.handoffs.flatMap((row) => [row.oldSource.id, row.newSource.id]);
  const query =
    'query($ids:[ID!]!){viewer{id admin active organization{id}} attachments(filter:{id:{in:$ids}},includeArchived:true,first:' +
    (RESOURCE_BATCH_LIMIT * 2 + 1) +
    '){nodes{' +
    RESOURCE_SELECTION +
    '}pageInfo{hasNextPage}}}';
  const current = await published.requestLinear(env, query, { ids });
  assertProviderPrincipal(current);
  insist(
    current.attachments?.pageInfo?.hasNextPage === false &&
      Array.isArray(current.attachments.nodes),
    'Current Resource selection is incomplete',
  );
  const records = current.attachments.nodes;
  insist(
    records.length === input.handoffs.length,
    'Old Resource deletion or new Resource creation is not proven',
  );
  for (const row of input.handoffs) {
    insist(
      !records.some((item) => item.id === row.oldSource.id),
      'Old external-link Resource still exists',
    );
    const matches = records.filter((item) => item.id === row.newSource.id);
    insist(matches.length === 1, 'Replacement Resource is absent or ambiguous');
    same(
      matches[0],
      row.newSource,
      published,
      'Replacement Resource changed after its recorded readback',
    );
  }
  const proof = { requestHash: requestHash(input, published), verifiedAt: Date.now() };
  proofs.set(input, proof);
  return { verified: true, checked: input.handoffs.length, request_hash: proof.requestHash };
}
function requireProviderProof(input, published) {
  const proof = proofs.get(input);
  insist(
    proof &&
      proof.requestHash === requestHash(input, published) &&
      Date.now() - proof.verifiedAt <= 60000,
    'Fresh provider readback for this exact input object is required',
  );
}
async function lockResourceRows(tx, workspace) {
  if (tx.dialect === 'postgres') await tx.exec("SET LOCAL lock_timeout='5s'");
  await tx.lock(workspace);
  if (tx.dialect === 'postgres') {
    await tx.exec(
      'LOCK TABLE issues,external_links,linear_source_map,linear_imports,linear_import_records,module_settings,outbox,memberships,users IN SHARE ROW EXCLUSIVE MODE',
    );
  }
}
async function runtimeFrame(tx, actor, input, published) {
  const membership = await tx.one(
    'SELECT role FROM memberships WHERE workspace_id=? AND user_id=?',
    [WORKSPACE, actor.id],
  );
  published.requirePermission({ ...actor, role: membership?.role }, 'admin');
  const config = await tx.one(
    "SELECT enabled,config FROM module_settings WHERE workspace_id=? AND module='linear'",
    [WORKSPACE],
  );
  insist(
    !config || (!config.enabled && JSON.parse(config.config).enabled !== true),
    'Canonical Linear writer must be disabled',
  );
  const rows = await tx.all(
    "SELECT id,event,status,payload FROM outbox WHERE workspace_id=? AND provider='linear' ORDER BY id LIMIT 10001",
    [WORKSPACE],
  );
  insist(rows.length <= 10000, 'Use a bounded reviewed runtime state');
  insist(
    rows.reduce((total, job) => total + Buffer.byteLength(job.payload), 0) <= OUTBOX_PARSE_LIMIT,
    'Linear outbox payloads exceed the reviewed parse ceiling',
  );
  const ids = new Set(
    input.handoffs.flatMap((row) => [row.oldSource.id, row.newSource.id, row.nativeBefore.id]),
  );
  const outbox = rows.map((job) => {
    insist(job.status !== 'processing', 'A Linear job is currently claimed');
    const payload = JSON.parse(job.payload);
    const selected =
      payload.collection === 'attachments' &&
      (ids.has(payload.sourceId) || ids.has(payload.targetId));
    if (selected)
      insist(
        !payload.intent &&
          !Object.keys(payload.conflicts ?? {}).length &&
          !['pending', 'processing'].includes(job.status),
        'Selected Resource has a pending job, intent or conflict',
      );
    // A completed receipt is an immutable multi-megabyte proof: its digest still pins every byte
    // in planHash and readback without spending the bounded runtime frame on its contents.
    if (!completedReceipt(job, payload, published)) return job;
    return {
      id: job.id,
      event: job.event,
      status: job.status,
      payload_sha256: hash(job.payload),
      payload_bytes: Buffer.byteLength(job.payload),
    };
  });
  insist(published.canonical(outbox).length <= 4000000, 'Use a bounded reviewed runtime state');
  return { config, outbox, membership };
}
async function mapRow(tx, collection, sourceId) {
  return tx.one(
    'SELECT * FROM linear_source_map WHERE workspace_id=? AND source_workspace_id=? AND collection=? AND source_id=?',
    [WORKSPACE, ORGANIZATION, collection, sourceId],
  );
}
async function readNativeFrame(tx, row, published) {
  const native = await tx.one('SELECT * FROM external_links WHERE workspace_id=? AND id=?', [
    WORKSPACE,
    row.nativeBefore.id,
  ]);
  const parent = await tx.one('SELECT * FROM issues WHERE workspace_id=? AND id=?', [
    WORKSPACE,
    row.parentBefore.id,
  ]);
  const oldMap = await mapRow(tx, 'attachments', row.oldSource.id);
  const issueMap = await mapRow(tx, 'issues', row.oldSource.issue.id);
  insist(native && parent && oldMap && issueMap, 'A selected Resource authority row disappeared');
  same(native, row.nativeBefore, published, 'Native external-link row changed');
  same(parent, row.parentBefore, published, 'Canonical parent changed after publisher snapshot');
  same(oldMap, row.sourceMapBefore, published, 'Original Resource source map changed');
  same(issueMap, row.issueMapBefore, published, 'Canonical source parent map changed');
  return { native, parent, oldMap, issueMap };
}
async function verifyVacancy(tx, row, published) {
  const maps = await tx.all(
    "SELECT * FROM linear_source_map WHERE workspace_id=? AND source_workspace_id=? AND collection='attachments' AND (source_id=? OR target_id=?)",
    [WORKSPACE, ORGANIZATION, row.newSource.id, row.nativeBefore.id],
  );
  insist(maps.length === 1, 'Replacement source or native Resource target is already claimed');
  same(maps[0], row.sourceMapBefore, published, 'Replacement source or target mapping conflicts');
  const duplicate = await tx.one(
    'SELECT id FROM external_links WHERE workspace_id=? AND provider IN (?,?) AND external_id=? LIMIT 1',
    [WORKSPACE, ...RESOURCE_PROVIDERS, row.newSource.id],
  );
  insist(!duplicate, 'Replacement Resource already has a different native external-link row');
}
function verifyHistoricalSharedFields(source, original, published) {
  for (const field of Object.keys(original)) {
    if (Object.hasOwn(source, field))
      same(
        source[field],
        original[field],
        published,
        'Original Resource evidence contradicts imported ' + field,
      );
  }
}
async function historicalFrame(tx, row, published) {
  for (const map of [row.sourceMapBefore, row.issueMapBefore]) {
    const run = await tx.one(
      'SELECT status FROM linear_imports WHERE workspace_id=? AND source_workspace_id=? AND id=?',
      [WORKSPACE, ORGANIZATION, map.import_id],
    );
    insist(run?.status === 'completed', 'Resource authority import is not completed');
  }
  const record = await tx.one(
    "SELECT * FROM linear_import_records WHERE workspace_id=? AND import_id=? AND collection='attachments' AND source_id=?",
    [WORKSPACE, row.sourceMapBefore.import_id, row.oldSource.id],
  );
  const original = record ? JSON.parse(record.payload) : null;
  insist(
    original &&
      typeof original === 'object' &&
      !Array.isArray(original) &&
      record.payload_hash === row.sourceMapBefore.payload_hash &&
      published.digest(original) === record.payload_hash,
    'Original imported Resource provenance is missing or inconsistent',
  );
  verifyHistoricalSharedFields(row.oldSource, original, published);
  return record;
}
async function collectFrames(tx, input, published) {
  const frames = [];
  for (const row of input.handoffs) {
    const current = await readNativeFrame(tx, row, published);
    await verifyVacancy(tx, row, published);
    const originalRecord = await historicalFrame(tx, row, published);
    frames.push({ ...current, originalRecord });
  }
  return frames;
}
async function previousResult(tx, runId, input, request, published) {
  const stored = await tx.one(
    "SELECT result,plan_hash FROM linear_imports WHERE workspace_id=? AND source_workspace_id=? AND id=? AND status='completed'",
    [WORKSPACE, ORGANIZATION, runId],
  );
  if (!stored) return null;
  const result = JSON.parse(stored.result);
  insist(
    result.request_hash === request && (!input.plan_hash || input.plan_hash === stored.plan_hash),
    'Completed Resource receipt differs from this request',
  );
  for (const change of result.changes) {
    const native = await tx.one('SELECT * FROM external_links WHERE workspace_id=? AND id=?', [
      WORKSPACE,
      change.nativeAfter.id,
    ]);
    const map = await mapRow(tx, 'attachments', change.newSource.id);
    same(native, change.nativeAfter, published, 'Completed Resource native identity changed');
    same(map, change.newMap, published, 'Completed Resource source mapping changed');
    insist(
      !(await mapRow(tx, 'attachments', change.oldSource.id)),
      'Retired Resource mapping reappeared',
    );
  }
  return { ...result, unchanged: true };
}
function prepareChanges(input, frames, runId, published) {
  return input.handoffs.map((row, index) => ({
    oldSource: row.oldSource,
    newSource: row.newSource,
    originalAuthority: row.originalAuthority,
    providerReceiptSha256: row.providerReceiptSha256,
    nativeBefore: frames[index].native,
    nativeAfter: { ...frames[index].native, external_id: row.newSource.id, title: RESOURCE_TITLE },
    oldMap: frames[index].oldMap,
    newMap: {
      ...frames[index].oldMap,
      source_id: row.newSource.id,
      payload_hash: published.digest(row.newSource),
      import_id: runId,
    },
    parentHash: published.digest(frames[index].parent),
    issueMapHash: published.digest(frames[index].issueMap),
    oldImportRecordHash: published.digest(frames[index].originalRecord),
  }));
}
async function insertProvenance(tx, actor, input, result, published) {
  const stamp = new Date().toISOString();
  const manifest = {
    format: 'tickets-linear-snapshot-v1',
    operation: 'canonical-resource-identity-handoff',
    organization: { id: ORGANIZATION },
    verifiedAt: stamp,
    counts: Object.fromEntries(
      published.collections.map((collection) => [
        collection,
        collection === 'attachments' ? input.handoffs.length : 0,
      ]),
    ),
    authority_sha256: input.authority_sha256,
    runtime_proof_sha256: input.runtime_proof_sha256,
  };
  await tx.exec(
    "INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,plan_hash,result,created_by,created_at,completed_at) VALUES(?,?,?,'completed',?,?,?,?,?,?)",
    [
      result.import_id,
      WORKSPACE,
      ORGANIZATION,
      published.canonical(manifest),
      result.plan_hash,
      published.canonical(result),
      actor.id,
      stamp,
      stamp,
    ],
  );
  await published.insertSourceRows(
    tx,
    'linear_import_records',
    input.handoffs.map((row) => ({
      workspace_id: WORKSPACE,
      import_id: result.import_id,
      collection: 'attachments',
      source_id: row.newSource.id,
      payload: published.canonical(row.newSource),
      payload_hash: published.digest(row.newSource),
    })),
  );
}
async function persistIdentity(tx, change) {
  const native = await tx.exec(
    'UPDATE external_links SET external_id=?,title=? WHERE workspace_id=? AND id=? AND provider=? AND external_id=?',
    [
      change.newSource.id,
      RESOURCE_TITLE,
      WORKSPACE,
      change.nativeBefore.id,
      change.nativeBefore.provider,
      change.oldSource.id,
    ],
  );
  insist(Number(native.changes) === 1, 'Native Resource CAS failed');
  const map = await tx.exec(
    "UPDATE linear_source_map SET source_id=?,payload_hash=?,import_id=? WHERE workspace_id=? AND source_workspace_id=? AND collection='attachments' AND source_id=? AND target_id=? AND payload_hash=? AND import_id=?",
    [
      change.newMap.source_id,
      change.newMap.payload_hash,
      change.newMap.import_id,
      WORKSPACE,
      ORGANIZATION,
      change.oldMap.source_id,
      change.oldMap.target_id,
      change.oldMap.payload_hash,
      change.oldMap.import_id,
    ],
  );
  insist(Number(map.changes) === 1, 'Resource source-map CAS failed');
}
async function verifyReadback(tx, actor, input, frames, result, runtime, published) {
  for (const [index, change] of result.changes.entries()) {
    const native = await tx.one('SELECT * FROM external_links WHERE workspace_id=? AND id=?', [
      WORKSPACE,
      change.nativeAfter.id,
    ]);
    const map = await mapRow(tx, 'attachments', change.newSource.id);
    same(
      native,
      change.nativeAfter,
      published,
      'Resource handoff altered an unexpected native field',
    );
    same(map, change.newMap, published, 'Resource handoff mapping readback differs');
    const imported = await tx.one(
      "SELECT payload,payload_hash FROM linear_import_records WHERE workspace_id=? AND import_id=? AND collection='attachments' AND source_id=?",
      [WORKSPACE, result.import_id, change.newSource.id],
    );
    insist(
      imported &&
        imported.payload === published.canonical(change.newSource) &&
        imported.payload_hash === published.digest(change.newSource),
      'New raw Resource provenance differs from provider readback',
    );
    insist(
      !(await mapRow(tx, 'attachments', change.oldSource.id)),
      'Old active Resource map remains',
    );
    const parent = await tx.one('SELECT * FROM issues WHERE workspace_id=? AND id=?', [
      WORKSPACE,
      frames[index].parent.id,
    ]);
    same(
      parent,
      frames[index].parent,
      published,
      'Resource handoff changed canonical parent business data',
    );
    same(
      await mapRow(tx, 'issues', change.oldSource.issue.id),
      frames[index].issueMap,
      published,
      'Resource handoff changed parent identity',
    );
    const history = await historicalFrame(tx, input.handoffs[index], published);
    same(history, frames[index].originalRecord, published, 'Historical source import was modified');
  }
  same(
    await runtimeFrame(tx, actor, input, published),
    runtime,
    published,
    'Resource handoff changed runtime configuration or outbox',
  );
}
/** Metadata-only server-operator operation; no entity mutation hooks, messages or sync baselines. */
export async function handoffResources(tx, actor, input, published) {
  published.requirePermission(actor, 'admin');
  insist(
    actor.workspace_id === WORKSPACE,
    'Resource handoff is limited to the canonical workspace',
  );
  validateResourceInput(input, published);
  requireProviderProof(input, published);
  if (input.plan_hash) await lockResourceRows(tx, WORKSPACE);
  await published.assertModule(tx, WORKSPACE, 'tickets');
  const runtime = await runtimeFrame(tx, actor, input, published);
  const request = requestHash(input, published);
  const runId = published.targetId(WORKSPACE, ORGANIZATION, 'resource-handoff', request);
  const previous = await previousResult(tx, runId, input, request, published);
  if (previous) return previous;
  const frames = await collectFrames(tx, input, published);
  const changes = prepareChanges(input, frames, runId, published);
  const planHash = published.digest({ request, actor: actor.id, runtime, frames, changes });
  const result = {
    applied: false,
    plan_hash: planHash,
    request_hash: request,
    import_id: runId,
    changes,
    actor: { id: actor.id, workspace_id: WORKSPACE, role: actor.role },
  };
  if (!input.plan_hash) return result;
  insist(input.plan_hash === planHash, 'Resource plan changed after preview');
  const applied = { ...result, applied: true, appliedAt: new Date().toISOString() };
  await insertProvenance(tx, actor, input, applied, published);
  for (const change of changes) await persistIdentity(tx, change);
  await verifyReadback(tx, actor, input, frames, applied, runtime, published);
  return applied;
}
