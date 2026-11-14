/** Pure plans and readback reconciliation; this module never sends API requests. */
import { openSync, appendFileSync, closeSync } from 'node:fs';
import { canonical, digest, uuid } from '../../../packages/imports/linear-source.mjs';

const FIELDS = {
  'linear.comment': ['body', 'commentUpdate'],
  'linear.projectLink': ['url', 'entityExternalLinkUpdate'],
  'linear.attachment': ['url', 'attachmentCreate'],
};
const EDIT_METADATA = new Set(['updated_at', 'updatedAt', 'editedAt']);
const ATTACHMENT_FIELDS = ['title', 'subtitle', 'metadata', 'groupBySource'];
class PlanError extends Error {}
function requireValue(condition, message) {
  if (!condition) throw new PlanError(message);
}
const same = (a, b) => canonical(a) === canonical(b);
function identity(value) {
  requireValue(uuid(value), 'Entity identity must be a UUID');
  return value.toLowerCase();
}
const seal = (plan) => ({ ...plan, planHash: digest(plan) });
function checkPlan(plan) {
  requireValue(plan && typeof plan === 'object' && !Array.isArray(plan), 'Plan must be an object');
  const { planHash, ...body } = plan;
  requireValue(planHash === digest(body), 'Plan hash mismatch');
  requireValue(Object.hasOwn(FIELDS, plan.kind), 'Unknown plan kind');
}
const parentId = (row) => row.issueId ?? row.issue?.id ?? null;
function attachmentBusiness(row) {
  return {
    id: row.id ?? null,
    issueId: parentId(row),
    ...Object.fromEntries(ATTACHMENT_FIELDS.map((key) => [key, row[key] ?? null])),
    url: row.url ?? null,
  };
}
function replacementId(context, original, url) {
  const bytes = Buffer.from(
    digest([context.organizationId, 'origin-resource', original.id, url]),
    'hex',
  ).subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}
