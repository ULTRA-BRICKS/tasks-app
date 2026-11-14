import { assert, requirePermission } from '../../core/errors.mjs';
import { now } from '../../core/crypto.mjs';
import { canonical, digest, targetId } from '../../../imports/linear-source.mjs';
import { applyReferenceEdits } from '../linear-numbering/apply.mjs';
import { NEW_ORIGIN, validateOriginRequest, readOriginGraph, readOriginRows } from './graph.mjs';
import { planOriginChanges } from './plan.mjs';

export async function assertOriginRuntime(tx, actor, env) {
  assert(
    actor.workspace_id === env.LINEAR_SYNC_WORKSPACE_ID,
    403,
    'ORIGIN_WORKSPACE_MISMATCH',
    'Only the configured canonical workspace can be maintained',
  );
  assert(
    env.APP_URL?.replace(/\/$/, '') === NEW_ORIGIN &&
      typeof env.LINEAR_WEBHOOK_SECRET === 'string' &&
      env.LINEAR_WEBHOOK_SECRET.length >= 16,
    503,
    'ORIGIN_RUNTIME_MISMATCH',
    'Canonical origin and the configured provider signing key are required',
  );
  const config = await tx.one(
    "SELECT enabled,config FROM module_settings WHERE workspace_id=? AND module='linear'",
    [actor.workspace_id],
  );
  const active = await tx.one(
    "SELECT id FROM outbox WHERE workspace_id=? AND provider='linear' AND status='processing' LIMIT 1",
    [actor.workspace_id],
  );
  assert(
    !active && (!config || (!config.enabled && JSON.parse(config.config).enabled !== true)),
    409,
    'ORIGIN_WRITER_ACTIVE',
    'Pause synchronization and drain claimed jobs before origin maintenance',
  );
}
export async function lockOriginRecords(tx, workspace) {
  await tx.lock(workspace);
  if (tx.dialect === 'postgres') {
    await tx.exec("SET LOCAL lock_timeout='5s'");
    await tx.exec(
      'LOCK TABLE issues,comments,external_links,attachments,linear_source_map,linear_imports,module_settings,outbox,memberships,users IN SHARE ROW EXCLUSIVE MODE',
    );
  }
}
async function previousReceipt(tx, workspace, receiptId, input) {
  const row = await tx.one(
    "SELECT payload FROM outbox WHERE workspace_id=? AND id=? AND provider='linear' AND event='origin-maintenance' AND status='state'",
    [workspace, receiptId],
  );
  if (!row) return null;
  const receipt = JSON.parse(row.payload);
  assert(
    receipt.requestHash === digest({ ...input, plan_hash: null }),
    409,
    'ORIGIN_PLAN_CHANGED',
    'Completed receipt belongs to another request',
  );
  const graph = await readOriginGraph(tx, workspace, input);
  assert(
    digest(graph.mappings) === receipt.mappingDigest,
    409,
    'ORIGIN_RECEIPT_CHANGED',
    'Source mappings changed after the recorded operation',
  );
  const current = graph.rows;
  assert(
    digest(current) === receipt.afterRowsHash,
    409,
    'ORIGIN_RECEIPT_CHANGED',
    'A maintained record changed after the recorded operation',
  );
  return { ...receipt.result, unchanged: true };
}
async function persistOriginChanges(tx, actor, input, graph, plan, result, receiptId) {
  const stamp = now();
  await applyReferenceEdits(tx, actor.workspace_id, plan.changes, new Set(), stamp);
  const expected = graph.rows.map((item) => {
    const change = plan.changes.find(
      (candidate) => candidate.table === item.table && candidate.id === item.row.id,
    );
    if (!change) return item;
    return {
      table: item.table,
      row: {
        ...item.row,
        [change.field]: change.after,
        ...(item.row.version == null ? {} : { version: item.row.version + 1, updated_at: stamp }),
      },
    };
  });
  const actual = await readOriginRows(tx, actor.workspace_id, input.records);
  assert(
    digest(actual) === digest(expected),
    409,
    'ORIGIN_READBACK_MISMATCH',
    'Origin edit changed unexpected metadata',
  );
  const applied = { ...result, applied: true, appliedAt: stamp, actor_id: actor.id };
  await tx.exec(
    "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'linear','origin-maintenance',?,'state',0,?,?)",
    [
      receiptId,
      actor.workspace_id,
      canonical({
        requestHash: digest({ ...input, plan_hash: null }),
        authoritySha256: input.authority_sha256,
        runtimeProofSha256: input.runtime_proof_sha256,
        mappingDigest: plan.mappingDigest,
        beforeRowsHash: digest(graph.rows),
        afterRowsHash: digest(actual),
        changes: plan.changes,
        assetProofs: plan.assetProofs,
        result: applied,
      }),
      stamp,
      stamp,
    ],
  );
  return applied;
}
/** Origin-only admin domain operation; never dispatches ordinary mutation events. */
export async function originMaintenance(tx, actor, input, env) {
  requirePermission(actor, 'admin');
  validateOriginRequest(input);
  if (input.plan_hash) await lockOriginRecords(tx, actor.workspace_id);
  await assertOriginRuntime(tx, actor, env);
  const membership = await tx.one(
    'SELECT role FROM memberships WHERE workspace_id=? AND user_id=?',
    [actor.workspace_id, actor.id],
  );
  requirePermission({ ...actor, role: membership?.role }, 'admin');
  const receiptId = input.plan_hash
    ? targetId(actor.workspace_id, input.source_workspace_id, 'origin-maintenance', input.plan_hash)
    : null;
  if (receiptId) {
    const previous = await previousReceipt(tx, actor.workspace_id, receiptId, input);
    if (previous) return previous;
  }
  const graph = await readOriginGraph(tx, actor.workspace_id, input);
  const plan = await planOriginChanges(tx, actor.workspace_id, graph, input, env);
  const planHash = digest({ request: { ...input, plan_hash: null }, graph, plan });
  const result = {
    applied: false,
    plan_hash: planHash,
    mapping_digest: plan.mappingDigest,
    changes: plan.changes,
    recordsChecked: graph.rows.length,
    recordsChanged: plan.changes.length,
  };
  if (!input.plan_hash) return result;
  assert(
    planHash === input.plan_hash,
    409,
    'ORIGIN_PLAN_CHANGED',
    'A record, mapping or proof changed after preview',
  );
  return persistOriginChanges(tx, actor, input, graph, plan, result, receiptId);
}
