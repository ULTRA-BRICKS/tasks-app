import {
  insist,
  WORKSPACE,
  ORGANIZATION,
  PROVIDER_VIEWER,
  ORIGINAL_WORKSPACE,
  assertProviderPrincipal,
} from './selected-import-common.mjs';

export { ORIGINAL_WORKSPACE } from './selected-import-common.mjs';
export const LABEL_GRAPHQL_SELECTION =
  'id name color description createdAt updatedAt archivedAt team{id}';
export const GRAPHQL_SELECTION =
  'id identifier number title description createdAt updatedAt archivedAt url priority trashed estimate dueDate sortOrder team{id} state{id} creator{id} assignee{id} project{id} cycle{id} projectMilestone{id} parent{id} documentContent{id contentState} labels(first:50){nodes{id}pageInfo{hasNextPage}}';
const CORRECTION_SOURCE = '02c45d8e-54b4-4a96-a47b-d6d59364fc85';
const CORRECTION_TARGET = '2b83bef0-b9bb-4cb1-b311-8a10d4322271';

export function sourceForImport(raw) {
  insist(
    raw?.labels?.pageInfo?.hasNextPage === false && Array.isArray(raw.labels.nodes),
    'Current source label selection is incomplete',
  );
  const { labels, ...record } = raw;
  return { ...record, labelIds: labels.nodes.map((label) => label.id) };
}

export function migrationClaims(body) {
  const claims = [];
  const lines = String(body ?? '').split('\n');
  let offset = 0;
  for (const line of lines) {
    const plain = /^Migrated from Linear ([A-Z][A-Z0-9]*-[1-9][0-9]*)\s*$/.exec(line);
    const linked =
      /^Migrated from (?:Linear \[|\[Linear )([A-Z][A-Z0-9]*-[1-9][0-9]*)\]\((https:\/\/linear\.app\/[^)\s]+)\)\s*$/.exec(
        line,
      );
    const match = plain ?? linked;
    if (match) {
      const linkMatches = !linked || new URL(linked[2]).pathname.split('/')[3] === linked[1];
      claims.push({ code: match[1], offset, line, linkMatches });
    }
    offset += line.length + 1;
  }
  return claims;
}

function verifyFrameDigests(row, published) {
  for (const [name, field] of [
    ['source', 'sourceDigest'],
    ['sourceGraphql', 'sourceGraphqlDigest'],
    ['nativeRow', 'nativeRowDigest'],
    ['originalAuthority', 'originalAuthorityDigest'],
    ['originalNativeRecord', 'originalNativeRecordDigest'],
  ])
    insist(published.digest(row[name]) === row[field], 'Evidence frame digest changed: ' + name);
  insist(
    published.digest(sourceForImport(row.sourceGraphql)) === row.sourceDigest,
    'Source adapter changed imported record values',
  );
}

function verifyOriginalIdentity(row) {
  const original = row.originalAuthority;
  const native = row.originalNativeRecord;
  insist(
    original.sourceWorkspaceId === ORGANIZATION &&
      original.sourceId === row.sourceId &&
      original.originalTargetWorkspaceId === ORIGINAL_WORKSPACE &&
      original.originalTaskCode === row.sourceCode,
    'Original source authority does not prove this source identity',
  );
  insist(
    native.sourceWorkspaceId === ORGANIZATION &&
      native.sourceId === row.sourceId &&
      native.originalTargetId === original.originalTargetId &&
      native.issue.id === original.originalTargetId &&
      native.issue.workspace_id === ORIGINAL_WORKSPACE &&
      native.issue.key === row.sourceCode,
    'Original native frame does not match its verified source mapping',
  );
}

function verifyNativeDeclaration(row) {
  const claims = migrationClaims(row.nativeRow.description);
  insist(
    claims.length === 1 &&
      claims[0].offset < 500 &&
      claims[0].code === row.sourceCode &&
      claims[0].linkMatches,
    'Native target needs one early exact migration declaration',
  );
  insist(
    row.claim.nativeId === row.nativeId &&
      row.claim.code === row.sourceCode &&
      row.claim.offset === claims[0].offset,
    'Claim evidence does not match the native body',
  );
}

