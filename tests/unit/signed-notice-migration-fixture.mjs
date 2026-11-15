// CI fixture evidence for UB-132: a genuine legacy signed Linear migration notice is verified,
// then migrated by the real canonical-origin maintenance and re-signed by the real Linear-side
// transformer. Every outcome comes from real return values or thrown errors; this is CI fixture
// evidence, not production acceptance. Runnable (stdin {teamKey} -> stdout JSON) so the e2e spec
// can keep bun:sqlite out of the Playwright loader. The receipt contract and the bounded process
// runner live in the pure ./signed-notice-evidence.mjs.
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers.mjs';
import { teamSourceFixture } from './linear-import-fixture.mjs';
import {
  SIGNED_NOTICE_INVARIANTS,
  SIGNED_NOTICE_RUN_MARK,
  runBounded,
  runTerminable,
} from './signed-notice-evidence.mjs';
import { canonical, targetId } from '../../packages/imports/linear-source.mjs';
import {
  createMigrationNotice,
  readMigrationNotice,
} from '../../packages/server/modules/linear-live/migration-notice.mjs';
import { enqueueSyncJob } from '../../packages/server/modules/linear-live/store.mjs';
import { originMaintenance } from '../../packages/server/modules/linear-origin/service.mjs';
import { transformOriginText } from '../../packages/server/modules/linear-origin/transform.mjs';
import { NEW_ORIGIN, OLD_ORIGIN } from '../../packages/server/modules/linear-origin/graph.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OLD = 'https://tasks-ultrabricks.vercel.app';
const NEW = 'https://tasks.glide.vc';
// Obviously synthetic fixture values, assembled so no credential pattern appears in source.
const synthetic = (...parts) => ['fixture', 'only', ...parts].join('-');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const caught = (fn) => {
  try {
    fn();
    return null;
  } catch (error) {
    return error.code ?? String(error);
  }
};
const caughtAsync = async (fn) => {
  try {
    await fn();
    return null;
  } catch (error) {
    return error.code ?? String(error);
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Legacy code-link notice, derived exactly as linear-migration-notice.test.mjs documents. */
function legacyNoticeFor(body, identity, key) {
  const sourcePath = '/tasks/source/linear/' + identity.organizationId + '/' + identity.sourceId;
  return createMigrationNotice(body, { ...identity, appOrigin: OLD, secret: key })
    .replace('[Open task in Tasks-app]', '[' + identity.code + ']')
    .replaceAll(sourcePath, '/tasks/' + identity.code);
}

/**
 * Real bounded subprocess: a credential stored for NEW must be refused for the legacy origin.
 * The process deadline, not the CLI's --timeout-ms (HTTP only), bounds its lifetime.
 */
async function cliRefusal() {
  const dir = mkdtempSync(join(tmpdir(), 'signed-notice-cli-'));
  try {
    chmodSync(dir, 0o700);
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ url: NEW, token: synthetic('cli', 'value') }),
      { mode: 0o600 },
    );
    const argv = ['issues', 'list', '--json', '--url', OLD, '--timeout-ms', '1000'];
    const child = await runBounded(
      process.execPath,
      [join(root, 'packages/cli/tickets.mjs'), ...argv],
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? dir,
          TICKETS_CONFIG_DIR: dir,
        },
        timeoutMs: 15000,
        // Shorter than the E2E supervisor's default 2000 ms grace: a forwarded termination stops
        // the CLI and removes this config dir before the helper itself could be escalated.
        graceMs: 500,
      },
    );
    let code = null;
    try {
      code = JSON.parse(child.stderr.trim().split('\n').at(-1)).error?.code ?? null;
    } catch {}
    return {
      argv,
      envKeys: ['PATH', 'HOME', 'TICKETS_CONFIG_DIR'],
      // runBounded adds only its process-containment markers, never a credential.
      envMarkers: `${SIGNED_NOTICE_RUN_MARK}<random>=1 per enclosing runBounded`,
      ticketsTokenSet: false,
      processDeadlineMs: 15000,
      exitCode: child.status,
      errorCode: code,
      note: 'assertStoredOrigin (packages/cli/auth-login.mjs:100-108) runs in signedInClient before any request (packages/cli/tickets.mjs:118-119); no network call is made.',
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The team's source fixture with a genuine legacy signed notice on the containing issue and a
 * tampered one on its child, around the same business text.
 */
function signLegacyRecords(teamKey) {
  const source = teamSourceFixture(teamKey);
  const { ids } = source;
  const parentRecord = source.data.issues.find((i) => i.id === ids.issue);
  const childRecord = source.data.issues.find((i) => i.id === ids.child);
  // The signed code is the containing Linear issue's real identifier, read from its record.
  const sourceIdentifier = parentRecord.identifier;
  const business = [
    '## Acceptance notes',
    'Keep **bold** text and `inline code` exactly as written.',
    '> User quote that must survive the migration.',
    '- [ ] Checklist item stays unchecked',
  ].join('\n\n');
  const key = synthetic('signing', 'key');
  const original = {
    organizationId: ids.org,
    sourceId: ids.issue,
    targetId: '22222222-2222-4222-8222-222222222222',
    code: sourceIdentifier,
  };
  const legacyNotice = legacyNoticeFor(business, original, key);
  const childIdentity = { ...original, sourceId: ids.child, code: childRecord.identifier };
  const childNotice = legacyNoticeFor(business, childIdentity, key);
  const mac = /\.([0-9a-f]{64})\)/.exec(childNotice)[1];
  const tampered = childNotice.replace(mac, mac.slice(0, -1) + (mac.at(-1) === '0' ? '1' : '0'));
  parentRecord.description = legacyNotice;
  childRecord.description = tampered;
  return {
    source,
    ids,
    parentRecord,
    sourceIdentifier,
    business,
    key,
    original,
    legacyNotice,
    childIdentity,
    tampered,
  };
}

