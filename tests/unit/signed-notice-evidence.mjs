// Shared, pure UB-132 signed-notice evidence contract. Imported by the SQLite/PostgreSQL helper
// consumers and by the Playwright spec, so it must stay free of bun:sqlite. It owns:
// - the exact helper receipt invariants and their parser. The parser also recomputes every
//   receipt hash from the text it covers and cross-checks the signed identity, the source ids
//   and both managed notices, since a syntactically valid receipt can still contradict itself;
// - fail-closed browser artifact capture and an exact provenance schema. The schema is checked
//   before writing, on byte readback and again in CI, because digest-correct screenshots alone
//   cannot show which browser, commit, helper run, phases and checks produced them;
// - the CI completeness checker
//   (`bun tests/unit/signed-notice-evidence.mjs check-artifacts <root> <commit-sha>`), which also
//   requires each browser's source-task-link.png: one matching upload glob is enough for the
//   upload step, so the upload alone cannot show that every browser produced every artifact;
// - bounded child processes. Each child leads its own process group and carries a run marker in
//   its environment that every descendant inherits, so a deadline or a forwarded termination
//   signal reaches the whole run, including nested helper -> CLI chains and descendants that
//   left the group and were reparented. A per-run anchor process stays in the child's group so
//   that the group can still be searched once the child itself has exited and been reaped. A
//   forwarded signal gives the child's group a grace period to stop its own children and clean
//   up; whatever of the run is still live is then sent SIGKILL as a backstop, and the error names
//   the pids signalled, any whose signal was refused (EPERM) and any still live after the bounded
//   wait. A run whose child exits while any process of the run still lives fails rather than
//   resolving.
// This is CI fixture evidence, never live Linear or production acceptance.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, join, relative } from 'node:path';

export const SIGNED_NOTICE_INVARIANTS = Object.freeze(
  /** @type {const} */ ([
    'importApiSucceeded',
    'currentSourceIdentifierEqualsSignedCode',
    'legacyBeforeStoredExactly',
    'legacyVerifiedTaskCodeV1',
    'legacyVerifiedSignedTuple',
    'legacyBodyIsBusiness',
    'tamperRejectedByVerifier',
    'tamperRejectedByMigration',
    'tamperedRowUnchanged',
    'queueNonEmpty',
    'previewReadOnly',
    'queuePreservedThroughPreview',
    'previewAfterIsBusiness',
    'primaryRemoved',
    'applied',
    'afterIsBusinessByteForByte',
    'metadataPreserved',
    'titleKeyPriorityTeamUnchanged',
    'queuePreservedThroughApply',
    'reapplyUnchanged',
    'reapplyParentRowExact',
    'reapplyQueueExact',
    'reapplyStateReceiptExact',
    'queuePreservedThroughReapply',
    'canonicalLinkFormat',
    'canonicalAppOrigin',
    'canonicalBodyIsBusiness',
    'canonicalTargetIsNative',
    'canonicalLinkExact',
    'transformRejectsMismatchedSourceIdentifier',
    'legacyNeedsLegacyOrigin',
    'nativeKeyDiffersFromSourceIdentifier',
    'sourceUuidDiffersFromNative',
    'cliRefusedExit3',
    'cliRefusedOriginMismatch',
    'configuredCanonicalOrigin',
  ]),
);

export const SIGNED_NOTICE_SCREENSHOTS = Object.freeze([
  'signed-notice-before.png',
  'signed-notice-canonical-source.png',
  'signed-notice-native-cleanup.png',
  'signed-notice-source-link.png',
]);
export const SIGNED_NOTICE_PROVENANCE = 'signed-notice-provenance.json';
export const SIGNED_NOTICE_SOURCE_TASK_LINK = 'source-task-link.png';
export const SIGNED_NOTICE_BROWSERS = Object.freeze(/** @type {const} */ (['chromium', 'webkit']));
/** Index-aligned with SIGNED_NOTICE_SCREENSHOTS: phase i is proven by screenshot i. */
export const SIGNED_NOTICE_PHASES = Object.freeze(
  /** @type {const} */ ([
    'legacy-before',
    'canonical-source-projection',
    'native-cleanup',
    'source-route',
  ]),
);
/** The exact ordered checks the spec records per phase; a passed record has each one, true. */
export const SIGNED_NOTICE_PHASE_CHECKS = Object.freeze({
  'legacy-before': Object.freeze(['readbackIsLegacyNotice']),
  'canonical-source-projection': Object.freeze([
    'readbackIsCanonicalProjection',
    'helperStringMatchesHash',
    'openLinkIsCanonical',
    'migrationRecordLinkIsSigned',
    'noOldOriginLink',
    'businessQuoteVisible',
    'acceptanceNotesVisible',
    'titleUnchanged',
  ]),
  'native-cleanup': Object.freeze([
    'noticeGone',
    'noLegacyLink',
    'businessQuoteVisible',
    'titleUnchanged',
    'readbackIsNativeCleanup',
  ]),
  'source-route': Object.freeze(['resolvesToNativeTask', 'sourceIdDiffersFromNativeId']),
});

/** @typedef {(typeof SIGNED_NOTICE_INVARIANTS)[number]} SignedNoticeInvariant */
/** @typedef {(typeof SIGNED_NOTICE_BROWSERS)[number]} SignedNoticeBrowser */
/** @typedef {(typeof SIGNED_NOTICE_PHASES)[number]} SignedNoticePhaseName */
/**
 * @typedef {object} SignedNoticeIdentity
 * @property {string} organizationId
 * @property {string} sourceId
 * @property {string} targetId
 * @property {string} code
 */
/**
 * @typedef {object} SignedNoticeSource
 * @property {unknown} manifest
 * @property {Record<string, unknown[]>} data
 * @property {{ org: string, issue: string, child: string }} ids
 */
/**
 * @typedef {object} SignedNoticeHashes
 * @property {string} legacyNotice
 * @property {string} tampered
 * @property {string} after
 * @property {string} business
 * @property {string} canonicalLinearDescription
 * @property {string} planHash
 */
/**
 * @typedef {object} SignedNoticeReceipt
 * @property {string} scope
 * @property {string} dialect
 * @property {string} sourceIdentifier
 * @property {string} nativeKey
 * @property {SignedNoticeHashes} hashes
 * @property {string} canonicalLink
 * @property {string} canonicalLinearDescription
 * @property {string} after
 * @property {string} business
 * @property {SignedNoticeIdentity} original
 * @property {SignedNoticeSource} source
 * @property {{ parent: string, child: string }} nativeIds
 * @property {Record<SignedNoticeInvariant, true>} invariants
 */
/** @typedef {{ file: string, sha256: string, bytes: number }} SignedNoticeArtifact */
/**
 * @typedef {object} LegacyBeforePhase
 * @property {'legacy-before'} phase
 * @property {string} label
 * @property {string} signedCode
 * @property {string} readbackSha256
 * @property {string} url
 * @property {SignedNoticeArtifact} screenshot
 */
/**
 * @typedef {object} CanonicalSourceProjectionPhase
 * @property {'canonical-source-projection'} phase
 * @property {string} label
 * @property {string} readbackSha256
 * @property {string} url
 * @property {SignedNoticeArtifact} screenshot
 */
/**
 * @typedef {object} NativeCleanupPhase
 * @property {'native-cleanup'} phase
 * @property {string} label
 * @property {string} readbackSha256
 * @property {string} url
 * @property {SignedNoticeArtifact} screenshot
 */
/**
 * @typedef {object} SourceRoutePhase
 * @property {'source-route'} phase
 * @property {string} label
 * @property {string} route
 * @property {string} url
 * @property {string} sourceIssueId
 * @property {string} e2eNativeTaskId
 * @property {string} signedCode
 * @property {string} sourceIdentifier
 * @property {string} e2eNativeKey
 * @property {boolean} e2eNativeKeyEqualsSourceIdentifier
 * @property {string} helperNativeKey
 * @property {SignedNoticeArtifact} screenshot
 */
/** @typedef {LegacyBeforePhase | CanonicalSourceProjectionPhase | NativeCleanupPhase | SourceRoutePhase} SignedNoticePhase */
/** @typedef {{ phase: 'helper' | SignedNoticePhaseName, name: string, value: boolean }} SignedNoticeCheck */
/**
 * @typedef {object} SignedNoticeCi
 * @property {string | null} CI
 * @property {string | null} GITHUB_SHA
 * @property {string | null} GITHUB_RUN_ID
 * @property {string | null} GITHUB_SERVER_URL
 * @property {string | null} GITHUB_REPOSITORY
 */
/**
 * @typedef {object} PassedProvenance
 * @property {'passed'} status
 * @property {null} error
 * @property {string} scope
 * @property {string} ciHead
 * @property {SignedNoticeCi} ci
 * @property {SignedNoticeBrowser} browser
 * @property {SignedNoticeArtifact[]} artifacts
 * @property {SignedNoticeReceipt} helper
 * @property {SignedNoticePhase[]} phases
 * @property {SignedNoticeCheck[]} checks
 * @property {string[]} gaps
 */
/**
 * @typedef {object} FailedProvenance
 * @property {'failed-or-incomplete'} status
 * @property {string} error
 * @property {string} scope
 * @property {string} ciHead
 * @property {SignedNoticeCi} ci
 * @property {SignedNoticeBrowser} browser
 * @property {SignedNoticeArtifact[]} artifacts
 * @property {SignedNoticeReceipt | null} helper
 * @property {SignedNoticePhase[]} phases
 * @property {SignedNoticeCheck[]} checks
 * @property {string[]} gaps
 */
