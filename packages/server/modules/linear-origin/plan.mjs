import { assert, AppError } from '../../core/errors.mjs';
import { digest } from '../../../imports/linear-source.mjs';
import { transformOriginText } from './transform.mjs';
import { ORIGIN_FIELDS, mappedOriginUrls, addRestoredAssetUrls } from './graph.mjs';

function primaryIdentity(text) {
  if (!text.startsWith('> **Managed in Tasks-app**')) return null;
  const match =
    /#tasks-linear-migration-v1\.([0-9a-f-]+)\.([0-9a-f-]+)\.([0-9a-f-]+)\.([A-Z0-9-]+)\.[a-f0-9]{64}/i.exec(
      text.slice(0, 8192),
    );
  assert(match, 409, 'ORIGIN_TRANSFORM_REJECTED', 'Managed header lacks a bounded signed identity');
  return Object.fromEntries(
    ['organizationId', 'sourceId', 'targetId', 'code'].map((key, index) => [key, match[index + 1]]),
  );
}
async function planRow(item, input, env, urls, canonicalIdentities, containers) {
  const { table, row } = item,
    field = ORIGIN_FIELDS[table],
    before = row[field];
  assert(typeof before === 'string', 409, 'ORIGIN_TEXT_MISSING', 'Selected text field is missing');
  const expected = primaryIdentity(before);
  const own = containers.get(row.id);
  if (expected && table === 'issues')
    assert(
      own &&
        own.source_id.toLowerCase() === expected.sourceId.toLowerCase() &&
        own.source_workspace_id.toLowerCase() === expected.organizationId.toLowerCase(),
      409,
      'ORIGIN_CONTAINER_MISMATCH',
      'Managed header belongs to another canonical task',
    );
  let transformed;
  try {
    transformed = await transformOriginText({
      description: before,
      expected,
      secret: env.LINEAR_WEBHOOK_SECRET,
      allowedIdentities: input.original_identities,
      canonicalIdentities,
      businessUrlMap: urls,
      stripPrimary: table === 'issues',
      containingTaskId: row.id,
    });
  } catch (error) {
    throw new AppError(
      409,
      'ORIGIN_TRANSFORM_REJECTED',
      'Signed identity or URL authority rejected the origin plan',
      {
        table,
        id: row.id,
        causeCode: error.code ?? null,
        reason: String(error.message).slice(0, 160),
      },
    );
  }
  assert(
    !/tasks-ultrabricks\.vercel\.app/i.test(transformed.description),
    409,
    'ORIGIN_REFERENCE_UNRESOLVED',
    'A retired reference remains; provide its verified identity before mutation',
    { table, id: row.id },
  );
  return {
    table,
    id: row.id,
    field,
    version: row.version ?? null,
    before,
    after: transformed.description,
    rowHash: digest(row),
    beforeHash: digest(before),
    afterHash: digest(transformed.description),
    primaryRemoved: transformed.primaryRemoved,
    businessBeforeHash: transformed.businessBeforeHash,
    businessAfterHash: transformed.businessAfterHash,
    changedTuples: transformed.changedTuples,
    businessReplacements: transformed.businessReplacements,
  };
}
export async function planOriginChanges(tx, workspace, graph, input, env) {
  const { urls, ambiguous } = mappedOriginUrls(graph.mappings, input.original_identities);
  const assetProofs = await addRestoredAssetUrls(tx, workspace, input, graph, urls);
  const issues = graph.mappings.filter((mapping) => mapping.collection === 'issues');
  const canonicalIdentities = issues.map((mapping) => ({
    organizationId: mapping.source_workspace_id,
    sourceId: mapping.source_id,
    targetId: mapping.target_id,
  }));
  const containers = new Map(issues.map((mapping) => [mapping.target_id, mapping]));
  const changes = [];
  for (const item of graph.rows) {
    const change = await planRow(item, input, env, urls, canonicalIdentities, containers);
    if (change.before !== change.after) changes.push(change);
  }
  return { changes, assetProofs, ambiguousUrls: ambiguous, mappingDigest: digest(graph.mappings) };
}