function verifySourceCorrection(row, published) {
  insist(
    row.sourceId === CORRECTION_SOURCE &&
      row.nativeId === CORRECTION_TARGET &&
      row.sourceCode === 'GL-513' &&
      row.nativeCode === 'GL-518',
    'This correction predicate covers only the independently reviewed GL-513 identity',
  );
  const url = 'https://tasks.glide.vc/issues/' + CORRECTION_TARGET;
  const text =
    'Tracking correction: the implementation is tracked in [GL-518](<' +
    url +
    '>) in Tasks. This Linear record was created through the old default backend and is cancelled as duplicate tracking; no acceptance or deployment is claimed here.';
  const body = row.source.description ?? '';
  insist(
    Number.isInteger(row.claim.offset) &&
      row.claim.offset >= 0 &&
      row.claim.text === text &&
      row.claim.url === url &&
      body.indexOf(text) === row.claim.offset &&
      body.lastIndexOf(text) === row.claim.offset,
    'Source correction must uniquely name the exact canonical UUID',
  );
  const proof = row.claim.rootEvidence;
  insist(
    published.digest(proof) === row.claim.rootEvidenceDigest &&
      proof.sourceId === row.sourceId &&
      proof.nativeId === row.nativeId &&
      proof.sourceExplicitCanonicalTargetUrl === url &&
      proof.sourceBodySha256 === published.hashText(body) &&
      proof.nativeBodySha256 === published.hashText(row.nativeRow.description),
    'Independent canonical-target proof does not match current evidence',
  );
}

export function validateRecoveredRow(row, published) {
  verifyFrameDigests(row, published);
  insist(
    row.source.id === row.sourceId &&
      row.source.identifier === row.sourceCode &&
      row.sourceGraphql.id === row.sourceId &&
      row.nativeRow.id === row.nativeId &&
      row.nativeRow.key === row.nativeCode &&
      row.nativeRow.workspace_id === WORKSPACE &&
      row.source.title === row.nativeRow.title,
    'Source and native identity fields do not agree with the selected pair',
  );
  insist(
    !row.nativeRow.deleted_at && !row.nativeRow.archived_at,
    'Recovered identity requires an active, unarchived native target',
  );
  published.linearIssueUrl(row.source.url);
  published.sourceIdentifier(row.source, true);
  verifyOriginalIdentity(row);
  if (row.evidenceType === 'native-migration-declaration') verifyNativeDeclaration(row);
  else if (row.evidenceType === 'source-canonical-tracking-correction')
    verifySourceCorrection(row, published);
  else insist(false, 'Unsupported recovered identity evidence type');
}

export function recoveredInput(selection, authority) {
  insist(
    authority.format === 'ub132-recovered-identity-evidence-v1' &&
      authority.canonicalWorkspaceId === WORKSPACE &&
      authority.originalWorkspaceId === ORIGINAL_WORKSPACE,
    'Use the complete recovered identity evidence packet',
  );
  insist(
    authority.graphqlSelection === GRAPHQL_SELECTION,
    'Source query shape differs from the reviewed operator',
  );
  const bindings = selection.items.map((item) => {
    insist(item.collection === 'issues', 'Recovered binding only accepts issue identities');
    const rows = authority.rows.filter((row) => row.sourceId === item.sourceId);
    insist(
      rows.length === 1 && rows[0].nativeId === item.targetId,
      'Selected pair is absent or ambiguous in the recovered evidence',
    );
    return rows[0];
  });
  insist(
    new Set(bindings.map((row) => row.nativeId)).size === bindings.length,
    'Distinct sources cannot share a recovered target',
  );
  return { source_workspace_id: ORGANIZATION, recovered: bindings };
}

async function queryCurrentBatch(batch, published, env, fetchFn) {
  const variables = Object.fromEntries(batch.map((row, index) => ['id' + index, row.sourceId]));
  const declarations = batch.map((_, index) => '$id' + index + ':String!').join(',');
  const fields = batch
    .map((row, index) => {
      const issue = row.collection === 'issues';
      return (
        'source' +
        index +
        ':' +
        (issue ? 'issue' : 'issueLabel') +
        '(id:$id' +
        index +
        '){' +
        (issue ? GRAPHQL_SELECTION : LABEL_GRAPHQL_SELECTION) +
        '}'
      );
    })
    .join(' ');
  return published.requestLinear(
    env,
    'query(' + declarations + '){viewer{id admin active organization{id}} ' + fields + '}',
    variables,
    { fetcher: fetchFn },
  );
}

function verifyCurrentRecord(row, raw, published) {
  insist(
    raw && (!row.rawDigest || published.digest(raw) === row.rawDigest),
    'Current source changed after the evidence packet',
  );
  const record = row.collection === 'issues' ? sourceForImport(raw) : raw;
  insist(published.digest(record) === row.sourceDigest, 'Current source adapter digest changed');
}

async function verifyCurrentRecords(rows, published, env, fetchFn) {
  insist(
    typeof env.LINEAR_API_TOKEN === 'string' && env.LINEAR_API_TOKEN.length > 0,
    'Normal Linear provider credential is required',
  );
  insist(rows.length > 0 && rows.length <= 40, 'Verify one to forty selected provider records');
  for (let offset = 0; offset < rows.length; offset += 10) {
    const batch = rows.slice(offset, offset + 10);
    const data = await queryCurrentBatch(batch, published, env, fetchFn);
    assertProviderPrincipal(data);
    for (const [index, row] of batch.entries())
      verifyCurrentRecord(row, data['source' + index], published);
  }
  return {
    observedAt: new Date().toISOString(),
    sourceCount: rows.length,
    organizationId: ORGANIZATION,
    viewerId: PROVIDER_VIEWER,
  };
}