/** @typedef {PassedProvenance | FailedProvenance} SignedNoticeProvenance */
/** @typedef {{ browser: SignedNoticeBrowser, head?: string }} SignedNoticeExpectation */

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
/** @type {ReadonlySet<string>} */
const INVARIANT_SET = new Set(SIGNED_NOTICE_INVARIANTS);
/** @type {ReadonlySet<string>} */
const BROWSER_SET = new Set(SIGNED_NOTICE_BROWSERS);
/** @type {ReadonlySet<string>} */
const PHASE_SET = new Set(SIGNED_NOTICE_PHASES);
/** @type {ReadonlySet<string>} */
const SCREENSHOT_SET = new Set(SIGNED_NOTICE_SCREENSHOTS);
const PROVENANCE_KEYS = [
  'status',
  'error',
  'scope',
  'ciHead',
  'ci',
  'browser',
  'artifacts',
  'helper',
  'phases',
  'checks',
  'gaps',
];
const CI_KEYS = ['CI', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_SERVER_URL', 'GITHUB_REPOSITORY'];
const ARTIFACT_KEYS = ['file', 'sha256', 'bytes'];
const CHECK_KEYS = ['phase', 'name', 'value'];
/** @type {Record<SignedNoticePhaseName, string[]>} */
const PHASE_KEYS = {
  'legacy-before': ['phase', 'label', 'signedCode', 'readbackSha256', 'url', 'screenshot'],
  'canonical-source-projection': ['phase', 'label', 'readbackSha256', 'url', 'screenshot'],
  'native-cleanup': ['phase', 'label', 'readbackSha256', 'url', 'screenshot'],
  'source-route': [
    'phase',
    'label',
    'route',
    'url',
    'sourceIssueId',
    'e2eNativeTaskId',
    'signedCode',
    'sourceIdentifier',
    'e2eNativeKey',
    'e2eNativeKeyEqualsSourceIdentifier',
    'helperNativeKey',
    'screenshot',
  ],
};

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** @param {unknown} value @returns {value is string} */
const isText = (value) => typeof value === 'string' && value !== '';
/** A full lowercase commit SHA; the all-zero SHA names no commit. */
const isCommitSha = (/** @type {unknown} */ value) =>
  typeof value === 'string' && HEX40.test(value) && !/^0+$/.test(value);
const sha256 = (/** @type {string | Buffer} */ value) =>
  createHash('sha256').update(value).digest('hex');
const show = (/** @type {unknown} */ value) => JSON.stringify(value) ?? String(value);

/** @param {Record<string, unknown>} value @param {string} path @param {string[]} keys */
function requireStrings(value, path, keys) {
  for (const key of keys)
    if (!isText(value[key])) throw new Error(`receipt ${path}${key} must be a non-empty string`);
}
/** @param {Record<string, unknown>} value @param {string} key */
function requireObject(value, key) {
  const nested = value[key];
  if (!isObject(nested)) throw new Error(`receipt ${key} must be an object`);
  return nested;
}
/** The origin of an https URL, else null. @param {string} url @returns {string | null} */
function httpsOrigin(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

const TASK_KEY = /^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]*$/;
const CANONICAL_LABEL = 'Open task in Tasks-app';
// The managed-notice header exactly as header() in
// packages/server/modules/linear-live/migration-notice.mjs writes it: a labelled link, the
// migration-record link carrying the signed tuple and its mac, then the divider before the body.
const MANAGED_NOTICE = new RegExp(
  String.raw`^> \*\*Managed in Tasks-app\*\* — \[([^\]\n]+)\]\(([^()#\s]+)\)\n>\n` +
    String.raw`> Continue work in Tasks-app\. \[Migration record\]\(([^()#\s]+)` +
    String.raw`#tasks-linear-migration-v1\.([^.()\s]+)\.([^.()\s]+)\.([^.()\s]+)\.([^.()\s]+)` +
    String.raw`\.[0-9a-f]{64}\)\n\n---\n\n`,
);
/** @typedef {{ label: string, link: string, tuple: string[], body: string }} ManagedNotice */

/** @param {string} text @param {string} name @returns {ManagedNotice} */
function readManagedNotice(text, name) {
  const match = MANAGED_NOTICE.exec(text);
  if (!match) throw new Error(`receipt ${name} is not a managed migration notice`);
  const [header, label, link, recordLink, ...tuple] = match;
  if (recordLink !== link)
    throw new Error(
      `receipt ${name} migration record link ${show(recordLink)} differs from its link ${show(link)}`,
    );
  return { label, link, tuple, body: text.slice(header.length) };
}

/**
 * The notice must sign exactly these values, in the record's order.
 * @param {ManagedNotice} notice @param {string} name
 * @param {[field: string, value: string, from: string][]} expected
 */
function requireSigned(notice, name, expected) {
  expected.forEach(([field, value, from], index) => {
    if (notice.tuple[index] !== value)
      throw new Error(
        `receipt ${name} signs ${field} ${show(notice.tuple[index])}, not ${from} ${show(value)}`,
      );
  });
}

/**
 * Cross-field consistency of a structurally valid receipt. Each relationship below is one the
 * helper derives or asserts as an invariant, so a receipt contradicting any of them did not come
 * from one helper run. The signed source identifier and the native key are related, never equal:
 * both are task keys of the same issue, and they differ because the fixture renumbers the native
 * row (nativeKeyDiffersFromSourceIdentifier). Only hashes.planHash covers no receipt text.
 * @param {SignedNoticeReceipt} receipt
 */
function assertReceiptConsistent(receipt) {
  const { parent, child } = receiptSourceRecords(receipt);
  const canonicalOrigin = assertReceiptKeys(receipt);
  assertReceiptHashes(receipt, parent, child);
  assertLegacyNotice(receipt, parent, canonicalOrigin);
  assertCanonicalNotice(receipt);
}

/**
 * Throws unless a receipt value equals the value it is derived from.
 * @param {string} name @param {unknown} actual @param {string} from @param {unknown} expected
 */
function requireSame(name, actual, from, expected) {
  if (actual !== expected)
    throw new Error(`receipt ${name} ${show(actual)} differs from ${from} ${show(expected)}`);
}

/**
 * The signed identity agrees with the source ids and manifest, and each of source.ids.issue and
 * source.ids.child names exactly one source.data.issues record.
 * @param {SignedNoticeReceipt} receipt
 * @returns {{ parent: Record<string, unknown>, child: Record<string, unknown> }}
 */
function receiptSourceRecords(receipt) {
  const { source, original } = receipt;
  const { ids } = source;
  requireSame('original.organizationId', original.organizationId, 'source.ids.org', ids.org);
  requireSame('original.sourceId', original.sourceId, 'source.ids.issue', ids.issue);
  // The signed code is the containing issue's real source identifier, not its native key.
  requireSame('original.code', original.code, 'sourceIdentifier', receipt.sourceIdentifier);
  const manifest = isObject(source.manifest) ? source.manifest : {};
  const organization = isObject(manifest.organization) ? manifest.organization : {};
  requireSame('source.manifest.organization.id', organization.id, 'source.ids.org', ids.org);
  if (ids.child === ids.issue) throw new Error('receipt source.ids.child equals source.ids.issue');
  const issues = source.data.issues ?? [];
  /** @param {'issue' | 'child'} key @returns {Record<string, unknown>} */
  const record = (key) => {
    const found = issues.filter((item) => isObject(item) && item.id === ids[key]);
    if (found.length !== 1)
      throw new Error(
        `receipt source.ids.${key} ${show(ids[key])} names ${found.length} source.data.issues records, not 1`,
      );
    return /** @type {Record<string, unknown>} */ (found[0]);
  };
  const parent = record('issue');
  const child = record('child');
  requireSame(
    'sourceIdentifier',
    receipt.sourceIdentifier,
    'the source.ids.issue record identifier',
    parent.identifier,
  );
  return { parent, child };
}

/**
 * Task keys, native ids and the canonical link are distinct where the fixture makes them so.
 * @param {SignedNoticeReceipt} receipt
 * @returns {string | null} the canonical link's https origin
 */
function assertReceiptKeys(receipt) {
  const { ids } = receipt.source;
  const { nativeIds } = receipt;
  for (const key of /** @type {const} */ (['sourceIdentifier', 'nativeKey']))
    if (!TASK_KEY.test(receipt[key]))
      throw new Error(`receipt ${key} ${show(receipt[key])} is not a TEAM-number task key`);
  if (receipt.nativeKey === receipt.sourceIdentifier)
    throw new Error(
      `receipt nativeKey equals sourceIdentifier ${show(receipt.sourceIdentifier)}, but the fixture renumbers the native row`,
    );
  if (nativeIds.child === nativeIds.parent)
    throw new Error('receipt nativeIds.child equals nativeIds.parent');
  if (nativeIds.parent === ids.issue)
    throw new Error('receipt nativeIds.parent equals source.ids.issue');
  if (nativeIds.child === ids.child)
    throw new Error('receipt nativeIds.child equals source.ids.child');
  const route = '/tasks/source/linear/' + ids.org + '/' + ids.issue;
  const canonicalOrigin = httpsOrigin(receipt.canonicalLink);
  if (canonicalOrigin === null || receipt.canonicalLink !== canonicalOrigin + route)
    throw new Error(
      `receipt canonicalLink ${show(receipt.canonicalLink)} is not the https source route ${route}`,
    );
  return canonicalOrigin;
}

/**
 * Every hash but planHash is the sha256 of the receipt text it covers.
 * @param {SignedNoticeReceipt} receipt
 * @param {Record<string, unknown>} parent @param {Record<string, unknown>} child
 */
function assertReceiptHashes(receipt, parent, child) {
  /** @type {[keyof SignedNoticeHashes, unknown, string][]} */
  const covered = [
    ['legacyNotice', parent.description, 'the source.ids.issue record description'],
    ['tampered', child.description, 'the source.ids.child record description'],
    ['after', receipt.after, 'after'],
    ['business', receipt.business, 'business'],
    [
      'canonicalLinearDescription',
      receipt.canonicalLinearDescription,
      'canonicalLinearDescription',
    ],
  ];
  for (const [name, text, from] of covered)
    if (typeof text !== 'string' || receipt.hashes[name] !== sha256(text))
      throw new Error(`receipt hashes.${name} is not the sha256 of ${from}`);
  if (receipt.after !== receipt.business)
    throw new Error('receipt after differs from business (afterIsBusinessByteForByte)');
}

/**
 * The parent record's legacy notice is a code link on another https origin, signed with the
 * original identity, around the business text.
 * @param {SignedNoticeReceipt} receipt @param {Record<string, unknown>} parent
 * @param {string | null} canonicalOrigin
 */
function assertLegacyNotice(receipt, parent, canonicalOrigin) {
  const { original } = receipt;
  const legacyName = 'source.ids.issue record description';
  const legacy = readManagedNotice(/** @type {string} */ (parent.description), legacyName);
  requireSame(`${legacyName} labels its link`, legacy.label, 'original.code', original.code);
  const legacyOrigin = httpsOrigin(legacy.link);
  if (
    legacyOrigin === null ||
    legacyOrigin === canonicalOrigin ||
    legacy.link !== legacyOrigin + '/tasks/' + original.code
  )
    throw new Error(
      `receipt ${legacyName} links ${show(legacy.link)}, not a legacy-origin code link to /tasks/${original.code}`,
    );
  requireSigned(legacy, legacyName, [
    ['organizationId', original.organizationId, 'original.organizationId'],
    ['sourceId', original.sourceId, 'original.sourceId'],
    ['targetId', original.targetId, 'original.targetId'],
    ['code', original.code, 'original.code'],
  ]);
  if (legacy.body !== receipt.business)
    throw new Error(`receipt ${legacyName} body differs from business`);
}

/**
 * The canonical notice links canonicalLink and is signed for the native target around `after`.
 * @param {SignedNoticeReceipt} receipt
 */
function assertCanonicalNotice(receipt) {
  const { original, nativeIds } = receipt;
  const canonical = readManagedNotice(
    receipt.canonicalLinearDescription,
    'canonicalLinearDescription',
  );
  requireSame(
    'canonicalLinearDescription labels its link',
    canonical.label,
    'the canonical label',
    CANONICAL_LABEL,
  );
  if (canonical.link !== receipt.canonicalLink)
    throw new Error(
      `receipt canonicalLinearDescription links ${show(canonical.link)} instead of canonicalLink ${show(receipt.canonicalLink)}`,
    );
  // The canonical notice keeps the signed source identity and moves only the target to native.
  requireSigned(canonical, 'canonicalLinearDescription', [
    ['organizationId', original.organizationId, 'original.organizationId'],
    ['sourceId', original.sourceId, 'original.sourceId'],
    ['targetId', nativeIds.parent, 'nativeIds.parent'],
    ['code', original.code, 'original.code'],
  ]);
  if (canonical.body !== receipt.after)
    throw new Error('receipt canonicalLinearDescription body differs from after');
}

/**
 * @param {unknown} value
 * @returns {asserts value is SignedNoticeReceipt}
 */
function assertSignedNoticeReceipt(value) {
  if (!isObject(value)) throw new Error('receipt must be an object');
  requireStrings(value, '', [
    'scope',
    'dialect',
    'sourceIdentifier',
    'nativeKey',
    'canonicalLink',
    'canonicalLinearDescription',
    'after',
    'business',
  ]);
  requireHashDigests(requireObject(value, 'hashes'));
  requireStrings(requireObject(value, 'original'), 'original.', [
    'organizationId',
    'sourceId',
    'targetId',
    'code',
  ]);
  requireReceiptSource(requireObject(value, 'source'));
  requireStrings(requireObject(value, 'nativeIds'), 'nativeIds.', ['parent', 'child']);
  requireInvariants(value.invariants);
  assertReceiptConsistent(/** @type {SignedNoticeReceipt} */ (/** @type {unknown} */ (value)));
}

/** @param {Record<string, unknown>} hashes the receipt's hashes object */
function requireHashDigests(hashes) {
  for (const name of [
    'legacyNotice',
    'tampered',
    'after',
    'business',
    'canonicalLinearDescription',
    'planHash',
  ])
    if (typeof hashes[name] !== 'string' || !HEX64.test(hashes[name]))
      throw new Error(`receipt hashes.${name} must be a sha256 hex digest`);
}

/** @param {Record<string, unknown>} source the receipt's source object */
function requireReceiptSource(source) {
  if (!('manifest' in source)) throw new Error('receipt source.manifest is required');
  if (!isObject(source.data) || !Object.values(source.data).every(Array.isArray))
    throw new Error('receipt source.data must map collections to arrays');
  if (!isObject(source.ids)) throw new Error('receipt source.ids must be an object');
  requireStrings(source.ids, 'source.ids.', ['org', 'issue', 'child']);
}

/** Exactly the shared invariants, each a boolean that holds. @param {unknown} invariants */
function requireInvariants(invariants) {
  if (!isObject(invariants)) throw new Error('receipt invariants must be an object');
  for (const name of SIGNED_NOTICE_INVARIANTS)
    if (!(name in invariants)) throw new Error(`receipt missing invariant ${name}`);
  for (const [name, holds] of Object.entries(invariants)) {
    if (!INVARIANT_SET.has(name)) throw new Error(`receipt has unexpected invariant ${name}`);
    if (typeof holds !== 'boolean') throw new Error(`receipt invariant ${name} is not boolean`);
    if (!holds) throw new Error(`receipt invariant ${name} is false`);
  }
}

/**
 * Validates helper stdout (or its in-process result) against the exact shared contract.
 * @param {unknown} value
 * @returns {SignedNoticeReceipt}
 */
export function parseSignedNoticeReceipt(value) {
  assertSignedNoticeReceipt(value);
  return value;
}

/**
 * Reads back a file that was just written; throws when it is missing or empty.
 * @param {string} dir @param {string} file @returns {SignedNoticeArtifact}
 */
export function captureArtifact(dir, file) {
  const path = join(dir, file);
  if (!existsSync(path)) throw new Error(`evidence artifact ${file} is missing`);
  const bytes = readFileSync(path);
  if (bytes.length === 0) throw new Error(`evidence artifact ${file} is empty`);
  return { file, sha256: sha256(bytes), bytes: bytes.length };
}

/** @param {Record<string, unknown>} value @param {string[]} keys @param {string} path */
function keyProblems(value, keys, path) {
  const allowed = new Set(keys);
  return [
    ...keys.filter((key) => !(key in value)).map((key) => `${path} is missing ${key}`),
    ...Object.keys(value)
      .filter((key) => !allowed.has(key))
      .map((key) => `${path} has unexpected field ${key}`),
  ];
}

/** @param {unknown} value @param {string} path @returns {string[]} */
function artifactProblems(value, path) {
  if (!isObject(value)) return [`${path} must be an artifact object`];
  const problems = keyProblems(value, ARTIFACT_KEYS, path);
  if (!isText(value.file)) problems.push(`${path}.file must be a non-empty string`);
  if (typeof value.sha256 !== 'string' || !HEX64.test(value.sha256))
    problems.push(`${path}.sha256 must be a sha256 hex digest`);
  if (typeof value.bytes !== 'number' || !Number.isInteger(value.bytes) || value.bytes <= 0)
    problems.push(`${path}.bytes must be a positive integer`);
  return problems;
}

/** @param {unknown} value @param {string} path @returns {string[]} */
function phaseProblems(value, path) {
  if (!isObject(value)) return [`${path} must be a phase object`];
  const name = value.phase;
  if (typeof name !== 'string' || !PHASE_SET.has(name))
    return [`${path}.phase ${show(name)} is not one of ${show(SIGNED_NOTICE_PHASES)}`];
  const keys = PHASE_KEYS[/** @type {SignedNoticePhaseName} */ (name)];
  const problems = keyProblems(value, keys, path);
  for (const key of keys) {
    if (key === 'screenshot') problems.push(...artifactProblems(value[key], `${path}.screenshot`));
    else if (key === 'e2eNativeKeyEqualsSourceIdentifier') {
      if (typeof value[key] !== 'boolean') problems.push(`${path}.${key} must be boolean`);
    } else if (!isText(value[key])) problems.push(`${path}.${key} must be a non-empty string`);
  }
  return problems;
}

/** @param {unknown} value @param {string} path @returns {string[]} */
function checkProblems(value, path) {
  if (!isObject(value)) return [`${path} must be a check object`];
  const problems = keyProblems(value, CHECK_KEYS, path);
  if (value.phase !== 'helper' && !(typeof value.phase === 'string' && PHASE_SET.has(value.phase)))
    problems.push(`${path}.phase ${show(value.phase)} is not helper or a phase`);
  if (!isText(value.name)) problems.push(`${path}.name must be a non-empty string`);
  if (typeof value.value !== 'boolean') problems.push(`${path}.value must be boolean`);
  return problems;
}

/** @param {string} url @returns {string | null} */
function pathnameOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

/** The ordered checks of a passed run: helper invariants, then each phase's checks. */
function expectedChecks() {
  return [
    ...SIGNED_NOTICE_INVARIANTS.map((name) => ({ phase: 'helper', name })),
    ...SIGNED_NOTICE_PHASES.flatMap((phase) =>
      SIGNED_NOTICE_PHASE_CHECKS[phase].map((name) => ({ phase, name })),
    ),
  ];
}

/**
 * Cross-binds a passed record: every phase is on one native task, bound to its artifact and to
 * the helper receipt; every expected check is present, in order, and true.
 * @param {Record<string, unknown>} value @param {SignedNoticeReceipt | null} helper
 * @returns {string[]}
 */
function passedProblems(value, helper) {
  const problems = [];
  if (value.error !== null) problems.push(`passed provenance has error ${show(value.error)}`);
  if (value.helper === null) problems.push('passed provenance needs a helper receipt');
  const artifacts = Array.isArray(value.artifacts) ? value.artifacts : [];
  const names = artifacts.map((item) => (isObject(item) ? item.file : null));
  if (show(names) !== show(SIGNED_NOTICE_SCREENSHOTS))
    problems.push(
      `artifacts ${show(names)} differ from the ordered ${show(SIGNED_NOTICE_SCREENSHOTS)}`,
    );
  const phases = Array.isArray(value.phases) ? value.phases : [];
  const phaseNames = phases.map((item) => (isObject(item) ? item.phase : null));
  const ordered = show(phaseNames) === show(SIGNED_NOTICE_PHASES);
  if (!ordered)
    problems.push(
      `phases ${show(phaseNames)} differ from the ordered ${show(SIGNED_NOTICE_PHASES)}`,
    );
  problems.push(...checkListProblems(value.checks));
  if (!ordered || !helper || !phases.every(isObject)) return problems;
  problems.push(
    ...phaseBindingProblems(/** @type {Record<string, unknown>[]} */ (phases), artifacts, helper),
  );
  return problems;
}

/**
 * Every expected check is listed, in order, and every recorded check is true.
 * @param {unknown} value the record's checks @returns {string[]}
 */
function checkListProblems(value) {
  const problems = [];
  const checks = Array.isArray(value) ? value : [];
  const expected = expectedChecks();
  /** `phase.name` of a recorded check, for comparison and messages. */
  const checkName = (/** @type {Record<string, unknown>} */ item) =>
    `${String(item.phase)}.${String(item.name)}`;
  const listed = checks.map((item) => (isObject(item) ? checkName(item) : null));
  const wanted = expected.map((item) => `${item.phase}.${item.name}`);
  if (show(listed) !== show(wanted))
    problems.push(`checks ${show(listed)} differ from the ordered expected checks ${show(wanted)}`);
  for (const item of checks)
    if (isObject(item) && item.value !== true)
      problems.push(`check ${checkName(item)} is ${show(item.value)}, not true`);
  return problems;
}

/**
 * Binds the four ordered phases to their artifacts, to one native task and to the helper receipt.
 * @param {Record<string, unknown>[]} phases @param {unknown[]} artifacts
 * @param {SignedNoticeReceipt} helper @returns {string[]}
 */
function phaseBindingProblems(phases, artifacts, helper) {
  const problems = [];
  const [before, canonical, cleanup, route] = phases;
  phases.forEach((phase, index) => {
    const artifact = artifacts[index];
    if (
      !isObject(phase.screenshot) ||
      !isObject(artifact) ||
      ARTIFACT_KEYS.some((key) => phase.screenshot?.[key] !== artifact[key])
    )
      problems.push(`phases[${index}].screenshot differs from artifacts[${index}]`);
    const taskPath = '/tasks/' + String(route.e2eNativeTaskId);
    if (typeof phase.url !== 'string' || pathnameOf(phase.url) !== taskPath)
      problems.push(`phases[${index}].url ${show(phase.url)} is not the native task ${taskPath}`);
  });
  /** @type {[Record<string, unknown>, string, unknown, string][]} */
  const bindings = [
    [before, 'readbackSha256', helper.hashes.legacyNotice, 'helper hashes.legacyNotice'],
    [before, 'signedCode', helper.original.code, 'helper original.code'],
    [
      canonical,
      'readbackSha256',
      helper.hashes.canonicalLinearDescription,
      'helper hashes.canonicalLinearDescription',
    ],
    [cleanup, 'readbackSha256', helper.hashes.after, 'helper hashes.after'],
    [route, 'route', pathnameOf(helper.canonicalLink), 'the helper canonicalLink path'],
    [route, 'sourceIssueId', helper.source.ids.issue, 'helper source.ids.issue'],
    [route, 'signedCode', helper.original.code, 'helper original.code'],
    [route, 'sourceIdentifier', helper.sourceIdentifier, 'helper sourceIdentifier'],
    [route, 'helperNativeKey', helper.nativeKey, 'helper nativeKey'],
    [
      route,
      'e2eNativeKeyEqualsSourceIdentifier',
      route.e2eNativeKey === route.sourceIdentifier,
      'e2eNativeKey === sourceIdentifier',
    ],
  ];
  for (const [phase, key, want, source] of bindings)
    if (phase[key] !== want)
      problems.push(`${String(phase.phase)} ${key} ${show(phase[key])} differs from ${source}`);
  if (route.sourceIssueId === route.e2eNativeTaskId)
    problems.push('source-route sourceIssueId equals the native task id');
  return problems;
}

/**
 * Every reason `value` is not an exact provenance record for `browser` (and `head`, when given).
 * Pure: it reads no files.
 * @param {unknown} value @param {SignedNoticeExpectation} expected @returns {string[]}
 */
export function provenanceProblems(value, { browser, head }) {
  if (!BROWSER_SET.has(browser)) throw new Error(`unsupported expected browser ${show(browser)}`);
  if (head !== undefined && !isCommitSha(head))
    throw new Error(`expected head ${show(head)} is not a commit SHA`);
  if (!isObject(value)) return ['provenance is not an object'];
  const problems = keyProblems(value, PROVENANCE_KEYS, 'provenance');
  if (!isText(value.scope) || !value.scope.trim())
    problems.push('scope must be a non-empty string');
  problems.push(
    ...ciHeadProblems(value.ciHead, head),
    ...ciProblems(value.ci),
    ...browserProblems(value.browser, browser),
  );
  if (!Array.isArray(value.gaps) || !value.gaps.length || !value.gaps.every(isText))
    problems.push('gaps must be a non-empty array of non-empty strings');
  problems.push(...recordListProblems(value));
  const parsed = parseHelperField(value.helper);
  problems.push(...parsed.problems, ...statusProblems(value, parsed.helper));
  return problems;
}

/** @param {unknown} ciHead @param {string | undefined} head @returns {string[]} */
function ciHeadProblems(ciHead, head) {
  if (!isCommitSha(ciHead)) return [`ciHead ${show(ciHead)} is not a 40-hex commit SHA`];
  if (head !== undefined && ciHead !== head)
    return [`ciHead ${String(ciHead)} differs from the checked head ${head}`];
  return [];
}

/** @param {unknown} ci @returns {string[]} */
function ciProblems(ci) {
  if (!isObject(ci)) return ['ci must be an object of CI environment values'];
  const problems = keyProblems(ci, CI_KEYS, 'ci');
  for (const key of CI_KEYS)
    if (ci[key] !== null && typeof ci[key] !== 'string')
      problems.push(`ci.${key} must be a string or null`);
  return problems;
}

/** @param {unknown} recorded @param {SignedNoticeBrowser} browser @returns {string[]} */
function browserProblems(recorded, browser) {
  if (typeof recorded !== 'string' || !BROWSER_SET.has(recorded))
    return [`browser ${show(recorded)} is not one of ${show(SIGNED_NOTICE_BROWSERS)}`];
  if (recorded !== browser)
    return [`browser ${recorded} provenance is in the ${browser} evidence directory`];
  return [];
}

/** Each artifact, phase and check entry. @param {Record<string, unknown>} value @returns {string[]} */
function recordListProblems(value) {
  /** @type {string[]} */
  const problems = [];
  for (const [key, check] of /** @type {const} */ ([
    ['artifacts', artifactProblems],
    ['phases', phaseProblems],
    ['checks', checkProblems],
  ])) {
    const list = value[key];
    if (!Array.isArray(list)) problems.push(`${key} must be an array`);
    else list.forEach((item, index) => problems.push(...check(item, `${key}[${index}]`)));
  }
  return problems;
}

/**
 * The recorded helper receipt, parsed; null when none was recorded or it is invalid.
 * @param {unknown} recorded
 * @returns {{ helper: SignedNoticeReceipt | null, problems: string[] }}
 */
function parseHelperField(recorded) {
  if (recorded === null) return { helper: null, problems: [] };
  try {
    return { helper: parseSignedNoticeReceipt(recorded), problems: [] };
  } catch (error) {
    return {
      helper: null,
      problems: [`helper ${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

/**
 * @param {Record<string, unknown>} value @param {SignedNoticeReceipt | null} helper
 * @returns {string[]}
 */
function statusProblems(value, helper) {
  if (value.status === 'passed') return passedProblems(value, helper);
  if (value.status === 'failed-or-incomplete')
    return isText(value.error) ? [] : ['failed provenance needs a non-empty error'];
  return [`status ${show(value.status)} is neither "passed" nor "failed-or-incomplete"`];
}

/**
 * Lists every reason `dir` is not one complete, passed signed-notice evidence bundle for the
 * expected browser (and head).
 * @param {string} dir @param {SignedNoticeExpectation} expected @returns {string[]}
 */
export function evidenceDirProblems(dir, expected) {
  /** @type {unknown} */
  let provenance;
  try {
    provenance = JSON.parse(readFileSync(join(dir, SIGNED_NOTICE_PROVENANCE), 'utf8'));
  } catch (error) {
    return [`${SIGNED_NOTICE_PROVENANCE} unreadable: ${String(error)}`];
  }
  const problems = provenanceProblems(provenance, expected);
  if (!isObject(provenance)) return problems;
  if (provenance.status !== 'passed')
    problems.push(`provenance status is ${show(provenance.status)}, not "passed"`);
  const listed = Array.isArray(provenance.artifacts) ? provenance.artifacts : [];
  for (const file of SIGNED_NOTICE_SCREENSHOTS)
    problems.push(...screenshotFileProblems(dir, file, listed));
  for (const file of readdirSync(dir))
    if (/^signed-notice-.*\.png$/.test(file) && !SCREENSHOT_SET.has(file))
      problems.push(`unexpected ${file}`);
  return problems;
}

/**
 * The expected screenshot exists, is non-empty and matches its provenance entry, if listed.
 * @param {string} dir @param {string} file @param {unknown[]} listed provenance artifacts
 * @returns {string[]}
 */
function screenshotFileProblems(dir, file, listed) {
  const path = join(dir, file);
  if (!existsSync(path)) return [`${file} missing`];
  const problems = [];
  const bytes = readFileSync(path);
  if (bytes.length === 0) problems.push(`${file} empty`);
  const entry = listed.find((item) => isObject(item) && item.file === file);
  if (isObject(entry) && (entry.sha256 !== sha256(bytes) || entry.bytes !== bytes.length))
    problems.push(`${file} sha256 mismatch with provenance`);
  return problems;
}

/**
 * Validates the record, writes it, reads the bytes back, re-parses and re-validates them and,
 * for a passed record, requires the complete on-disk bundle. Every failure throws.
 * @param {string} dir @param {unknown} record @param {{ browser: SignedNoticeBrowser }} expected
 */
export function persistProvenance(dir, record, { browser }) {
  const invalid = provenanceProblems(record, { browser });
  if (invalid.length) throw new Error('invalid provenance: ' + invalid.join('; '));
  const path = join(dir, SIGNED_NOTICE_PROVENANCE);
  const text = JSON.stringify(record, null, 2) + '\n';
  writeFileSync(path, text);
  const readback = readFileSync(path, 'utf8');
  if (readback !== text) throw new Error('provenance readback differs');
  /** @type {unknown} */
  const reparsed = JSON.parse(readback);
  const reread = provenanceProblems(reparsed, { browser });
  if (reread.length) throw new Error('provenance readback invalid: ' + reread.join('; '));
  if (!isObject(reparsed) || reparsed.status !== 'passed') return;
  const problems = evidenceDirProblems(dir, { browser });
  if (problems.length) throw new Error('evidence incomplete: ' + problems.join('; '));
}

/**
 * Runs after the test body. A provenance failure fails a passing body; with a failing body,
 * both errors surface together. Nothing is swallowed: whether persist failed is tracked apart
 * from what it threw, so a falsy thrown value (`false`, `0`, `''`) still fails the run.
 * @param {{ ok: true } | { ok: false, error: unknown }} outcome
 * @param {() => void | Promise<void>} persist
 */
export async function finalizeEvidence(outcome, persist) {
  /** @type {{ failed: false } | { failed: true, error: unknown }} */
  let provenance = { failed: false };
  try {
    await persist();
  } catch (error) {
    provenance = { failed: true, error: error ?? new Error('provenance failed') };
  }
  if (!outcome.ok) {
    if (provenance.failed)
      throw new AggregateError(
        [outcome.error, provenance.error],
        'test body failed and its provenance also failed',
      );
    throw outcome.error;
  }
  if (provenance.failed) throw provenance.error;
}

/** @param {string} dir @param {string} name @returns {string[]} */
function filesNamed(dir, name) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((path) => path === name || path.endsWith('/' + name))
    .map((path) => join(dir, path));
}

/**
 * Each browser needs at least one non-empty source-task-link.png under `root/<browser>`. Pure
 * read-only check; it reports every candidate with its size and digest.
 * @param {string} root
 */
export function checkSourceTaskLinks(root) {
  /** @type {Record<string, { ok: boolean, files: SignedNoticeArtifact[], problems: string[] }>} */
  const browsers = {};
  for (const browser of SIGNED_NOTICE_BROWSERS) {
    const files = filesNamed(join(root, browser), SIGNED_NOTICE_SOURCE_TASK_LINK).map((path) => {
      const bytes = readFileSync(path);
      return { file: relative(root, path), bytes: bytes.length, sha256: sha256(bytes) };
    });
    const ok = files.some((file) => file.bytes > 0);
    const problems = ok ? [] : [`no non-empty ${SIGNED_NOTICE_SOURCE_TASK_LINK} under ${browser}`];
    for (const file of files) if (!file.bytes) problems.push(`${file.file} is empty`);
    browsers[browser] = { ok, files, problems };
  }
  return { ok: Object.values(browsers).every((result) => result.ok), browsers };
}

/**
 * CI completeness for one commit: every browser needs at least one complete, passed bundle under
 * `root/<browser>` whose provenance names that browser and `head`, and its own source-task-link.
 * @param {string} root @param {string} head
 */
export function checkArtifacts(root, head) {
  if (!isCommitSha(head)) throw new Error(`check-artifacts head ${show(head)} is not a commit SHA`);
  const links = checkSourceTaskLinks(root);
  /** @type {Record<string, { ok: boolean, complete: string[], problems: Record<string, string[]>, sourceTaskLink: (typeof links.browsers)[string] }>} */
  const browsers = {};
  for (const browser of SIGNED_NOTICE_BROWSERS) {
    const dirs = filesNamed(join(root, browser), SIGNED_NOTICE_PROVENANCE).map((path) =>
      dirname(path),
    );
    /** @type {Record<string, string[]>} */
    const problems = {};
    const complete = [];
    for (const dir of dirs) {
      const found = evidenceDirProblems(dir, { browser, head });
      if (found.length) problems[relative(root, dir)] = found;
      else complete.push(relative(root, dir));
    }
    if (!dirs.length) problems[browser] = [`no ${SIGNED_NOTICE_PROVENANCE}`];
    const sourceTaskLink = links.browsers[browser];
    browsers[browser] = {
      ok: complete.length > 0 && sourceTaskLink.ok,
      complete,
      problems,
      sourceTaskLink,
    };
  }
  return { ok: Object.values(browsers).every((result) => result.ok), browsers };
}

// Run-scoped supervision. A deadline or a forwarded signal must reach every descendant, and a run
// must not settle while one survives. The E2E -> fixture helper -> CLI chain nests one runBounded
// inside another and the CLI leads its own group; any descendant may also setsid() and, once its
// parent exits, be reparented beyond reach of group and parent links. So each run gives its child
// a unique marker variable that every descendant inherits: the run's processes are those whose
// /proc environ carries it, plus the members of the child's group. A stop first gives the child's
// group `graceMs` after SIGTERM to stop its own children and remove its temp dirs (the helper's
// nested runBounded forwards the signal to its CLI); then every process of the run still live is
// sent SIGKILL, re-scanning until two consecutive scans find none or REAP_MS passed. The error
// names the pids sent SIGKILL, those whose SIGKILL was refused (EPERM) and those still live at the
// deadline: a sent signal is an attempt, and only a fresh scan that no longer finds a process
// shows that it exited.
//
// Pid numbers are reused, so a process is identified by its pid plus its start time from
// /proc/<pid>/stat, re-read right before every signal; a zombie counts as gone, since in a job
// container without an init nothing may ever reap it. The child's group number is signalled or
// searched only while a process verified by its start time still exists in that group: Linux hands
// out no number that still names a process or a process group, so that process pins the number to
// this run's group. A search counts only if the group is still held after it, so the pin spans
// the whole listing. The child pins its group only until it is reaped, and a descendant that drops
// the marker but stays in the group would then go unseen. So the child is started through /bin/sh,
// which first forks an anchor into the group and then execs the command in place, keeping its pid,
// group leadership and exact exit status. The anchor is a `sleep` that ignores the graceful
// signals, holds none of the supervisor's pipes and carries a per-run token in its own environment
// only; a scan recognises it by that token even after the child was reaped, then by pid and start
// time. It is sent SIGKILL only after the final scans and kills, by that identity, and sleeps no
// longer than the run's longest supervision, so a SIGKILLed supervisor leaks it for at most that
// long. A child that exits while its anchor is gone fails: its group can no longer be searched.
//
// Limits: there is no kernel containment (no cgroup, PID namespace, subreaper or pidfd). Not
// found: a process that both execs with an environment lacking the marker and leaves the child's
// group (setsid or setpgid). A run that kills its own anchor, for example by SIGKILLing its own
// group, keeps its group searchable only until the child is reaped. A chain that forks and exits
// faster than consecutive scans could in theory slip past the bounded rescans. Between a
// start-time check and kill() a short window remains in which the process may die and its number
// be reused, since Node and Bun expose no pidfd signalling. Since sh forked the anchor before the
// exec, it is the command's own child: a command that waits for every child of its process (wait()
// until ECHILD) waits for the anchor too and runs into its deadline. A released anchor stays a
// zombie until reaped: in a job container whose init never reaps, each run leaves one, pinning its
// numbers. A command /bin/sh cannot exec is reported as ENOENT (sh status 127) or EACCES (any other
// status), not by the kernel's errno. LAUNCH restores PWD, OLDPWD and SHLVL, which sh sets by
// itself, but sh may still alter a given IFS, OPTIND or PPID (dash does), and a bash or busybox
// /bin/sh may add SHLVL or PATH. Without /proc or /bin/sh no run starts, since containment could
// not be checked. A process of the run that this process may not signal (EPERM) is reported as
// refused and, while it lives, keeps the run failing; nothing here can end it.
/** Prefix of the run markers; the marks of enclosing runs pass on even into a replaced env. */
export const SIGNED_NOTICE_RUN_MARK = 'SIGNED_NOTICE_RUN_';
const POLL_MS = 25;
const REAP_MS = 5000;
const DEFAULT_GRACE_MS = 2000;
const RERAISE_DELAY_MS = 50;
const FORWARDED_SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP']);
const NUL = Buffer.from([0]);
/** Environment variable of the anchor alone; its value is the run's random token. */
const ANCHOR_VAR = 'SIGNED_NOTICE_ANCHOR';
/** How long an anchor outlives the run's deadline, grace period and reap waits. */
const ANCHOR_SLACK_MS = 10000;
/** Variables /bin/sh adds or changes by itself; LAUNCH restores each as the caller gave it. */
const SHELL_MANAGED = ['PWD', 'OLDPWD', 'SHLVL'];
/**
 * Run as `sh -c LAUNCH sh <anchor seconds> <set, value> x3 (SHELL_MANAGED) cmd ...args`. Only
 * builtins run before the exec: any other fork would inherit the token in its environment and
 * could be taken for the anchor. A failed exec leaves sh alive to run its EXIT trap, which reports
 * sh's exit status on fd 3 (bash reaches it only with execfail); a successful exec closes fd 3.
 */
const LAUNCH = [
  '(trap "" TERM INT HUP; cd /; PATH="$PATH:/usr/bin:/bin"; exec sleep "$1") </dev/null >/dev/null 2>&1 3>&- &',
  `unset ${ANCHOR_VAR}`,
  'if [ "$2" = 1 ]; then PWD=$3; export PWD; else unset PWD; fi',
  'if [ "$4" = 1 ]; then OLDPWD=$5; export OLDPWD; else unset OLDPWD; fi',
  'if [ "$6" = 1 ]; then SHLVL=$7; export SHLVL; else unset SHLVL; fi',
  'shift 7',
  '[ -z "$BASH_VERSION" ] || shopt -s execfail',
  `trap 'echo "$?" >&3' EXIT`,
  'exec "$@" 3>&-',
].join('\n');
/** @typedef {{ terminate: (signal: NodeJS.Signals) => Promise<void>, kill: () => void }} ActiveRun */
/** @type {Set<ActiveRun>} */
const activeRuns = new Set();
/** The first forwarded signal this process received; no run starts after it. */
/** @type {NodeJS.Signals | null} */
let terminatedBy = null;
/** True while runTerminable decides how this process exits after a forwarded signal. */
let ownsExit = false;
let listening = false;

/**
 * What one signal attempt did: `sent` (kill() succeeded: the kernel accepted it for the process,
 * or for at least one member of a group), `gone` (not signalled: ESRCH, or the target no longer
 * verifiably belongs to this run) or `denied` (EPERM: it exists but is not ours to signal). A
 * sent signal is not proof of exit; only a later scan that no longer finds the process is.
 * @typedef {'sent' | 'gone' | 'denied'} SignalOutcome
 */
/** @typedef {(target: number, signal: NodeJS.Signals) => unknown} Kill */
/** @type {Kill} */
const processKill = (target, signal) => process.kill(target, signal);

/**
 * @param {number} target a pid, or a negated process group id
 * @param {NodeJS.Signals} signal
 * @param {Kill} [kill] test seam replacing process.kill
 * @returns {SignalOutcome} any error other than ESRCH or EPERM is thrown
 */
function send(target, signal, kill = processKill) {
  try {
    kill(target, signal);
    return 'sent';
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ESRCH') return 'gone';
    if (code === 'EPERM') return 'denied';
    throw error;
  }
}
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The identity fields of /proc/<pid>/stat, or null once the number names no process. `start` is
 * the start time in clock ticks since boot, which together with the pid names one process.
 * @param {number} pid @returns {{ state: string, pgid: number, start: string } | null}
 */
function procStat(pid) {
  let stat;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // The command name may hold spaces and parentheses; the fields after its last ')' are fixed.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { state: fields[0] ?? '', pgid: Number(fields[2]), start: fields[19] ?? '' };
}
/** A zombie (Z) or dead (X) process runs nothing more; without a reaper it may never vanish. */
const isLive = (/** @type {ReturnType<typeof procStat>} */ stat) =>
  stat !== null && stat.state !== 'Z' && stat.state !== 'X';

/**
 * The child's process group. `start`: the child's start time, recorded right after spawn (null
 * when it could not be read). `anchorToken`: the value of ANCHOR_VAR in the anchor's environment
 * (null: no anchor was started). `anchor`: the anchor's pid and start time once a scan found it.
 * `members`: pid -> start of every live group member seen in a scan the group stayed held across.
 * @typedef {{ pgid: number, start: string | null, anchorToken: string | null, anchor: { pid: number, start: string } | null, members: Map<number, string> }} RunGroup
 */

/**
 * Whether a process of this run, verified by its start time, still exists in the group and so
 * pins its number: the unreaped child, which leads it, or the recorded anchor, while still in it.
 * Zombies count: until reaped they keep their numbers.
 * @param {RunGroup} group @returns {boolean}
 */
function groupHeld(group) {
  if (group.start !== null && procStat(group.pgid)?.start === group.start) return true;
  const { anchor } = group;
  if (anchor === null) return false;
  const stat = procStat(anchor.pid);
  return stat?.start === anchor.start && stat.pgid === group.pgid;
}

/**
 * Signals the whole group only while it is held, verified in the same synchronous step.
 * @param {RunGroup} group @param {NodeJS.Signals} signal
 * @returns {SignalOutcome} gone: not held, or no member left
 */
const signalGroup = (group, signal) => (groupHeld(group) ? send(-group.pgid, signal) : 'gone');

/**
 * Signals `pid` only while it is still the live process that started at `start`.
 * @param {number} pid @param {string} start @param {NodeJS.Signals} signal
 * @param {Kill} [kill] test seam replacing process.kill
 * @returns {SignalOutcome} gone: also a zombie, or the number now names another process
 */
function signalProcess(pid, start, signal, kill = processKill) {
  const stat = procStat(pid);
  return isLive(stat) && stat?.start === start ? send(pid, signal, kill) : 'gone';
}

/** @param {string} name a /proc entry @returns {Buffer | null} its environment framed by NULs */
function environOf(name) {
  try {
    return Buffer.concat([NUL, readFileSync(`/proc/${name}/environ`), NUL]);
  } catch {
    // Exited while listing, or not ours to read.
    return null;
  }
}

/**
 * The live processes of a run, pid -> start, never its anchor: every non-zombie whose environment
 * carries `mark` (null: group members only), or that is a member of the child's group. Group
 * membership by pgid counts only if the group is held once the listing is done, and is recorded
 * so that it outlasts both holders. Also records the anchor the first time a scan sees it. Other
 * users' processes cannot be read and are skipped. Exported as a test seam for killRun.
 * @param {string | null} mark @param {RunGroup} group @returns {Map<number, string>}
 */
export function scanRun(mark, group) {
  const marked = mark === null ? null : Buffer.from(`\0${mark}=1\0`);
  const token =
    group.anchor === null && group.anchorToken !== null
      ? Buffer.from(`\0${ANCHOR_VAR}=${group.anchorToken}\0`)
      : null;
  /** @type {Map<number, string>} */
  const found = new Map();
  /** @type {Map<number, string>} */
  const inGroup = new Map();
  const scan = { marked, token, group, found, inGroup };
  for (const name of readdirSync('/proc')) if (/^\d+$/.test(name)) scanProcEntry(name, scan);
  // Held now means held throughout: a holder verified by its start time existed all along, and
  // the anchor joined the group before the child ran, so before the child could be reaped.
  if (groupHeld(group))
    for (const [pid, start] of inGroup) {
      group.members.set(pid, start);
      found.set(pid, start);
    }
  return found;
}

/**
 * One scanRun step for the numeric /proc entry `name`: skips the dead and the recorded anchor,
 * keeps recorded members, records the anchor when its token is found, and otherwise collects
 * group members into `inGroup` and marked processes into `found`.
 * @param {string} name
 * @param {{ marked: Buffer | null, token: Buffer | null, group: RunGroup, found: Map<number, string>, inGroup: Map<number, string> }} scan
 */
function scanProcEntry(name, { marked, token, group, found, inGroup }) {
  const pid = Number(name);
  const stat = procStat(pid);
  if (!stat || !isLive(stat)) return;
  const known = group.anchor;
  if (known !== null && known.pid === pid && known.start === stat.start) return;
  if (group.members.get(pid) === stat.start) {
    found.set(pid, stat.start);
    return;
  }
  const member = stat.pgid === group.pgid;
  // Past sh's exec only the anchor has the token; sh itself, until then, is the leader.
  const anchorCandidate = token !== null && known === null && member && pid !== group.pgid;
  const environ = marked || anchorCandidate ? environOf(name) : null;
  if (token !== null && anchorCandidate && environ?.includes(token)) {
    claimAnchor(group, pid, stat.start);
    return;
  }
  if (member) inGroup.set(pid, stat.start);
  if (marked && environ?.includes(marked)) found.set(pid, stat.start);
}

/**
 * The anchor never leaves the group; a start time unchanged across the environ read ties the
 * token to this process.
 * @param {RunGroup} group @param {number} pid @param {string} start read before the environ
 */
function claimAnchor(group, pid, start) {
  if (procStat(pid)?.start === start) group.anchor = { pid, start };
}

/** @param {RunGroup} group @param {number} ms @returns {Promise<boolean>} true once no member lives */
async function waitGroupGone(group, ms) {
  const deadline = Date.now() + ms;
  while (scanRun(null, group).size) {
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/**
 * Two consecutive scans, POLL_MS apart, finding no live process of the run: one empty scan may
 * have raced a fork whose parent exited right after it.
 * @param {string} mark @param {RunGroup} group @returns {Promise<Map<number, string>>} what lives
 */
async function confirmQuiet(mark, group) {
  const first = scanRun(mark, group);
  if (first.size) return first;
  await sleep(POLL_MS);
  return scanRun(mark, group);
}

/**
 * What killRun did. `sent`: pids whose SIGKILL kill() accepted. `denied`: pids whose SIGKILL was
 * refused with EPERM. `present`: pids a fresh scan still found live at the deadline; empty only
 * once two consecutive scans found none. A pid in `sent` but not in `present` was no longer found
 * live by the final scans; a pid in `denied` while still live is always in `present`.
 * @typedef {{ sent: number[], denied: number[], present: number[] }} KillOutcome
 */

/**
 * Sends SIGKILL to every process of the run but its anchor, re-scanning until two consecutive
 * fresh scans POLL_MS apart find none live, or REAP_MS passed. Each is signalled by its own
 * identity, never the group as a whole, which would also end the anchor that keeps the group
 * searchable. Settlement never rests on the signals sent so far: one that forked and died before
 * its kill leaves only its child, and one whose signal was refused stays live; a later fresh scan
 * finds either.
 * @param {string} mark @param {RunGroup} group
 * @param {typeof scanRun} [scan] test seam replacing the scan
 * @param {Kill} [kill] test seam replacing process.kill
 * @returns {Promise<KillOutcome>}
 */
export async function killRun(mark, group, scan = scanRun, kill = processKill) {
  /** @type {Set<number>} */
  const sent = new Set();
  /** @type {Set<number>} */
  const denied = new Set();
  const deadline = Date.now() + REAP_MS;
  let quiet = 0;
  for (;;) {
    const found = scan(mark, group);
    for (const [pid, start] of found) {
      const outcome = signalProcess(pid, start, 'SIGKILL', kill);
      if (outcome === 'sent') sent.add(pid);
      else if (outcome === 'denied') denied.add(pid);
    }
    quiet = found.size ? 0 : quiet + 1;
    if (quiet >= 2) return { sent: [...sent], denied: [...denied], present: [] };
    if (found.size && Date.now() >= deadline)
      return { sent: [...sent], denied: [...denied], present: [...found.keys()] };
    await sleep(POLL_MS);
  }
}

/**
 * The error notes for a killRun outcome. A sent signal is reported as an attempt, never as a
 * kill; refusals and survivors are named separately.
 * @param {KillOutcome} outcome @returns {string[]}
 */
export function killNotes({ sent, denied, present }) {
  const notes = [];
  if (sent.length) notes.push(`sent SIGKILL to pids ${sent.join(', ')} of this run`);
  if (denied.length) notes.push(`SIGKILL denied (EPERM) for pids ${denied.join(', ')} of this run`);
  if (present.length)
    notes.push(
      `pids ${present.join(', ')} of this run were still live ${REAP_MS} ms into the SIGKILL backstop`,
    );
  return notes;
}

/**
 * Ends the anchor once the run's final scans and kills are done: SIGKILL by its recorded identity,
 * then a wait until it no longer runs, so that no enclosing run's scan finds it live.
 * @param {RunGroup} group
 * @returns {Promise<'released' | 'denied' | 'present'>} released: no anchor, or it no longer runs;
 * denied: SIGKILL refused (EPERM) and the anchor lives; present: still live REAP_MS after SIGKILL
 * was sent
 */
async function releaseAnchor(group) {
  const { anchor } = group;
  if (anchor === null) return 'released';
  const outcome = signalProcess(anchor.pid, anchor.start, 'SIGKILL');
  if (outcome === 'gone') return 'released';
  if (outcome === 'denied') return 'denied';
  const deadline = Date.now() + REAP_MS;
  for (;;) {
    const stat = procStat(anchor.pid);
    if (!isLive(stat) || stat?.start !== anchor.start) return 'released';
    if (Date.now() >= deadline) return 'present';
    await sleep(1);
  }
}

/**
 * The error note for an anchor releaseAnchor did not release.
 * @param {RunGroup} group @param {'denied' | 'present'} outcome @returns {string}
 */
const anchorNote = (group, outcome) =>
  outcome === 'denied'
    ? `SIGKILL denied (EPERM) for anchor ${group.anchor?.pid}, which is still live`
    : `anchor ${group.anchor?.pid} was still live ${REAP_MS} ms after SIGKILL was sent to it`;

/** @param {NodeJS.Signals} signal */
function forwardSignal(signal) {
  terminatedBy ??= signal;
  const runs = [...activeRuns];
  void Promise.allSettled(runs.map((run) => run.terminate(signal))).then(() => {
    // runTerminable re-raises itself once its main has unwound through its own cleanup.
    if (ownsExit) return;
    // Our listener replaced the default action; restore it unless someone else handles it. The
    // timer stays referenced: a process asked to terminate must not exit 0 because its callers'
    // cleanup emptied the event loop first.
    setTimeout(() => {
      if (process.listeners(signal).every((listener) => listener === forwardSignal))
        process.kill(process.pid, signal);
    }, RERAISE_DELAY_MS);
  });
}
function killRemainingRuns() {
  for (const run of activeRuns) run.kill();
}
/** Listens while a run is active or runTerminable owns the exit; otherwise defaults apply. */
function syncListeners() {
  const wanted = ownsExit || activeRuns.size > 0;
  if (wanted === listening) return;
  listening = wanted;
  for (const signal of FORWARDED_SIGNALS)
    if (wanted) process.on(signal, forwardSignal);
    else process.off(signal, forwardSignal);
  if (wanted) process.on('exit', killRemainingRuns);
  else process.off('exit', killRemainingRuns);
}
/** @param {ActiveRun} run */
function track(run) {
  activeRuns.add(run);
  syncListeners();
}
/** @param {ActiveRun} run */
function untrack(run) {
  activeRuns.delete(run);
  syncListeners();
}

/**
 * How long runBounded may supervise a run before it settles, scan time aside: the deadline, the
 * grace period after SIGTERM, then killRun, releaseAnchor and the wait for the child's exit, each
 * bounded by REAP_MS. A caller's own timeout must outlast it to see the run's failure.
 * @param {number} timeoutMs @param {number} [graceMs] as given to runBounded
 * @returns {number}
 */
export const runBoundedLimitMs = (timeoutMs, graceMs = DEFAULT_GRACE_MS) =>
  timeoutMs + graceMs + 3 * REAP_MS;

/**
 * Async child process with a hard deadline over every process of its run: the child, which leads
 * its own process group, and each descendant, found by the run marker it inherits even after it
 * left the group and was reparented, or by membership of the child's group, which the run's
 * anchor keeps searchable after the child exited, so a descendant that dropped the marker but
 * stayed in the group is found too. On expiry, or when this process receives
 * SIGTERM/SIGINT/SIGHUP, the child's group gets SIGTERM and `graceMs` to exit by itself (a nested
 * supervisor stops its own children and runs its cleanup in that time), then every process of the
 * run still live is sent SIGKILL. The promise rejects with PROCESS_TIMEOUT or PROCESS_TERMINATED
 * once two consecutive scans find none of those processes live or the bounded reap wait ends; the
 * message names each pid sent SIGKILL, each whose SIGKILL was refused (EPERM) and each still live
 * after the bounded wait. A child that exits while any process of its run still lives rejects
 * with PROCESS_LEFTOVER once that SIGKILL backstop finished, and with PROCESS_UNCONTAINED when
 * its group could no longer be searched; it resolves only after two consecutive scans found none
 * and its anchor is gone. Processes are told apart by pid and start time, zombies count as gone,
 * and the child's group is signalled or searched only while the child or the anchor is verified
 * in it; the limits of this, without kernel containment, are listed above SIGNED_NOTICE_RUN_MARK.
 * Without /proc or /bin/sh it rejects with PROCESS_UNCONTAINED before starting; a command sh
 * cannot exec rejects with ENOENT or EACCES. After a forwarded signal, the callers' `finally`
 * cleanup runs before the signal's default action is restored, and no new run starts in this
 * process. The child's environment is `env` (default: this process's) plus the run markers, its
 * own and those of enclosing runs.
 * @param {string} cmd @param {string[]} args
 * @param {{ input?: string, env?: NodeJS.ProcessEnv, cwd?: string, timeoutMs: number, graceMs?: number }} options
 * @returns {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
export function runBounded(cmd, args, { input, env, cwd, timeoutMs, graceMs = DEFAULT_GRACE_MS }) {
  if (terminatedBy)
    return Promise.reject(
      Object.assign(new Error(`${cmd} was not started: this process received ${terminatedBy}`), {
        code: 'PROCESS_TERMINATED',
      }),
    );
  if (!existsSync('/proc/self/environ') || !existsSync('/bin/sh'))
    return Promise.reject(
      Object.assign(
        new Error(`${cmd} was not started: without /proc and /bin/sh its run cannot be followed`),
        { code: 'PROCESS_UNCONTAINED' },
      ),
    );
  const mark = SIGNED_NOTICE_RUN_MARK + randomUUID().replaceAll('-', '');
  const enclosing = Object.entries(process.env).filter(([key]) =>
    key.startsWith(SIGNED_NOTICE_RUN_MARK),
  );
  const childEnv = { ...(env ?? process.env), ...Object.fromEntries(enclosing), [mark]: '1' };
  const anchorToken = randomUUID();
  // The deadline, the grace period, killRun and the reap wait bound the run's supervision.
  const anchorSeconds = Math.ceil((timeoutMs + graceMs + 2 * REAP_MS + ANCHOR_SLACK_MS) / 1000);
  const managed = SHELL_MANAGED.flatMap((name) => {
    const value = childEnv[name];
    return value === undefined ? ['0', ''] : ['1', value];
  });
  return new Promise((resolve, reject) => {
    const child = spawn(
      '/bin/sh',
      ['-c', LAUNCH, 'sh', String(anchorSeconds), ...managed, cmd, ...args],
      {
        env: { ...childEnv, [ANCHOR_VAR]: anchorToken },
        cwd,
        // fd 3 carries only sh's report of a failed exec.
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      },
    );
    // Read before this code first yields: until then the child cannot have been reaped, so its
    // pid still names it and the recorded start time identifies it, and with it its group. The
    // exec keeps both: sh becomes the command in place.
    /** @type {RunGroup} */
    const group = {
      pgid: child.pid ?? 0,
      start: child.pid === undefined ? null : (procStat(child.pid)?.start ?? null),
      anchorToken,
      anchor: null,
      members: new Map(),
    };
    const launch = /** @type {import('node:stream').Readable} */ (child.stdio[3]);
    let stdout = '',
      stderr = '',
      settled = false;
    /** The single stop in progress; every later completion path defers to it. */
    /** @type {Promise<void> | null} */
    let stopping = null;
    /** @type {ActiveRun | null} */
    let run = null;
    const exited = new Promise((done) => child.once('exit', () => done(undefined)));
    // Bun may emit 'close' before fd 3 was read to its end.
    const launchClosed = new Promise((done) => launch.once('close', () => done(undefined)));
    let execFailure = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    launch.setEncoding('utf8').on('data', (chunk) => (execFailure += chunk));
    const finish = (/** @type {() => void} */ settle) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (run) untrack(run);
      settle();
    };
    /**
     * Stops every process of the run; resolves to notes naming the signals sent, those refused
     * and what could not be confirmed gone, and to killRun's outcome.
     * @param {boolean} graceful SIGTERM the child's group first, then wait up to `graceMs`
     * @returns {Promise<{ notes: string[], kill: KillOutcome }>}
     */
    const stop = async (graceful) => {
      clearTimeout(timer);
      const { pgid } = group;
      const notes = [];
      if (graceful) {
        // A scan first, which finds the anchor: once the child is reaped, only the anchor lets
        // the group be signalled.
        scanRun(null, group);
        const term = signalGroup(group, 'SIGTERM');
        if (term === 'denied')
          notes.push(`SIGTERM denied (EPERM) for process group ${pgid}; no grace period was given`);
        else if (term === 'sent' && !(await waitGroupGone(group, graceMs)))
          notes.push(
            `process group ${pgid} was still present ${graceMs} ms after SIGTERM; SIGKILL may have skipped its cleanup`,
          );
      }
      const kill = await killRun(mark, group);
      notes.push(...killNotes(kill));
      const anchor = await releaseAnchor(group);
      if (anchor !== 'released') notes.push(anchorNote(group, anchor));
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let reapTimer;
      const reaped = await Promise.race([
        exited.then(() => true),
        new Promise((done) => {
          reapTimer = setTimeout(() => done(false), REAP_MS);
        }),
      ]);
      clearTimeout(reapTimer);
      if (!reaped) notes.push(`child ${pgid} did not exit within ${REAP_MS} ms of the stop`);
      child.stdout.destroy();
      child.stderr.destroy();
      launch.destroy();
      return { notes, kill };
    };
    /** @param {string} message @param {string} code @param {string[]} notes */
    const failure = (message, code, notes) =>
      Object.assign(new Error([message, ...notes].join('; ')), { code });
    /**
     * Starts the one stop; the run rejects, and supervision ends, only once the stop finished.
     * @param {boolean} graceful @param {(notes: string[], kill: KillOutcome) => Error} toError
     * @returns {Promise<void>}
     */
    const stopThenReject = (graceful, toError) =>
      (stopping ??= stop(graceful).then(
        ({ notes, kill }) => finish(() => reject(toError(notes, kill))),
        (error) => finish(() => reject(error)),
      ));
    const timer = setTimeout(() => {
      if (settled || stopping) return;
      void stopThenReject(true, (notes) =>
        failure(`${cmd} exceeded its ${timeoutMs} ms deadline`, 'PROCESS_TIMEOUT', notes),
      );
    }, timeoutMs);
    child.once('error', (error) => {
      if (settled || stopping) return;
      // A spawn failure has no pid and therefore no group to signal; any later error leaves the
      // child in an unknown state, so its group is stopped first.
      if (child.pid === undefined) finish(() => reject(error));
      else
        void stopThenReject(false, (notes) =>
          Object.assign(error, { message: [error.message, ...notes].join('; ') }),
        );
    });
    /**
     * The child exited and its pipes closed, yet a descendant holding no pipe can outlive it, in
     * its group or detached from it. Supervision ends only once the run has no live process.
     * @param {number | null} status @param {NodeJS.Signals | null} signal
     */
    const settleClosed = async (status, signal) => {
      if (settled || stopping) return;
      if (execFailure) {
        // The child is still sh, which could not exec the command: the command never ran.
        const code = status === 127 ? 'ENOENT' : 'EACCES';
        void stopThenReject(false, (notes) =>
          failure(`spawn ${cmd} ${code}: /bin/sh exited ${status}: ${stderr.trim()}`, code, notes),
        );
        return;
      }
      const left = await confirmQuiet(mark, group);
      // A deadline or a forwarded signal may have started the stop meanwhile; it owns the outcome.
      if (settled || stopping) return;
      const exit = `${cmd} (process group ${group.pgid}) exited with status ${status} and signal ${signal}`;
      if (left.size) {
        void stopThenReject(false, (notes, { present }) =>
          failure(
            `${exit}, but pids ${[...left.keys()].join(', ')} of its run were still live; ${
              present.length
                ? `pids ${present.join(', ')} of its run outlived the SIGKILL backstop`
                : 'after the SIGKILL backstop two consecutive scans found none of its run live'
            }`,
            'PROCESS_LEFTOVER',
            notes,
          ),
        );
        return;
      }
      // The reaped child holds its group no longer; without the anchor no scan could search it.
      if (!groupHeld(group)) {
        void stopThenReject(false, (notes) =>
          failure(
            `${exit}, but its group could not be searched for processes left behind: the anchor holding it was gone`,
            'PROCESS_UNCONTAINED',
            notes,
          ),
        );
        return;
      }
      const released = await releaseAnchor(group);
      if (settled || stopping) return;
      if (released === 'released') finish(() => resolve({ status, signal, stdout, stderr }));
      else
        finish(() =>
          reject(failure(`${exit}, but ${anchorNote(group, released)}`, 'PROCESS_LEFTOVER', [])),
        );
    };
    child.once(
      'close',
      (status, signal) => void launchClosed.then(() => settleClosed(status, signal)),
    );
    if (child.pid === undefined) return;
    run = {
      terminate: async (signal) => {
        if (settled) return;
        await (stopping ??
          stopThenReject(true, (notes) =>
            failure(
              `${cmd} stopped because this process received ${signal}`,
              'PROCESS_TERMINATED',
              notes,
            ),
          ));
      },
      kill: () => {
        // This process is exiting: the outcomes go unreported, since nothing is left to read them.
        for (const [pid, start] of scanRun(mark, group)) signalProcess(pid, start, 'SIGKILL');
        // Last, while still held, the whole group and the anchor with it: this process is
        // exiting and scans no more.
        signalGroup(group, 'SIGKILL');
      },
    };
    track(run);
    // A child may exit before reading stdin; its exit status is the result, not EPIPE. Any other
    // failure of stdin or of the exec report leaves the child in an unknown state, so its group
    // is stopped.
    /** @param {Error} error */
    const streamFailed = (error) => {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EPIPE' || settled || stopping)
        return;
      void stopThenReject(false, (notes) =>
        Object.assign(error, { message: [error.message, ...notes].join('; ') }),
      );
    };
    child.stdin.on('error', streamFailed);
    launch.on('error', streamFailed);
    child.stdin.end(input ?? '');
  });
}

/**
 * Entry point of a supervised process that supervises children itself (the fixture helper). While
 * `main` runs, SIGTERM/SIGINT/SIGHUP stop every active run gracefully and refuse new ones, so
 * `main` unwinds through its own cleanup (nested CLI groups stopped, temp dirs removed, database
 * closed) even when the signal arrives between runs. After a signal, `main`'s outcome is never
 * reported: once it settled, the signal is re-raised with its default action.
 * @template T
 * @param {() => Promise<T>} main
 * @returns {Promise<T>}
 */
export async function runTerminable(main) {
  ownsExit = true;
  syncListeners();
  /** @type {{ ok: true, value: T } | { ok: false, error: unknown }} */
  let outcome;
  try {
    outcome = { ok: true, value: await main() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  ownsExit = false;
  syncListeners();
  if (terminatedBy) {
    const detail = outcome.ok ? 'finished' : `failed: ${String(outcome.error)}`;
    writeSync(
      2,
      `${terminatedBy} received; main ${detail}; its cleanup ran, exiting by the signal\n`,
    );
    process.kill(process.pid, terminatedBy);
    // Reached only while another listener still handles the signal.
    process.exit(128 + constants.signals[terminatedBy]);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

if (import.meta.main) {
  const [command, root, head, ...rest] = process.argv.slice(2);
  if (command !== 'check-artifacts' || !root || !isCommitSha(head) || rest.length) {
    console.error(
      'usage: signed-notice-evidence.mjs check-artifacts <test-results> <40-hex commit SHA>',
    );
    process.exit(2);
  }
  const result = checkArtifacts(root, /** @type {string} */ (head));
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
