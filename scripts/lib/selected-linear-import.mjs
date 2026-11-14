import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  WORKSPACE,
  ORGANIZATION,
  UUID,
  HASH,
  BATCH_LIMIT,
  OperatorError,
  toOperatorError,
  insist,
  hash,
} from './selected-import-common.mjs';
import {
  bindRecoveredSources,
  recoveredInput,
  validateRecoveredRow,
  verifyCurrentSources,
  verifySelectedSources,
} from './recovered-linear-binding.mjs';
import { handoffResources, verifyCurrentResources } from './linear-resource-handoff.mjs';
export { WORKSPACE, ORGANIZATION, insist } from './selected-import-common.mjs';
const manifestUrl = new URL('./selected-linear-import.published.json', import.meta.url);

export function postgresUrl(variable, env) {
  insist(
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(variable ?? ''),
    'Provide a PostgreSQL environment variable name',
  );
  let parsed;
  try {
    parsed = new URL(env[variable]);
  } catch {
    throw new OperatorError('Named PostgreSQL variable is missing or invalid');
  }
  insist(
    ['postgres:', 'postgresql:'].includes(parsed.protocol) &&
      parsed.hostname === '' &&
      parsed.port === '' &&
      parsed.hash === '' &&
      parsed.pathname === '/tasks' &&
      [...parsed.searchParams].length === 1 &&
      parsed.searchParams.get('host') === '/run/postgresql' &&
      ['', 'tasks'].includes(parsed.username) &&
      parsed.password === '',
    'This operator requires the canonical local Tasks peer-authenticated database',
  );
  return env[variable];
}

function selectResourceInput(items, authority) {
  insist(!authority.plan_hash, 'Source authority must not contain an applying plan');
  const seen = new Set();
  const handoffs = items.map((item) => {
    insist(
      item.collection === 'attachments' &&
        UUID.test(item.sourceId ?? '') &&
        UUID.test(item.targetId ?? ''),
      'Resource selection requires explicit source and native link UUIDs',
    );
    insist(!seen.has(item.sourceId), 'A source UUID is selected more than once');
    seen.add(item.sourceId);
    const matches =
      authority.handoffs?.filter(
        (row) => row.oldSource?.id === item.sourceId && row.nativeBefore?.id === item.targetId,
      ) ?? [];
    insist(
      matches.length === 1,
      'Resource authority must contain exactly one selected identity frame',
    );
    return matches[0];
  });
  return {
    format: authority.format,
    source_workspace_id: authority.source_workspace_id,
    authority_sha256: authority.authority_sha256,
    runtime_proof_sha256: authority.runtime_proof_sha256,
    handoffs,
  };
}

export function selectInput(selection, authority) {
  insist(
    selection.workspaceId === WORKSPACE && selection.organizationId === ORGANIZATION,
    'Selection must name the canonical workspace and verified Linear organization',
  );
  insist(
    (selection.operation === 'resource-handoff'
      ? authority.source_workspace_id
      : authority.organizationId) === ORGANIZATION,
    'Source authority names a different organization',
  );
  insist(UUID.test(selection.actorId ?? ''), 'Selection needs an actual actor UUID');
  insist(
    ['bind', 'append', 'recover-bind', 'resource-handoff'].includes(selection.operation),
    'Select bind, append, recover-bind or resource-handoff',
  );
  const items = selection.items;
  insist(
    Array.isArray(items) && items.length > 0 && items.length <= BATCH_LIMIT,
    'Select one to forty explicit records',
  );
  if (selection.operation === 'resource-handoff') return selectResourceInput(items, authority);
  const seen = new Set();
  const records = items.map((item) => {
    const collection = item.collection;
    insist(
      ['issues', 'issueLabels'].includes(collection),
      'Only issue and label records are in this operation scope',
    );
    insist(
      selection.operation !== 'append' || collection === 'issues',
      'Append accepts selected issues only',
    );
    insist(UUID.test(item.sourceId ?? ''), 'Selection contains an invalid source UUID');
    const key = collection + ':' + item.sourceId;
    insist(!seen.has(key), 'A source UUID is selected more than once');
    seen.add(key);
    if (selection.operation === 'recover-bind') return item;
    const sourceRows = authority[collection];
    insist(Array.isArray(sourceRows), 'Source authority lacks the selected collection');
    const matches = sourceRows.filter((record) => record.id === item.sourceId);
    insist(
      matches.length === 1,
      'Source authority must contain exactly one raw record for every selection',
    );
    if (selection.operation === 'bind') {
      insist(
        UUID.test(item.targetId ?? ''),
        'Every binding requires an explicit native target UUID',
      );
      return { collection, record: matches[0], target_id: item.targetId };
    }
    insist(!item.targetId, 'Append does not accept a supplied native target');
    return matches[0];
  });
  if (selection.operation === 'recover-bind')
    return recoveredInput({ ...selection, items: records }, authority);
  return {
    source_workspace_id: ORGANIZATION,
    ...(selection.operation === 'bind' ? { bindings: records } : { issues: records }),
  };
}