export async function verifyCurrentSources(rows, published, env, fetchFn = fetch) {
  return verifyCurrentRecords(
    rows.map((row) => ({
      collection: 'issues',
      sourceId: row.sourceId,
      sourceDigest: row.sourceDigest,
      rawDigest: row.sourceGraphqlDigest,
    })),
    published,
    env,
    fetchFn,
  );
}

export async function verifySelectedSources(input, published, env, fetchFn = fetch) {
  const records =
    input.bindings ?? (input.issues ?? []).map((record) => ({ collection: 'issues', record }));
  const rows = records.map(({ collection, record }) => {
    insist(
      ['issues', 'issueLabels'].includes(collection),
      'Only selected issue and label provider reads are supported',
    );
    const sourceDigest = published.digest(record);
    return {
      collection,
      sourceId: record.id,
      sourceDigest,
      ...(collection === 'issueLabels' ? { rawDigest: sourceDigest } : {}),
    };
  });
  return verifyCurrentRecords(rows, published, env, fetchFn);
}

async function currentClaims(tx) {
  const rows = await tx.all('SELECT id,description FROM issues WHERE workspace_id=? LIMIT 2501', [
    WORKSPACE,
  ]);
  insist(rows.length <= 2500, 'Recovered claimant inventory exceeds the bounded operation');
  const claims = new Map();
  for (const row of rows)
    for (const claim of migrationClaims(row.description)) {
      if (!claims.has(claim.code)) claims.set(claim.code, []);
      claims.get(claim.code).push(row.id);
    }
  return claims;
}

async function guardPair(tx, row, claims, published) {
  const native = await tx.one('SELECT * FROM issues WHERE workspace_id=? AND id=?', [
    WORKSPACE,
    row.nativeId,
  ]);
  insist(
    native && published.digest(native) === row.nativeRowDigest,
    'Current native target changed after the evidence packet',
  );
  const maps = await tx.all(
    "SELECT source_id,target_id FROM linear_source_map WHERE workspace_id=? AND collection='issues' AND ((source_workspace_id=? AND source_id=?) OR target_id=?)",
    [WORKSPACE, ORGANIZATION, row.sourceId, row.nativeId],
  );
  insist(
    maps.length === 0,
    'Source or target already has an issue binding; inspect it before recovery',
  );
  if (row.evidenceType === 'native-migration-declaration') {
    const owners = claims.get(row.sourceCode) ?? [];
    insist(
      owners.length === 1 && owners[0] === row.nativeId,
      'Current migration declaration is missing or has a second claimant',
    );
  } else if (row.evidenceType === 'source-canonical-tracking-correction') {
    insist(
      (claims.get(row.sourceCode) ?? []).length === 0,
      'Current source correction has a competing migration claimant',
    );
  }
  const links = await tx.all(
    "SELECT id,issue_id,external_id FROM external_links WHERE workspace_id=? AND provider='linear' AND (external_id=? OR issue_id=?)",
    [WORKSPACE, row.sourceId, row.nativeId],
  );
  insist(
    links.every((link) => link.issue_id === row.nativeId && link.external_id === row.sourceId),
    'An existing Linear external link conflicts with the recovered pair',
  );
  return { row, native, linkExists: links.length > 0 };
}

async function applyPair(tx, item, runId, published) {
  const { row } = item;
  await published.insertSourceRows(tx, 'linear_import_records', [
    {
      workspace_id: WORKSPACE,
      import_id: runId,
      collection: 'issues',
      source_id: row.sourceId,
      payload: published.canonical(row.source),
      payload_hash: row.sourceDigest,
    },
  ]);
  await published.insertSourceRows(tx, 'linear_source_map', [
    {
      workspace_id: WORKSPACE,
      source_workspace_id: ORGANIZATION,
      collection: 'issues',
      source_id: row.sourceId,
      target_id: row.nativeId,
      payload_hash: row.sourceDigest,
      import_id: runId,
    },
  ]);
  if (!item.linkExists)
    await published.insertSourceRows(tx, 'external_links', [
      {
        id: published.targetId(WORKSPACE, ORGANIZATION, 'linear-link', row.sourceId),
        workspace_id: WORKSPACE,
        issue_id: row.nativeId,
        provider: 'linear',
        external_id: row.sourceId,
        url: row.source.url,
        title: row.sourceCode,
      },
    ]);
  const after = await tx.one('SELECT * FROM issues WHERE workspace_id=? AND id=?', [
    WORKSPACE,
    row.nativeId,
  ]);
  insist(
    published.digest(after) === row.nativeRowDigest,
    'Recovered binding changed native business fields',
  );
}