/** Imports `source` through the real Linear import API; returns each request's HTTP status. */
async function importSource(f, source) {
  const statuses = {};
  const post = async (name, path, data) => {
    const r = await f.request('POST', path, data);
    statuses[name] = r.status;
    if (r.status >= 300) throw new Error(name + ' failed: ' + JSON.stringify(r.data));
    return r.data;
  };
  const run = (await post('create', '/api/v1/imports/linear', { manifest: source.manifest })).id;
  for (const [collection, records] of Object.entries(source.data))
    if (records.length)
      await post('records', '/api/v1/imports/linear/' + run + '/records', {
        collection,
        records,
      });
  const plan = await post('plan', '/api/v1/imports/linear/' + run + '/plan');
  await post('apply', '/api/v1/imports/linear/' + run + '/apply', { plan_hash: plan.plan_hash });
  return statuses;
}

/**
 * FIXTURE-ONLY native renumbering on the helper DB row (not product behaviour under test).
 * The import projection keeps key = source identifier; append.mjs:269-281 moves a taken key
 * to the team's next number. This applies that same rule explicitly, so the native key
 * differs from the source identifier. The raw source record (`source`) is left untouched.
 */
function renumberNativeParent(f, workspace, parentId, importedKey) {
  return f.db.transaction(async (tx) => {
    const team = await tx.one(
      'SELECT t.id,t.key,t.next_number FROM teams t JOIN issues i ON i.team_id=t.id WHERE i.workspace_id=? AND i.id=?',
      [workspace, parentId],
    );
    const max = await tx.one(
      'SELECT MAX(number) AS value FROM issues WHERE workspace_id=? AND team_id=?',
      [workspace, team.id],
    );
    const number = Math.max(Number(team.next_number), Number(max.value ?? 0) + 1);
    const nativeKey = team.key + '-' + number;
    await tx.exec('UPDATE issues SET number=?,key=? WHERE workspace_id=? AND id=?', [
      number,
      nativeKey,
      workspace,
      parentId,
    ]);
    await tx.exec('UPDATE teams SET next_number=? WHERE workspace_id=? AND id=?', [
      number + 1,
      workspace,
      team.id,
    ]);
    return {
      mechanism:
        'explicit fixture DB renumbering of the helper native row, mirroring the append.mjs collision rule; raw source record unchanged',
      importedKey,
      nativeKey,
    };
  });
}