async function privateJson(path) {
  insist(isAbsolute(path ?? ''), 'Input paths must be absolute');
  const bytes = await readFile(path);
  insist(bytes.length <= 8_000_000, 'Input exceeds the bounded operator packet size');
  let value;
  try {
    value = JSON.parse(bytes);
  } catch {
    throw new OperatorError('Operator packet is not valid JSON');
  }
  return { value, sha256: hash(bytes) };
}

export async function readPacket(options) {
  insist(HASH.test(options.sourceSha256 ?? ''), 'Provide the expected source authority SHA-256');
  const authority = await privateJson(options.sourceFile);
  insist(authority.sha256 === options.sourceSha256, 'Source authority bytes changed');
  const selection = await privateJson(options.selectionFile);
  const input = selectInput(selection.value, authority.value);
  return {
    selection: selection.value,
    input,
    sourceSha256: authority.sha256,
    selectionSha256: selection.sha256,
  };
}

export async function loadPublished(appRoot) {
  insist(isAbsolute(appRoot ?? ''), 'Provide an absolute installed app directory');
  const base = await realpath(appRoot);
  const manifestBytes = await readFile(manifestUrl);
  const manifest = JSON.parse(manifestBytes);
  insist(base === manifest.appRoot, 'Use the exact pinned published app directory');
  for (const [file, expected] of Object.entries(manifest.files)) {
    const actual = await realpath(resolve(base, file));
    insist(actual.startsWith(base + '/'), 'Published dependency escaped the app directory');
    insist(
      hash(await readFile(actual)) === expected,
      'Published dependency hash mismatch: ' + file,
    );
  }
  const load = (path) => import(pathToFileURL(resolve(base, path)).href);
  const db = await load('packages/db/index.mjs');
  const bind = await load('packages/server/modules/linear-import/bind.mjs');
  const append = await load('packages/server/modules/linear-import/append.mjs');
  const errors = await load('packages/server/core/errors.mjs');
  const linear = await load('packages/server/modules/linear-live/client.mjs');
  const modules = await load('packages/server/core/modules.mjs');
  const source = await load('packages/imports/linear-source.mjs');
  const contracts = await load('packages/server/modules/linear-import/source-contract.mjs');
  const rows = await load('packages/server/modules/linear-import/rows.mjs');
  const operatorFiles = [
    'selected-linear-import.mjs',
    'selected-import-common.mjs',
    'recovered-linear-binding.mjs',
    'linear-resource-handoff.mjs',
    '../selected-linear-import.mjs',
  ];
  const operatorBytes = await Promise.all(
    operatorFiles.map((file) => readFile(new URL(file, import.meta.url))),
  );
  const published = {
    createDatabase: db.createDatabase,
    schemaVersion: db.CURRENT_SCHEMA_VERSION,
    bind: bind.bindLinearSources,
    append: append.appendLinearRecords,
    AppError: errors.AppError,
    requestLinear: linear.requestLinear,
    SourceError: linear.SourceError,
    requirePermission: errors.requirePermission,
    assertModule: modules.assertModule,
    canonical: source.canonical,
    digest: source.digest,
    targetId: source.targetId,
    collections: source.collections,
    linearIssueUrl: contracts.linearIssueUrl,
    sourceIdentifier: contracts.sourceIdentifier,
    insertSourceRows: rows.insertSourceRows,
    hashText: hash,
    revision: manifest.revision,
    fingerprint: hash(Buffer.concat([manifestBytes, ...operatorBytes])),
  };
  published['recover-bind'] = (tx, actor, input) =>
    bindRecoveredSources(tx, actor, input, published);
  published['resource-handoff'] = (tx, actor, input) =>
    handoffResources(tx, actor, input, published);
  return published;
}

async function actorAndPause(tx, packet, AppError) {
  const actorId = packet.selection.actorId;
  const membership = await tx.one(
    'SELECT role FROM memberships WHERE workspace_id=? AND user_id=?',
    [WORKSPACE, actorId],
  );
  if (!membership || !['owner', 'admin'].includes(membership.role))
    throw new AppError(
      403,
      'FORBIDDEN',
      'Actor must be an existing owner or administrator of this workspace',
    );
  const module = await tx.one(
    "SELECT enabled,config FROM module_settings WHERE workspace_id=? AND module='linear'",
    [WORKSPACE],
  );
  const config = module?.config ? JSON.parse(module.config) : {};
  insist(
    !module?.enabled && config.enabled !== true,
    'Pause canonical Linear configuration before preview or apply',
  );
  return { id: actorId, workspace_id: WORKSPACE, role: membership.role, scopes: ['admin'] };
}

