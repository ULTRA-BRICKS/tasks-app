import { assert } from '../../core/errors.mjs';
import { digest, uuid } from '../../../imports/linear-source.mjs';
import { TASK_CODE_PATTERN } from '../linear-numbering/history.mjs';

export const ORIGIN_FIELDS = Object.freeze({
  issues: 'description',
  comments: 'body',
  external_links: 'url',
});
export const OLD_ORIGIN = 'https://tasks-ultrabricks.vercel.app';
export const NEW_ORIGIN = 'https://tasks.glide.vc';
const requestKeys = new Set([
  'source_workspace_id',
  'authority_sha256',
  'runtime_proof_sha256',
  'records',
  'original_identities',
  'asset_receipts',
  'plan_hash',
]);
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function validateSelectedRecords(records) {
  const seen = new Set();
  for (const row of records) {
    const key = row.table + ':' + row.id;
    assert(
      Object.keys(row).sort().join(',') === 'id,table' &&
        Object.hasOwn(ORIGIN_FIELDS, row.table) &&
        uuid(row.id) &&
        !seen.has(key),
      422,
      'INVALID_ORIGIN_REQUEST',
      'Select distinct supported text records',
    );
    seen.add(key);
  }
}
function validOriginalAuthority(row, organization) {
  return (
    Object.keys(row).sort().join(',') === 'code,organizationId,sourceId,targetId' &&
    ['organizationId', 'sourceId', 'targetId'].every((key) => uuid(row[key])) &&
    row.organizationId.toLowerCase() === organization.toLowerCase() &&
    new RegExp(TASK_CODE_PATTERN).test(row.code)
  );
}
export function validateOriginRequest(input) {
  assert(
    input &&
      Object.keys(input).every((key) => requestKeys.has(key)) &&
      uuid(input.source_workspace_id) &&
      hex(input.authority_sha256) &&
      hex(input.runtime_proof_sha256) &&
      (!input.plan_hash || hex(input.plan_hash)) &&
      Array.isArray(input.records) &&
      input.records.length > 0 &&
      input.records.length <= 500 &&
      Array.isArray(input.original_identities) &&
      input.original_identities.length <= 2000 &&
      Array.isArray(input.asset_receipts ?? []) &&
      (input.asset_receipts ?? []).length <= 50,
    422,
    'INVALID_ORIGIN_REQUEST',
    'Provide a bounded origin-maintenance snapshot and proof hashes',
  );
  validateSelectedRecords(input.records);
  for (const row of input.original_identities)
    assert(
      validOriginalAuthority(row, input.source_workspace_id),
      422,
      'INVALID_ORIGIN_REQUEST',
      'Original signed authorities must belong to the selected organization',
    );
  const receipts = input.asset_receipts ?? [];
  assert(
    receipts.every(uuid) && new Set(receipts).size === receipts.length,
    422,
    'INVALID_ORIGIN_REQUEST',
    'Asset receipts must be distinct UUIDs',
  );
}
export async function readOriginRows(tx, workspace, selectors) {
  const result = [];
  for (const table of Object.keys(ORIGIN_FIELDS)) {
    const ids = selectors
      .filter((row) => row.table === table)
      .map((row) => row.id)
      .sort();
    if (!ids.length) continue;
    const rows = await tx.all(
      'SELECT * FROM ' +
        table +
        ' WHERE workspace_id=? AND id IN (' +
        ids.map(() => '?').join(',') +
        ') ORDER BY id',
      [workspace, ...ids],
    );
    assert(
      rows.length === ids.length,
      404,
      'ORIGIN_RECORD_MISSING',
      'An origin-maintenance record is absent from this workspace',
    );
    for (const row of rows) result.push({ table, row });
  }
  assert(
    Buffer.byteLength(JSON.stringify(result)) <= 16000000,
    422,
    'ORIGIN_SNAPSHOT_TOO_LARGE',
    'Use a smaller maintenance batch',
  );
  return result;
}
export async function readOriginGraph(tx, workspace, input) {
  const mappings = await tx.all(
    "SELECT m.*,i.status AS import_status FROM linear_source_map m JOIN linear_imports i ON i.id=m.import_id AND i.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.source_workspace_id=? AND m.collection IN ('issues','projects') ORDER BY m.collection,m.source_id LIMIT 20001",
    [workspace, input.source_workspace_id],
  );
  assert(
    mappings.length > 0 && mappings.every((row) => row.import_status === 'completed'),
    409,
    'ORIGIN_SOURCE_MISMATCH',
    'The source organization must have completed native mappings',
  );
  assert(mappings.length <= 20000, 422, 'ORIGIN_MAPPING_BUDGET', 'Source mapping budget exceeded');
  const seen = new Set();
  for (const row of mappings) {
    const key = row.collection + ':' + row.target_id;
    assert(
      !seen.has(key),
      409,
      'ORIGIN_MAPPING_AMBIGUOUS',
      'Multiple source identities map to the same canonical record',
    );
    seen.add(key);
  }
  return { mappings, rows: await readOriginRows(tx, workspace, input.records) };
}
export function sourceUrl(mapping) {
  return mapping.collection === 'issues'
    ? NEW_ORIGIN +
        '/tasks/source/linear/' +
        mapping.source_workspace_id.toLowerCase() +
        '/' +
        mapping.source_id.toLowerCase()
    : NEW_ORIGIN + '/projects/' + mapping.target_id;
}
export function mappedOriginUrls(mappings, authorities) {
  const urls = {
      [OLD_ORIGIN]: NEW_ORIGIN,
      [OLD_ORIGIN + '/']: NEW_ORIGIN + '/',
      [OLD_ORIGIN + '/api/webhooks/linear']: NEW_ORIGIN + '/api/webhooks/linear',
    },
    ambiguous = new Set();
  const put = (path, to) => {
    const from = OLD_ORIGIN + path;
    if (ambiguous.has(from)) return;
    if (urls[from] && urls[from] !== to) {
      delete urls[from];
      ambiguous.add(from);
    } else urls[from] = to;
  };
  const issues = new Map();
  for (const row of mappings) {
    if (row.collection === 'issues') issues.set(row.source_id.toLowerCase(), row);
  }
  for (const row of authorities) {
    const mapping = issues.get(row.sourceId.toLowerCase());
    if (!mapping) continue;
    put('/tasks/' + row.code, sourceUrl(mapping));
    put('/issues/' + row.targetId, sourceUrl(mapping));
    put('/tasks/' + row.targetId, sourceUrl(mapping));
    put('/issues/' + row.code, sourceUrl(mapping));
  }
  return { urls, ambiguous: [...ambiguous].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}
export async function addRestoredAssetUrls(tx, workspace, input, graph, urls) {
  const proofs = [];
  for (const id of input.asset_receipts ?? []) {
    const stored = await tx.one(
      "SELECT payload FROM outbox WHERE workspace_id=? AND id=? AND provider='linear' AND event='origin-assets' AND status='state'",
      [workspace, id],
    );
    assert(
      stored,
      409,
      'ORIGIN_ASSET_PROOF_MISSING',
      'A verified asset restoration receipt is required',
    );
    const proof = JSON.parse(stored.payload);
    assert(
      proof.source_workspace_id === input.source_workspace_id && Array.isArray(proof.files),
      409,
      'ORIGIN_ASSET_PROOF_MISMATCH',
      'Asset receipt belongs to another source',
    );
    const rows = [];
    for (const file of proof.files) {
      const mapping = graph.mappings.find(
        (row) => row.collection === 'issues' && row.source_id === file.sourceIssueId,
      );
      const row = await tx.one('SELECT * FROM attachments WHERE workspace_id=? AND id=?', [
        workspace,
        file.id,
      ]);
      assert(
        mapping &&
          row &&
          row.issue_id === mapping.target_id &&
          row.issue_id === file.targetIssueId &&
          row.status === 'ready' &&
          row.id === file.sourceAssetId &&
          row.mime === file.mime &&
          Number(row.bytes) === file.bytes &&
          row.object_key === file.objectKey,
        409,
        'ORIGIN_ASSET_CHANGED',
        'Restored attachment metadata or owner mapping changed',
      );
      urls[OLD_ORIGIN + '/api/v1/attachments/' + file.sourceAssetId + '/content'] =
        NEW_ORIGIN + '/api/v1/attachments/' + row.id + '/content';
      rows.push(row);
    }
    proofs.push({ id, proofHash: digest(proof), rows });
  }
  return proofs;
}