/**
 * Representative queued work that origin maintenance must leave intact: one pending job
 * from the real store, and one in failSyncJob's retry/backoff shape (still 'pending', with
 * attempts, last_error and a future next_attempt_at). No job is ever 'processing'.
 */
function seedQueuedJobs(f, workspace, ids, nativeIds) {
  return f.db.transaction(async (tx) => {
    const pending = await enqueueSyncJob(
      tx,
      workspace,
      {
        kind: 'entity',
        collection: 'issues',
        side: 'source',
        sourceId: ids.child,
        targetId: nativeIds.child,
      },
      'signed-notice-fixture-pending',
    );
    const retry = await enqueueSyncJob(
      tx,
      workspace,
      {
        kind: 'entity',
        collection: 'issues',
        side: 'source',
        sourceId: ids.issue,
        targetId: nativeIds.parent,
      },
      'signed-notice-fixture-retry',
    );
    await tx.exec(
      "UPDATE outbox SET attempts=?,last_error=?,next_attempt_at=? WHERE id=? AND workspace_id=? AND status='pending'",
      [3, 'SYNC_TRANSIENT_ERROR', '2099-01-01T00:00:00.000Z', retry.id, workspace],
    );
    return [pending.id, retry.id];
  });
}

export async function migrateSignedNoticeFixture({ teamKey }) {
  const {
    source,
    ids,
    parentRecord,
    sourceIdentifier,
    business,
    key,
    original,
    legacyNotice,
    childIdentity,
    tampered,
  } = signLegacyRecords(teamKey);

  const f = await fixture({ APP_URL: NEW, LINEAR_WEBHOOK_SECRET: key });
  try {
    f.env.LINEAR_SYNC_WORKSPACE_ID = f.init.workspace_id;
    const statuses = await importSource(f, source);

    const workspace = f.init.workspace_id;
    const nativeIds = {
      parent: targetId(workspace, ids.org, 'issues', ids.issue),
      child: targetId(workspace, ids.org, 'issues', ids.child),
    };
    const readIssue = (id) =>
      f.db.transaction((tx) => tx.one('SELECT * FROM issues WHERE id=?', [id]));
    const importedKey = (await readIssue(nativeIds.parent)).key;

    const nativeRenumbering = await renumberNativeParent(
      f,
      workspace,
      nativeIds.parent,
      importedKey,
    );

    const seededJobs = await seedQueuedJobs(f, workspace, ids, nativeIds);

    const queue = () =>
      f.db.transaction((tx) => tx.all("SELECT * FROM outbox WHERE status!='state' ORDER BY id"));
    const stateReceipts = () =>
      f.db.transaction((tx) =>
        tx.all(
          "SELECT * FROM outbox WHERE status='state' AND event='origin-maintenance' ORDER BY id",
        ),
      );
    const dialect = await f.db.transaction((tx) => tx.dialect);
    const actor = await f.db.transaction(async (tx) => ({
      ...(await tx.one(
        'SELECT u.id,m.role FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.workspace_id=?',
        [workspace],
      )),
      workspace_id: workspace,
      scopes: ['read', 'write', 'admin'],
    }));
    const before = await readIssue(nativeIds.parent);
    const childBefore = await readIssue(nativeIds.child);
    const queueBefore = await queue();
    const verify = { appOrigin: NEW, secret: key, organizationId: ids.org };

    const legacyRead = readMigrationNotice(before.description, {
      ...verify,
      legacyAppOrigin: OLD,
      sourceId: ids.issue,
    });
    const tamperVerifierError = caught(() =>
      readMigrationNotice(childBefore.description, {
        ...verify,
        legacyAppOrigin: OLD,
        sourceId: ids.child,
      }),
    );

    const base = {
      source_workspace_id: ids.org,
      authority_sha256: sha256(canonical([original])),
      runtime_proof_sha256: sha256(
        canonical({ kind: 'ci-fixture-runtime-descriptor', app: NEW, dialect, teamKey }),
      ),
      original_identities: [original],
      asset_receipts: [],
    };
    const maintainOrigin = (input) =>
      f.db.transaction((tx) => originMaintenance(tx, actor, input, f.env), {
        readOnly: !input.plan_hash,
      });
    const tamperMigrationError = await caughtAsync(() =>
      maintainOrigin({
        ...base,
        authority_sha256: sha256(canonical([childIdentity])),
        records: [{ table: 'issues', id: nativeIds.child }],
        original_identities: [childIdentity],
      }),
    );
    const childAfterTamper = await readIssue(nativeIds.child);

    const input = { ...base, records: [{ table: 'issues', id: nativeIds.parent }] };
    const preview = await maintainOrigin(input);
    const afterPreview = await readIssue(nativeIds.parent);
    const queueAfterPreview = await queue();
    const applied = await maintainOrigin({ ...input, plan_hash: preview.plan_hash });
    // Snapshot immediately after the first apply; the reapply must reproduce it exactly.
    const afterFirstApply = await readIssue(nativeIds.parent);
    const queueAfterApply = await queue();
    const receiptsAfterApply = await stateReceipts();
    const reapplied = await maintainOrigin({ ...input, plan_hash: preview.plan_hash });
    const afterReapply = await readIssue(nativeIds.parent);
    const queueAfterReapply = await queue();
    const receiptsAfterReapply = await stateReceipts();
    const change = preview.changes[0];
    const receiptId = targetId(workspace, ids.org, 'origin-maintenance', preview.plan_hash);

    const transformInput = {
      description: legacyNotice,
      expected: original,
      allowedIdentities: [original],
      canonicalIdentities: [{ ...original, targetId: nativeIds.parent }],
      secret: key,
      businessUrlMap: {},
    };
    // The fresh containing identifier comes from the source record, never from the signed code.
    const linear = await transformOriginText({
      ...transformInput,
      containingLinearIdentifier: parentRecord.identifier,
    });
    const mismatchedSourceIdentifier = teamKey + '-99';
    const mismatchError = await caughtAsync(() =>
      transformOriginText({
        ...transformInput,
        containingLinearIdentifier: mismatchedSourceIdentifier,
      }),
    );
    const canonicalRead = readMigrationNotice(linear.description, {
      ...verify,
      sourceId: ids.issue,
      targetId: nativeIds.parent,
    });
    const canonicalLink = NEW + '/tasks/source/linear/' + ids.org + '/' + ids.issue;
    const firstLink = /\]\(([^)#]+)\)/.exec(linear.description)?.[1] ?? null;
    const legacyWithoutLegacyOriginError = caught(() =>
      readMigrationNotice(legacyNotice, { ...verify, sourceId: ids.issue }),
    );

    const cli = await cliRefusal();
    const taskYaml = /tasks:\s*\n\s+url:\s*(\S+)/.exec(
      readFileSync(join(root, 'task.yaml'), 'utf8'),
    );
    const canonicalConfig = {
      taskYamlTasksUrl: taskYaml?.[1] ?? null,
      graphNewOrigin: NEW_ORIGIN,
      graphOldOrigin: OLD_ORIGIN,
      cliBuiltInProductionDefault: null,
      cliResolutionOrder: ['--url', 'TICKETS_URL', 'config.url', 'development apiTarget'],
    };

    const observed = {
      statuses,
      teamKey,
      sourceIdentifier,
      parentRecord,
      original,
      legacyNotice,
      business,
      legacyRead,
      before,
      childBefore,
      tamperVerifierError,
      tamperMigrationError,
      childAfterTamper,
      queueBefore,
      seededJobs,
      preview,
      afterPreview,
      queueAfterPreview,
      change,
      applied,
      afterFirstApply,
      queueAfterApply,
      receiptsAfterApply,
      receiptId,
      reapplied,
      afterReapply,
      queueAfterReapply,
      receiptsAfterReapply,
      canonicalRead,
      nativeIds,
      firstLink,
      canonicalLink,
      mismatchedSourceIdentifier,
      mismatchError,
      legacyWithoutLegacyOriginError,
      importedKey,
      nativeRenumbering,
      ids,
      cli,
      canonicalConfig,
    };
    const invariants = {
      ...legacyInvariants(observed),
      ...maintenanceInvariants(observed),
      ...canonicalInvariants(observed),
    };
    const names = Object.keys(invariants);
    if (
      names.length !== SIGNED_NOTICE_INVARIANTS.length ||
      !SIGNED_NOTICE_INVARIANTS.every((name) => names.includes(name))
    )
      throw new Error('helper invariants drifted from SIGNED_NOTICE_INVARIANTS');
    return {
      scope: 'CI fixture, not production',
      source,
      ids,
      nativeIds,
      sourceIdentifier,
      nativeKey: before.key,
      nativeRenumbering,
      original,
      business,
      after: afterFirstApply.description,
      canonicalLinearDescription: linear.description,
      canonicalLink,
      hashes: {
        legacyNotice: sha256(legacyNotice),
        tampered: sha256(tampered),
        after: sha256(afterFirstApply.description),
        business: sha256(business),
        canonicalLinearDescription: sha256(linear.description),
        planHash: preview.plan_hash,
      },
      importStatuses: statuses,
      queue: { seededJobIds: seededJobs, rowsBefore: queueBefore.length },
      invariants,
      errors: {
        tamperVerifier: tamperVerifierError,
        tamperMigration: tamperMigrationError,
        legacyReadWithoutLegacyOrigin: legacyWithoutLegacyOriginError,
        mismatchedSourceIdentifier: mismatchError,
      },
      dialect,
      cli,
      canonicalConfig,
      gaps: [
        'Fixture database (' +
          dialect +
          '), not production; PostgreSQL only when TEST_DATABASE_URL is set.',
        'Fixture signing key and runtime descriptor are synthetic; no live Linear or production call.',
        'The native key differs from the source identifier through an explicit fixture DB renumbering, not through a driven append collision.',
        'The CLI has no built-in production default; it resolves --url, TICKETS_URL, config.url, then the development target.',
      ],
    };
  } finally {
    await f.close();
  }
}

/** Import, signed legacy notice and tamper invariants, in SIGNED_NOTICE_INVARIANTS order. */
function legacyInvariants(o) {
  const { legacyRead, before, original, sourceIdentifier } = o;
  return {
    importApiSucceeded: Object.values(o.statuses).every((s) => s < 300),
    currentSourceIdentifierEqualsSignedCode:
      sourceIdentifier === o.teamKey + '-' + o.parentRecord.number &&
      original.code === sourceIdentifier &&
      legacyRead.notice?.code === sourceIdentifier,
    legacyBeforeStoredExactly: before.description === o.legacyNotice,
    legacyVerifiedTaskCodeV1: legacyRead.notice?.linkFormat === 'task-code-v1',
    legacyVerifiedSignedTuple:
      legacyRead.notice?.organizationId === original.organizationId &&
      legacyRead.notice?.sourceId === original.sourceId &&
      legacyRead.notice?.targetId === original.targetId &&
      legacyRead.notice?.code === original.code,
    legacyBodyIsBusiness: legacyRead.body === o.business,
    tamperRejectedByVerifier: o.tamperVerifierError === 'SYNC_MIGRATION_NOTICE_INVALID',
    tamperRejectedByMigration: o.tamperMigrationError === 'ORIGIN_TRANSFORM_REJECTED',
    tamperedRowUnchanged: same(o.childAfterTamper, o.childBefore),
  };
}

/** Queue, preview, apply and reapply invariants, in SIGNED_NOTICE_INVARIANTS order. */
function maintenanceInvariants(o) {
  const { before, queueBefore, afterFirstApply, queueAfterApply, receiptsAfterApply } = o;
  return {
    queueNonEmpty:
      queueBefore.length >= 2 &&
      o.seededJobs.every((id) => queueBefore.some((row) => row.id === id)) &&
      queueBefore.every((row) => row.status !== 'processing'),
    previewReadOnly: o.preview.applied === false && same(o.afterPreview, before),
    queuePreservedThroughPreview: same(o.queueAfterPreview, queueBefore),
    previewAfterIsBusiness: o.change?.after === o.business,
    primaryRemoved: o.change?.primaryRemoved === true,
    applied: o.applied.applied === true,
    afterIsBusinessByteForByte: afterFirstApply.description === o.business,
    metadataPreserved: same(afterFirstApply, {
      ...before,
      description: o.business,
      version: before.version + 1,
      updated_at: afterFirstApply.updated_at,
    }),
    titleKeyPriorityTeamUnchanged:
      afterFirstApply.title === before.title &&
      afterFirstApply.key === before.key &&
      afterFirstApply.priority === before.priority &&
      afterFirstApply.team_id === before.team_id,
    queuePreservedThroughApply: same(queueAfterApply, queueBefore),
    reapplyUnchanged: o.reapplied.unchanged === true,
    reapplyParentRowExact: same(o.afterReapply, afterFirstApply),
    reapplyQueueExact: same(o.queueAfterReapply, queueAfterApply),
    reapplyStateReceiptExact:
      receiptsAfterApply.length === 1 &&
      receiptsAfterApply[0].id === o.receiptId &&
      same(o.receiptsAfterReapply, receiptsAfterApply),
    queuePreservedThroughReapply: same(o.queueAfterReapply, queueBefore),
  };
}

/** Canonical notice, source identity, CLI and configuration invariants, in order. */
function canonicalInvariants(o) {
  const { canonicalRead, sourceIdentifier, mismatchError, before } = o;
  return {
    canonicalLinkFormat: canonicalRead.notice?.linkFormat === 'linear-source-identity-v1',
    canonicalAppOrigin: canonicalRead.notice?.appOrigin === NEW,
    canonicalBodyIsBusiness: canonicalRead.body === o.business,
    canonicalTargetIsNative: canonicalRead.notice?.targetId === o.nativeIds.parent,
    canonicalLinkExact: o.firstLink === o.canonicalLink,
    transformRejectsMismatchedSourceIdentifier:
      o.mismatchedSourceIdentifier !== sourceIdentifier &&
      typeof mismatchError === 'string' &&
      mismatchError.includes(
        'Fresh containing Linear identifier differs from the verified signed marker',
      ),
    legacyNeedsLegacyOrigin: o.legacyWithoutLegacyOriginError !== null,
    nativeKeyDiffersFromSourceIdentifier:
      o.importedKey === sourceIdentifier &&
      before.key === o.nativeRenumbering.nativeKey &&
      before.key !== sourceIdentifier,
    sourceUuidDiffersFromNative: o.ids.issue !== o.nativeIds.parent,
    cliRefusedExit3: o.cli.exitCode === 3,
    cliRefusedOriginMismatch: o.cli.errorCode === 'ORIGIN_MISMATCH',
    configuredCanonicalOrigin:
      o.canonicalConfig.taskYamlTasksUrl === NEW && NEW_ORIGIN === NEW && OLD_ORIGIN === OLD,
  };
}

if (import.meta.main) {
  // A termination forwarded by the E2E supervisor must still stop the CLI group, remove the CLI
  // config dir and close the fixture database, and must never report a receipt.
  const receipt = await runTerminable(async () =>
    migrateSignedNoticeFixture(JSON.parse(await Bun.stdin.text())),
  );
  process.stdout.write(JSON.stringify(receipt) + '\n');
}