export async function assertAppendKeys(tx, input, selection, published) {
  for (const issue of input.issues ?? []) {
    insist(
      typeof issue.identifier === 'string' && /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(issue.identifier),
      'Append requires a verified source identifier',
    );
    const collisions = await tx.all(
      'SELECT i.id,m.source_id FROM issues i LEFT JOIN linear_source_map m ON m.workspace_id=i.workspace_id AND m.target_id=i.id AND m.collection=? AND m.source_workspace_id=? WHERE i.workspace_id=? AND lower(i.key)=lower(?)',
      ['issues', ORGANIZATION, WORKSPACE, issue.identifier],
    );
    if (collisions.every((row) => row.source_id === issue.id)) continue;
    const item = selection?.items.find((selected) => selected.sourceId === issue.id);
    const exception = item?.allowRenumber;
    insist(
      issue.id === 'c2552670-610d-4579-b3b4-bbc19117985c' &&
        issue.identifier === 'HYP-1757' &&
        exception?.targetId === '0142bd40-e1e2-4315-a931-9743b623b051' &&
        exception.authoritySha256 ===
          '255ec4886d8f99717379e3d3baed7b62a07b502300418750ad2a1c596150b1d1' &&
        collisions.length === 1 &&
        collisions[0].id === exception.targetId,
      'A source issue key already belongs to another native record; resolve its identity before append',
    );
    const occupied = await tx.one('SELECT * FROM issues WHERE workspace_id=? AND id=?', [
      WORKSPACE,
      exception.targetId,
    ]);
    insist(
      occupied && published.digest(occupied) === exception.nativeRowDigest,
      'The separately reviewed occupied issue changed; inspect a fresh collision plan',
    );
  }
}

export function assertRenumberPreview(selection, preview) {
  const exceptions = new Map(
    selection.items
      .filter((row) => row.allowRenumber)
      .map((row) => [row.sourceId, row.allowRenumber]),
  );
  for (const issue of preview.issues ?? []) {
    if (!exceptions.has(issue.source_id))
      insist(
        issue.renumbered === false,
        'The published allocator proposed an unreviewed native issue renumbering',
      );
  }
  for (const [sourceId, exception] of exceptions) {
    const projected = preview.issues?.filter((issue) => issue.source_id === sourceId) ?? [];
    insist(
      projected.length === 1 &&
        projected[0].renumbered === true &&
        projected[0].source_identifier === 'HYP-1757' &&
        projected[0].key !== 'HYP-1757' &&
        projected[0].id !== exception.targetId,
      'Append preview did not preserve the occupied issue and allocate a separate native code',
    );
  }
}

export async function nativeRows(tx) {
  const rows = await tx.all(
    "SELECT i.id,md5(row_to_json(i)::text) AS digest FROM issues i WHERE i.workspace_id=? AND NOT EXISTS (SELECT 1 FROM linear_source_map m WHERE m.workspace_id=i.workspace_id AND m.source_workspace_id=? AND m.collection='issues' AND m.target_id=i.id) ORDER BY i.id LIMIT 2501",
    [WORKSPACE, ORGANIZATION],
  );
  insist(rows.length <= 2500, 'Native-only preservation inventory exceeds this bounded operation');
  return rows;
}

export async function preserveNativeRows(tx, before) {
  if (!before.length) return;
  const marks = before.map(() => '?').join(',');
  const rows = await tx.all(
    'SELECT i.id,md5(row_to_json(i)::text) AS digest FROM issues i WHERE i.workspace_id=? AND i.id IN (' +
      marks +
      ')',
    [WORKSPACE, ...before.map((row) => row.id)],
  );
  const after = new Map(rows.map((row) => [row.id, row.digest]));
  insist(
    before.every((row) => after.get(row.id) === row.digest),
    'Native business data changed during the metadata operation; transaction rolled back',
  );
}