async function completedMappings(tx, rows) {
  for (const row of rows) {
    const mapping = await tx.one(
      "SELECT target_id FROM linear_source_map WHERE workspace_id=? AND source_workspace_id=? AND collection='issues' AND source_id=?",
      [WORKSPACE, ORGANIZATION, row.sourceId],
    );
    insist(
      mapping?.target_id === row.nativeId,
      'Completed recovery receipt no longer matches its source mapping',
    );
  }
}

export async function bindRecoveredSources(tx, actor, input, published) {
  published.requirePermission(actor, 'admin');
  await published.assertModule(tx, WORKSPACE, 'tickets');
  insist(
    actor.workspace_id === WORKSPACE && input.source_workspace_id === ORGANIZATION,
    'Recovered binding is scoped to the verified canonical workspace',
  );
  const rows = input.recovered;
  insist(
    Array.isArray(rows) && rows.length > 0 && rows.length <= 40,
    'Recover one to forty explicit pairs',
  );
  insist(
    new Set(rows.map((row) => row.sourceId)).size === rows.length &&
      new Set(rows.map((row) => row.nativeId)).size === rows.length,
    'Recovered source and target UUIDs must be unique',
  );
  if (input.plan_hash) await tx.lock(WORKSPACE);
  for (const row of rows) validateRecoveredRow(row, published);
  const requestHash = published.digest({
    operation: 'recovered-source-binding',
    rows,
    actor: actor.id,
  });
  const runId = published.targetId(WORKSPACE, ORGANIZATION, 'recovered-binding-batch', requestHash);
  const previous = await tx.one(
    "SELECT plan_hash,result FROM linear_imports WHERE workspace_id=? AND id=? AND status='completed'",
    [WORKSPACE, runId],
  );
  if (previous) {
    insist(
      !input.plan_hash || input.plan_hash === previous.plan_hash,
      'Recovered binding plan changed',
    );
    await completedMappings(tx, rows);
    return { ...JSON.parse(previous.result), unchanged: true };
  }
  const original = await tx.one(
    "SELECT id,manifest FROM linear_imports WHERE workspace_id=? AND source_workspace_id=? AND status='completed' ORDER BY created_at,id LIMIT 1",
    [WORKSPACE, ORGANIZATION],
  );
  insist(original, 'Verified source organization has no completed canonical import');
  const claims = await currentClaims(tx);
  const resolved = [];
  for (const row of rows) resolved.push(await guardPair(tx, row, claims, published));
  const planHash = published.digest({ requestHash, resolved });
  const result = {
    id: runId,
    plan_hash: planHash,
    applied: false,
    bindings: rows.map((row) => ({
      source_id: row.sourceId,
      target_id: row.nativeId,
      evidence_type: row.evidenceType,
    })),
    requiresSeparateSyncActivationReview: true,
    rawImportCanBeMergeBaseline: true,
  };
  if (!input.plan_hash) return result;
  insist(input.plan_hash === planHash, 'Recovered pair changed after preview');
  const stamp = new Date().toISOString();
  const manifest = {
    format: 'tickets-linear-snapshot-v1',
    operation: 'recovered-migration-source-binding',
    organization: { id: ORGANIZATION },
    base_import_id: original.id,
    verifiedAt: stamp,
    baseVerifiedAt: JSON.parse(original.manifest).verifiedAt ?? null,
    counts: Object.fromEntries(
      published.collections.map((name) => [name, name === 'issues' ? rows.length : 0]),
    ),
    evidence: rows.map((row) => ({
      sourceId: row.sourceId,
      targetId: row.nativeId,
      evidenceType: row.evidenceType,
      sourceDigest: row.sourceDigest,
      sourceGraphqlDigest: row.sourceGraphqlDigest,
      nativeRowDigest: row.nativeRowDigest,
      originalAuthority: row.originalAuthority,
      originalAuthorityDigest: row.originalAuthorityDigest,
      originalNativeRecordDigest: row.originalNativeRecordDigest,
    })),
  };
  await tx.exec(
    "INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,plan_hash,created_by,created_at) VALUES(?,?,?,'staging',?,?,?,?)",
    [runId, WORKSPACE, ORGANIZATION, published.canonical(manifest), planHash, actor.id, stamp],
  );
  for (const item of resolved) await applyPair(tx, item, runId, published);
  const applied = { ...result, applied: true };
  await tx.exec(
    "UPDATE linear_imports SET status='completed',completed_at=?,result=? WHERE workspace_id=? AND id=?",
    [stamp, published.canonical(applied), WORKSPACE, runId],
  );
  return applied;
}