function matchingResources(rows, issueId, url) {
  requireValue(Array.isArray(rows), 'A complete fresh resource collection is required');
  return rows.filter((row) => row.url === url && parentId(row) === issueId);
}
function planAttachment(plan, data) {
  const { original, desired, context } = data,
    issueId = identity(parentId(original));
  requireValue(
    typeof original.groupBySource === 'boolean',
    'Original resource grouping must be read from Linear',
  );
  requireValue(
    original.source == null,
    'Integration-sourced resources require a separate provenance-preserving plan',
  );
  const expected = { ...attachmentBusiness(original), url: desired.url };
  const existing = matchingResources(data.existing, issueId, desired.url);
  requireValue(existing.length <= 1, 'Duplicate canonical attachment resources');
  let id = replacementId(context, original, desired.url);
  let createInput = {
    id,
    issueId,
    ...Object.fromEntries(ATTACHMENT_FIELDS.map((key) => [key, original[key] ?? null])),
    url: desired.url,
  };
  if (existing.length) {
    id = identity(existing[0].id);
    requireValue(
      same(attachmentBusiness(existing[0]), { ...expected, id }),
      'Existing canonical resource has conflicting metadata',
    );
    createInput = null;
  }
  requireValue(id !== original.id, 'Resource replacement must have a distinct identity');
  return seal({
    ...plan,
    status: 'planned',
    oldId: original.id,
    replacementId: id,
    createInput,
    replacementBusiness: { ...expected, id },
  });
}
function makePlan(data) {
  const { kind, context, original, desired } = data;
  requireValue(Object.hasOwn(FIELDS, kind), 'Unsupported entity');
  identity(context.organizationId);
  identity(context.workspaceId);
  identity(original.id);
  const [field, mutation] = FIELDS[kind];
  requireValue(
    Object.keys(desired).length === 1 &&
      Object.hasOwn(desired, field) &&
      typeof desired[field] === 'string',
    'Origin maintenance permits only the designated text field',
  );
  requireValue(typeof original[field] === 'string', 'Original text field required');
  const plan = {
    kind,
    id: original.id,
    context,
    original,
    desired,
    beforeHash: digest(original),
    afterTextHash: digest(desired[field]),
    mutation,
  };
  if (kind === 'linear.attachment') return planAttachment(plan, data);
  return seal({
    ...plan,
    payload: { ...desired },
    status: 'planned',
  });
}
function guardOriginal(plan, fresh) {
  checkPlan(plan);
  requireValue(plan.status !== 'held', 'Held records require the authorized maintenance path');
  requireValue(same(fresh, plan.original), 'Record changed after the plan');
}
function guard(plan, fresh, existing) {
  guardOriginal(plan, fresh);
  if (plan.kind === 'linear.attachment') {
    const matches = matchingResources(existing, parentId(plan.original), plan.desired.url);
    if (plan.createInput)
      requireValue(
        matches.length === 0,
        'Canonical resource appeared after planning; replan before any create',
      );
    else
      requireValue(
        matches.length === 1 && same(attachmentBusiness(matches[0]), plan.replacementBusiness),
        'Canonical resource changed after planning',
      );
  }
  return { status: 'guarded', planHash: plan.planHash };
}
function verify(plan, actual) {
  checkPlan(plan);
  requireValue(plan.kind !== 'linear.attachment', 'Use attachment reconciliation');
  const expected = { ...plan.original, ...plan.desired };
  requireValue(
    actual && typeof actual === 'object' && !Array.isArray(actual),
    'Readback is missing',
  );
  const clean = (row) =>
    Object.fromEntries(Object.entries(row).filter(([key]) => !EDIT_METADATA.has(key)));
  requireValue(
    same(clean(actual), clean(expected)),
    'Readback differs from the exact intended record',
  );
  return { status: 'verified', planHash: plan.planHash, afterHash: digest(actual) };
}
function reconcile(plan, actual) {
  checkPlan(plan);
  if (same(actual, plan.original)) return { status: 'not-applied', planHash: plan.planHash };
  return { ...verify(plan, actual), status: 'verified-reconciled' };
}
function reconcileAttachment(plan, old, replacement) {
  checkPlan(plan);
  requireValue(plan.kind === 'linear.attachment', 'Attachment plan required');
  if (old != null) guardOriginal(plan, old);
  if (replacement == null) {
    requireValue(old != null, 'Both original and replacement resources are missing');
    return { status: 'not-applied', planHash: plan.planHash };
  }
  requireValue(
    same(attachmentBusiness(replacement), plan.replacementBusiness),
    'Replacement readback does not match its exact business fields',
  );
  return {
    status: old != null ? 'replacement-verified-ready-to-delete' : 'verified-reconciled',
    planHash: plan.planHash,
    oldId: plan.oldId,
    replacementId: plan.replacementId,
    replacementHash: digest(replacement),
  };
}
export function dispatchEntityPlan(data) {
  switch (data.action) {
    case 'plan':
      return makePlan(data);
    case 'guard':
      return guard(data.plan, data.fresh, data.existing);
    case 'verify':
      return verify(data.plan, data.actual);
    case 'reconcile':
      return reconcile(data.plan, data.actual);
    case 'reconcileAttachment':
      return reconcileAttachment(data.plan, data.old, data.replacement);
    default:
      throw new PlanError('Unknown operation');
  }
}
async function main() {
  const path =
    '/tmp/tasks-origin-entity-' +
    new Date().toISOString().replace(/[:.]/g, '-') +
    '-' +
    process.pid +
    '.log';
  const log = openSync(path, 'wx', 0o600);
  const record = (value) => appendFileSync(log, JSON.stringify(value) + '\n');
  process.stderr.write('Log: ' + path + '\n');
  try {
    record({ stage: 'start' });
    const chunks = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      length += chunk.length;
      requireValue(length <= 16_000_000, 'Operator input exceeds its bounded size');
      chunks.push(Buffer.from(chunk));
    }
    const result = dispatchEntityPlan(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    process.stdout.write(JSON.stringify(result) + '\n');
    record({ stage: 'complete', status: result.status });
  } catch (error) {
    const message = error instanceof PlanError ? error.message : 'Invalid operator input';
    record({ stage: 'failed', message });
    process.stdout.write(JSON.stringify({ error: message }) + '\n');
    process.exitCode = 1;
  } finally {
    closeSync(log);
    process.stderr.write('Log: ' + path + '\n');
  }
}
if (import.meta.main) await main();