export async function lockOperation(tx) {
  await tx.exec('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
  await tx.exec("SET LOCAL lock_timeout='5s'");
  await tx.lock(WORKSPACE);
}

export async function assertPublishedSchema(tx, expectedVersion) {
  insist(
    Number.isSafeInteger(expectedVersion) && expectedVersion > 0,
    'Pinned published dependency lacks a valid schema version',
  );
  const versions = await tx.all('SELECT version FROM schema_migrations ORDER BY version LIMIT ?', [
    expectedVersion + 1,
  ]);
  insist(
    versions.length === expectedVersion &&
      versions.every((row, index) => row.version === index + 1),
    'Canonical database schema does not match the pinned published dependency',
  );
}

export async function runInTransaction(tx, packet, published, applyPlan) {
  if (applyPlan) await lockOperation(tx);
  const actor = await actorAndPause(tx, packet, published.AppError);
  const database = await tx.one('SELECT current_database() AS name,current_user AS role');
  insist(
    database?.name === 'tasks' && database.role === 'tasks',
    'Run this operator as the canonical Tasks service database role',
  );
  await assertPublishedSchema(tx, published.schemaVersion);
  await assertAppendKeys(tx, packet.input, packet.selection, published);
  const service = published[packet.selection.operation];
  const preview = await service(tx, actor, packet.input);
  insist(
    typeof preview?.plan_hash === 'string' && HASH.test(preview.plan_hash),
    'Published domain preview is missing a valid plan hash',
  );
  if (packet.selection.operation === 'append') assertRenumberPreview(packet.selection, preview);
  const planHash = hash(
    JSON.stringify({
      workspace: WORKSPACE,
      organization: ORGANIZATION,
      actor: actor.id,
      operation: packet.selection.operation,
      sourceSha256: packet.sourceSha256,
      selectionSha256: packet.selectionSha256,
      publishedRevision: published.revision,
      publishedSchemaVersion: published.schemaVersion,
      operatorFingerprint: published.fingerprint,
      domainPlanHash: preview.plan_hash,
    }),
  );
  const receipt = {
    format: 'tasks-selected-linear-import-receipt-v1',
    observedAt: new Date().toISOString(),
    workspaceId: WORKSPACE,
    organizationId: ORGANIZATION,
    actorId: actor.id,
    operation: packet.selection.operation,
    plan_hash: planHash,
    sourceSha256: packet.sourceSha256,
    selectionSha256: packet.selectionSha256,
    publishedRevision: published.revision,
    publishedSchemaVersion: published.schemaVersion,
    operatorFingerprint: published.fingerprint,
  };
  if (!applyPlan) return { ...receipt, result: preview };
  insist(applyPlan === planHash, 'Preview plan changed; inspect a fresh read-only preview');
  // Capture current rows after the workspace lock, never compare a frozen whole-database snapshot.
  const before = await nativeRows(tx);
  let result;
  packet.input.plan_hash = preview.plan_hash;
  try {
    result = await service(tx, actor, packet.input);
  } finally {
    delete packet.input.plan_hash;
  }
  await preserveNativeRows(tx, before);
  return { ...receipt, preservedNativeOnlyRows: before.length, result };
}

export async function runDatabaseOperation(published, url, operation, readOnly) {
  let db;
  let receipt;
  let failure;
  let closeWarning;
  try {
    db = await published.createDatabase({ url, production: true });
    receipt = await db.transaction(operation, { readOnly });
  } catch (error) {
    failure = toOperatorError(error, published);
  }
  if (db) {
    try {
      await db.close();
    } catch {
      closeWarning = {
        code: 'DATABASE_CLOSE_UNCONFIRMED',
        message:
          'The transaction receipt is retained; inspect connection cleanup without replaying a confirmed operation',
      };
    }
  }
  if (failure) throw failure;
  return { ...receipt, ...(closeWarning ? { warnings: [closeWarning] } : {}) };
}

export async function runSelectedImport(options, env = process.env) {
  let published;
  try {
    insist(!options.applyPlan || HASH.test(options.applyPlan), 'Provide a SHA-256 preview plan');
    const url = postgresUrl(options.postgresEnv, env);
    const packet = await readPacket(options);
    published = await loadPublished(options.appRoot);
    let currentSourceVerification;
    if (packet.input.recovered) {
      for (const row of packet.input.recovered) validateRecoveredRow(row, published);
      currentSourceVerification = await verifyCurrentSources(
        packet.input.recovered,
        published,
        env,
      );
    }
    if (['bind', 'append'].includes(packet.selection.operation))
      currentSourceVerification = await verifySelectedSources(packet.input, published, env);
    if (packet.selection.operation === 'resource-handoff')
      currentSourceVerification = await verifyCurrentResources(packet.input, published, env);
    const receipt = await runDatabaseOperation(
      published,
      url,
      (tx) => runInTransaction(tx, packet, published, options.applyPlan),
      !options.applyPlan,
    );
    return { ...receipt, ...(currentSourceVerification ? { currentSourceVerification } : {}) };
  } catch (error) {
    throw toOperatorError(error, published);
  }
}
