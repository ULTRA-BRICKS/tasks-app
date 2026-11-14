import { assert, requirePermission } from '../../core/errors.mjs';
import { assertModule } from '../../core/modules.mjs';
import { canonical, digest, uuid } from '../../../imports/linear-source.mjs';
import { MAX_UPLOAD } from '../attachments/service.mjs';
import { assertOriginRuntime } from './service.mjs';

const topKeys = new Set([
  'source_workspace_id',
  'source_native_workspace_id',
  'authority_sha256',
  'runtime_proof_sha256',
  'files',
  'plan_hash',
]);
const fileKeys = [
  'bytes',
  'createdAt',
  'filename',
  'id',
  'mime',
  'sha256',
  'sourceIssueId',
  'sourceOwnerEmail',
  'sourceOwnerId',
];
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function validAssetIdentity(file) {
  return (
    Object.keys(file).sort().join(',') === fileKeys.join(',') &&
    [file.id, file.sourceIssueId, file.sourceOwnerId].every(uuid) &&
    typeof file.sourceOwnerEmail === 'string' &&
    file.sourceOwnerEmail.length <= 254
  );
}
function safeOriginalFilename(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 180 &&
    Array.from(value).every(
      (char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127 && !'/\\'.includes(char),
    )
  );
}
function validAssetMetadata(file) {
  return (
    safeOriginalFilename(file.filename) &&
    typeof file.mime === 'string' &&
    Number.isInteger(file.bytes) &&
    file.bytes > 0 &&
    file.bytes <= MAX_UPLOAD &&
    hex(file.sha256) &&
    typeof file.createdAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(file.createdAt) &&
    Number.isFinite(Date.parse(file.createdAt)) &&
    new Date(file.createdAt).toISOString() === file.createdAt
  );
}
export function validateAssetRequest(input) {
  assert(
    input &&
      Object.keys(input).every((key) => topKeys.has(key)) &&
      uuid(input.source_workspace_id) &&
      uuid(input.source_native_workspace_id) &&
      hex(input.authority_sha256) &&
      hex(input.runtime_proof_sha256) &&
      (!input.plan_hash || hex(input.plan_hash)) &&
      Array.isArray(input.files) &&
      input.files.length > 0 &&
      input.files.length <= 20,
    422,
    'INVALID_ORIGIN_ASSETS',
    'Provide a bounded original-asset authority manifest',
  );
  const ids = new Set();
  for (const file of input.files) {
    assert(
      validAssetIdentity(file) && validAssetMetadata(file) && !ids.has(file.id),
      422,
      'INVALID_ORIGIN_ASSETS',
      'Original attachment identity, metadata or checksum is invalid',
    );
    ids.add(file.id);
  }
}
export async function readAssetGraph(tx, actor, input, env) {
  requirePermission(actor, 'admin');
  const member = await tx.one('SELECT role FROM memberships WHERE workspace_id=? AND user_id=?', [
    actor.workspace_id,
    actor.id,
  ]);
  requirePermission({ ...actor, role: member?.role }, 'admin');
  await assertModule(tx, actor.workspace_id, 'attachments');
  await assertOriginRuntime(tx, actor, env);
  const frames = [];
  for (const file of [...input.files].sort((a, b) => a.id.localeCompare(b.id))) {
    const mapping = await tx.one(
      "SELECT m.*,i.status AS import_status FROM linear_source_map m JOIN linear_imports i ON i.id=m.import_id AND i.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.source_workspace_id=? AND m.collection='issues' AND m.source_id=?",
      [actor.workspace_id, input.source_workspace_id, file.sourceIssueId],
    );
    const parent =
      mapping &&
      (await tx.one('SELECT * FROM issues WHERE workspace_id=? AND id=?', [
        actor.workspace_id,
        mapping.target_id,
      ]));
    assert(
      parent && mapping.import_status === 'completed',
      409,
      'ORIGIN_ASSET_PARENT_MISSING',
      'Original asset owner lacks its exact canonical issue mapping',
    );
    const uploaders = await tx.all(
      'SELECT u.id,u.email,m.role FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.workspace_id=? AND LOWER(u.email)=?',
      [actor.workspace_id, file.sourceOwnerEmail.trim().toLowerCase()],
    );
    assert(
      uploaders.length === 1,
      409,
      'ORIGIN_ASSET_UPLOADER_MISSING',
      'Original uploader must resolve to one existing workspace principal by verified email',
    );
    const existing = await tx.one('SELECT * FROM attachments WHERE id=?', [file.id]);
    frames.push({ file, mapping, parent, uploader: uploaders[0], existing });
  }
  return frames;
}
export function planAssetRows(actor, input, frames) {
  const files = frames.map(({ file, mapping, uploader, existing }) => {
    assert(
      !existing,
      409,
      'ORIGIN_ASSET_ID_OCCUPIED',
      'Original attachment UUID is already occupied without this restoration receipt',
    );
    return {
      id: file.id,
      sourceAssetId: file.id,
      sourceIssueId: file.sourceIssueId,
      sourceOwnerId: file.sourceOwnerId,
      sourceOwnerEmail: file.sourceOwnerEmail.trim().toLowerCase(),
      canonicalOwnerId: uploader.id,
      targetIssueId: mapping.target_id,
      filename: file.filename,
      mime: file.mime,
      bytes: file.bytes,
      sha256: file.sha256,
      createdAt: file.createdAt,
      objectKey: actor.workspace_id + '/origin-restored/' + file.id + '/' + file.sha256,
    };
  });
  const planHash = digest({ input: { ...input, plan_hash: null }, frames, files });
  return {
    applied: false,
    plan_hash: planHash,
    source_workspace_id: input.source_workspace_id,
    files,
  };
}
export function attachmentRow(workspace, file) {
  return {
    id: file.id,
    workspace_id: workspace,
    issue_id: file.targetIssueId,
    owner_id: file.canonicalOwnerId,
    object_key: file.objectKey,
    filename: file.filename,
    mime: file.mime,
    bytes: file.bytes,
    status: 'ready',
    created_at: file.createdAt,
  };
}
export const assetRequestHash = (input) => digest({ ...input, plan_hash: null });
export async function assetReceipt(tx, workspace, id, input, frames) {
  if (!id) return null;
  const row = await tx.one(
    "SELECT payload FROM outbox WHERE workspace_id=? AND id=? AND provider='linear' AND event='origin-assets' AND status='state'",
    [workspace, id],
  );
  if (!row) return null;
  const receipt = JSON.parse(row.payload);
  assert(
    receipt.requestHash === assetRequestHash(input) && receipt.afterGraphHash === digest(frames),
    409,
    'ORIGIN_ASSET_RECEIPT_CHANGED',
    'Restored attachment, principal or parent changed after its receipt',
  );
  return { ...receipt.result, unchanged: true };
}
export async function insertRestoredAttachments(tx, workspace, files) {
  for (const file of files) {
    const row = attachmentRow(workspace, file),
      keys = Object.keys(row);
    await tx.exec(
      'INSERT INTO attachments(' +
        keys.join(',') +
        ') VALUES(' +
        keys.map(() => '?').join(',') +
        ')',
      Object.values(row),
    );
  }
}
export async function recordAssetReceipt(tx, actor, input, plan, actualFrames, id, stamp) {
  const result = { ...plan, applied: true, receipt_id: id, actor_id: actor.id, appliedAt: stamp };
  await tx.exec(
    "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'linear','origin-assets',?,'state',0,?,?)",
    [
      id,
      actor.workspace_id,
      canonical({
        requestHash: assetRequestHash(input),
        source_workspace_id: input.source_workspace_id,
        source_native_workspace_id: input.source_native_workspace_id,
        authoritySha256: input.authority_sha256,
        runtimeProofSha256: input.runtime_proof_sha256,
        files: plan.files,
        afterGraphHash: digest(actualFrames),
        result,
      }),
      stamp,
      stamp,
    ],
  );
  return result;
}
