import { assert, requirePermission } from '../../core/errors.mjs';
import { now, sha256 } from '../../core/crypto.mjs';
import { digest, targetId } from '../../../imports/linear-source.mjs';
import { inspectFile } from '../attachments/service.mjs';
import { lockOriginRecords } from './service.mjs';
import {
  validateAssetRequest,
  readAssetGraph,
  planAssetRows,
  assetReceipt,
  recordAssetReceipt,
  insertRestoredAttachments,
  attachmentRow,
} from './asset-plan.mjs';

async function readSourceBytes(input, loadBytes) {
  const bytes = new Map();
  for (const file of input.files) {
    const content = Buffer.from(await loadBytes(file.id));
    assert(
      content.length === file.bytes && sha256(content) === file.sha256,
      422,
      'ORIGIN_ASSET_BYTES_MISMATCH',
      'Recovered bytes differ from the exact source checksum or size',
    );
    inspectFile(content, file.mime);
    bytes.set(file.id, content);
  }
  return bytes;
}
function downloadedBytes(result) {
  assert(
    result.bytes,
    502,
    'ORIGIN_ASSET_READBACK_MISMATCH',
    'Restoration requires direct private storage byte readback',
  );
  return Buffer.from(result.bytes);
}
async function verifyStored(storage, file) {
  const result = await storage.download(file.objectKey, file.mime, file.filename);
  const content = downloadedBytes(result);
  assert(
    content.length === file.bytes && sha256(content) === file.sha256,
    502,
    'ORIGIN_ASSET_READBACK_MISMATCH',
    'Private canonical object readback differs from the recovered original',
  );
}
async function inspectPlan(db, actor, input, env, receiptId) {
  return db.transaction(
    async (tx) => {
      const frames = await readAssetGraph(tx, actor, input, env);
      const previous = await assetReceipt(tx, actor.workspace_id, receiptId, input, frames);
      return {
        frames,
        plan: previous ?? planAssetRows(actor, input, frames),
        previous: Boolean(previous),
      };
    },
    { readOnly: true },
  );
}
function verifyInsertedMetadata(workspace, plan, before, actual) {
  const parents = (frames) => frames.map((frame) => ({ ...frame, existing: null }));
  assert(
    digest(parents(actual)) === digest(parents(before)),
    409,
    'ORIGIN_ASSET_READBACK_MISMATCH',
    'Attachment insertion changed protected parent, principal or mapping metadata',
  );
  for (const file of plan.files) {
    const expected = attachmentRow(workspace, file);
    const row = actual.find((frame) => frame.file.id === file.id)?.existing;
    assert(
      row &&
        digest(Object.fromEntries(Object.keys(expected).map((key) => [key, row[key]]))) ===
          digest(expected),
      409,
      'ORIGIN_ASSET_READBACK_MISMATCH',
      'Restored attachment readback differs from its exact intended metadata',
    );
  }
}
async function commitAssets(db, actor, input, env, expected, receiptId) {
  return db.transaction(async (tx) => {
    if (tx.dialect === 'postgres') await tx.exec('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await lockOriginRecords(tx, actor.workspace_id);
    if (tx.dialect === 'postgres')
      await tx.exec('LOCK TABLE memberships,users IN SHARE ROW EXCLUSIVE MODE');
    const frames = await readAssetGraph(tx, actor, input, env);
    const previous = await assetReceipt(tx, actor.workspace_id, receiptId, input, frames);
    if (previous) return previous;
    assert(
      digest(frames) === digest(expected.frames),
      409,
      'ORIGIN_ASSET_PLAN_CHANGED',
      'Asset owner, principal or mapping changed during the file transfer',
    );
    const plan = planAssetRows(actor, input, frames);
    assert(
      plan.plan_hash === input.plan_hash,
      409,
      'ORIGIN_ASSET_PLAN_CHANGED',
      'Asset plan changed after preview',
    );
    await insertRestoredAttachments(tx, actor.workspace_id, plan.files);
    const actual = await readAssetGraph(tx, actor, input, env);
    verifyInsertedMetadata(actor.workspace_id, plan, frames, actual);
    return recordAssetReceipt(tx, actor, input, plan, actual, receiptId, now());
  });
}
/** Restores proven historical files only; parent state, activity and queues are preserved. */
export async function restoreOriginAssets({ db, storage, actor, input, env, loadBytes }) {
  requirePermission(actor, 'admin');
  assert(
    storage?.kind === 'blob',
    503,
    'ORIGIN_ASSET_STORAGE_MISMATCH',
    'Original-file restoration requires the configured canonical private Blob adapter',
  );
  validateAssetRequest(input);
  const receiptId = input.plan_hash
    ? targetId(actor.workspace_id, input.source_workspace_id, 'origin-assets', input.plan_hash)
    : null;
  const observed = await inspectPlan(db, actor, input, env, receiptId);
  const bytes = await readSourceBytes(input, loadBytes);
  if (!input.plan_hash) return observed.plan;
  assert(
    observed.plan.plan_hash === input.plan_hash,
    409,
    'ORIGIN_ASSET_PLAN_CHANGED',
    'Asset plan changed after preview',
  );
  for (const file of observed.plan.files) {
    if (!observed.previous) await storage.put(file.objectKey, bytes.get(file.id), file.mime);
    await verifyStored(storage, file);
  }
  return commitAssets(db, actor, input, env, observed, receiptId);
}
