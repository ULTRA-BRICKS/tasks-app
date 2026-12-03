/** Pure checks for the UB-132 signed-notice evidence contract: receipt, provenance, artifacts, processes. */
import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SIGNED_NOTICE_INVARIANTS,
  SIGNED_NOTICE_PHASE_CHECKS,
  SIGNED_NOTICE_PROVENANCE,
  SIGNED_NOTICE_RUN_MARK,
  SIGNED_NOTICE_SCREENSHOTS,
  captureArtifact,
  checkArtifacts,
  checkSourceTaskLinks,
  finalizeEvidence,
  killNotes,
  killRun,
  parseSignedNoticeReceipt,
  persistProvenance,
  provenanceProblems,
  runBounded,
  scanRun,
} from './signed-notice-evidence.mjs';

const hex = (seed) => createHash('sha256').update(seed).digest('hex');
const ORG = '11111111-1111-4111-8111-111111111111';
const ISSUE = '33333333-3333-4333-8333-333333333333';
const CHILD = '44444444-4444-4444-8444-444444444444';
const LEGACY_TARGET = '77777777-7777-4777-8777-777777777777';
const NATIVE_PARENT = '55555555-5555-4555-8555-555555555555';
const NATIVE_CHILD = '66666666-6666-4666-8666-666666666666';
const OTHER = '99999999-9999-4999-8999-999999999999';
const LEGACY_ORIGIN = 'https://tasks-ultrabricks.vercel.app';
const CANONICAL_ORIGIN = 'https://tasks.glide.vc';
const CODE = 'SNAB-7';
const BUSINESS = '## Acceptance notes\n\n> User quote that must survive the migration.';
const CANONICAL_LINK = CANONICAL_ORIGIN + '/tasks/source/linear/' + ORG + '/' + ISSUE;
/** A managed notice in the header shape migration-notice.mjs writes; the mac is synthetic. */
function managedNotice({ link, label, tuple, body = BUSINESS, mac = hex(tuple.join('.')) }) {
  return `> **Managed in Tasks-app** — [${label}](${link})\n>\n> Continue work in Tasks-app. [Migration record](${link}#tasks-linear-migration-v1.${[...tuple, mac].join('.')})\n\n---\n\n${body}`;
}
const legacyNotice = (overrides = {}) =>
  managedNotice({
    link: LEGACY_ORIGIN + '/tasks/' + CODE,
    label: CODE,
    tuple: [ORG, ISSUE, LEGACY_TARGET, CODE],
    ...overrides,
  });
const canonicalNotice = (overrides = {}) =>
  managedNotice({
    link: CANONICAL_LINK,
    label: 'Open task in Tasks-app',
    tuple: [ORG, ISSUE, NATIVE_PARENT, CODE],
    ...overrides,
  });
/** One internally consistent receipt, shaped like the fixture helper's real output. */
function receipt() {
  const legacy = legacyNotice();
  const tampered = managedNotice({
    link: LEGACY_ORIGIN + '/tasks/SNAB-8',
    label: 'SNAB-8',
    tuple: [ORG, CHILD, LEGACY_TARGET, 'SNAB-8'],
    mac: '0'.repeat(64),
  });
  const canonical = canonicalNotice();
  return {
    scope: 'CI fixture, not production',
    dialect: 'sqlite',
    sourceIdentifier: CODE,
    nativeKey: 'SNAB-9',
    business: BUSINESS,
    hashes: {
      legacyNotice: hex(legacy),
      tampered: hex(tampered),
      after: hex(BUSINESS),
      business: hex(BUSINESS),
      canonicalLinearDescription: hex(canonical),
      planHash: hex('planHash'),
    },
    canonicalLink: CANONICAL_LINK,
    canonicalLinearDescription: canonical,
    after: BUSINESS,
    original: { organizationId: ORG, sourceId: ISSUE, targetId: LEGACY_TARGET, code: CODE },
    source: {
      manifest: { organization: { id: ORG } },
      data: {
        issues: [
          { id: CHILD, identifier: 'SNAB-8', number: 8, description: tampered },
          { id: ISSUE, identifier: CODE, number: 7, description: legacy },
        ],
      },
      ids: { org: ORG, issue: ISSUE, child: CHILD },
    },
    nativeIds: { parent: NATIVE_PARENT, child: NATIVE_CHILD },
    invariants: Object.fromEntries(SIGNED_NOTICE_INVARIANTS.map((name) => [name, true])),
  };
}
const sourceIssue = (value) => value.source.data.issues.find((item) => item.id === ISSUE);
/** Replaces a receipt text and its declared hash together, so only the relationship is wrong. */
function rehash(value, field, text) {
  value[field] = text;
  value.hashes[field] = hex(text);
}
const temp = () => mkdtempSync(join(tmpdir(), 'signed-notice-evidence-'));

test('the invariant contract is frozen, unique and names the review regressions', () => {
  expect(Object.isFrozen(SIGNED_NOTICE_INVARIANTS)).toBe(true);
  expect(new Set(SIGNED_NOTICE_INVARIANTS).size).toBe(SIGNED_NOTICE_INVARIANTS.length);
  for (const name of [
    'currentSourceIdentifierEqualsSignedCode',
    'transformRejectsMismatchedSourceIdentifier',
    'nativeKeyDiffersFromSourceIdentifier',
    'sourceUuidDiffersFromNative',
    'queueNonEmpty',
    'queuePreservedThroughPreview',
    'queuePreservedThroughApply',
    'queuePreservedThroughReapply',
    'reapplyParentRowExact',
    'reapplyQueueExact',
    'reapplyStateReceiptExact',
    'metadataPreserved',
  ])
    expect(SIGNED_NOTICE_INVARIANTS).toContain(name);
  expect(SIGNED_NOTICE_INVARIANTS).not.toContain('signedCodeDiffersFromNativeKey');
});

test('a complete receipt parses to the same object', () => {
  const value = receipt();
  expect(parseSignedNoticeReceipt(value)).toBe(value);
});

test('the receipt parser rejects non-objects', () => {
  for (const value of [null, undefined, 'x', 7, [], true])
    expect(() => parseSignedNoticeReceipt(value)).toThrow('receipt must be an object');
});

test('the receipt parser rejects missing, extra, non-boolean and false invariants', () => {
  const missing = receipt();
  delete missing.invariants.queueNonEmpty;
  expect(() => parseSignedNoticeReceipt(missing)).toThrow('missing invariant queueNonEmpty');
  const extra = receipt();
  extra.invariants.surpriseInvariant = true;
  expect(() => parseSignedNoticeReceipt(extra)).toThrow('unexpected invariant surpriseInvariant');
  const loose = receipt();
  loose.invariants.applied = 'true';
  expect(() => parseSignedNoticeReceipt(loose)).toThrow('invariant applied is not boolean');
  const failed = receipt();
  failed.invariants.reapplyStateReceiptExact = false;
  expect(() => parseSignedNoticeReceipt(failed)).toThrow(
    'invariant reapplyStateReceiptExact is false',
  );
  const absent = receipt();
  delete absent.invariants;
  expect(() => parseSignedNoticeReceipt(absent)).toThrow('invariants must be an object');
});

test('the receipt parser rejects each missing or malformed required field', () => {
  for (const field of [
    'scope',
    'dialect',
    'hashes',
    'canonicalLink',
    'canonicalLinearDescription',
    'after',
    'original',
    'source',
    'nativeIds',
    'sourceIdentifier',
    'nativeKey',
    'business',
  ]) {
    const value = receipt();
    delete value[field];
    expect(() => parseSignedNoticeReceipt(value), field).toThrow(field);
  }
  const shortHash = receipt();
  shortHash.hashes.after = 'abc';
  expect(() => parseSignedNoticeReceipt(shortHash)).toThrow('hashes.after');
  const noCode = receipt();
  delete noCode.original.code;
  expect(() => parseSignedNoticeReceipt(noCode)).toThrow('original.code');
  const noIssue = receipt();
  delete noIssue.source.ids.issue;
  expect(() => parseSignedNoticeReceipt(noIssue)).toThrow('source.ids.issue');
  const noParent = receipt();
  delete noParent.nativeIds.parent;
  expect(() => parseSignedNoticeReceipt(noParent)).toThrow('nativeIds.parent');
});

/** Replaces the source issue's legacy notice and its declared hash together. */
function setLegacy(value, text) {
  sourceIssue(value).description = text;
  value.hashes.legacyNotice = hex(text);
}
/**
 * Each contradiction keeps the receipt structurally valid and changes one relationship the helper
 * derives or asserts (texts are re-hashed unless the hash itself is the contradiction).
 */
const CONTRADICTIONS = [
  [
    'signed organization differs from the source',
    'original.organizationId',
    (r) => (r.original.organizationId = OTHER),
  ],
  [
    'signed source differs from the imported issue',
    'original.sourceId',
    (r) => (r.original.sourceId = OTHER),
  ],
  [
    'signed code is not the source identifier',
    'original.code',
    (r) => (r.original.code = 'SNAB-8'),
  ],
  [
    'manifest organization differs from source.ids.org',
    'source.manifest.organization.id',
    (r) => (r.source.manifest.organization.id = OTHER),
  ],
  ['child id equals the issue id', 'source.ids.child equals', (r) => (r.source.ids.child = ISSUE)],
  [
    'source issue id names no source record',
    'names 0 source.data.issues records',
    (r) => {
      r.source.ids.issue = OTHER;
      r.original.sourceId = OTHER;
    },
  ],
  [
    'source issue id names two source records',
    'names 2 source.data.issues records',
    (r) => r.source.data.issues.push({ ...sourceIssue(r) }),
  ],
  [
    'source identifier differs from its source record',
    'record identifier',
    (r) => {
      r.sourceIdentifier = 'SNAB-5';
      r.original.code = 'SNAB-5';
    },
  ],
  ['malformed native key', 'is not a TEAM-number task key', (r) => (r.nativeKey = 'not a key')],
  [
    'native key equals the source identifier',
    'nativeKey equals sourceIdentifier',
    (r) => (r.nativeKey = CODE),
  ],
  [
    'native parent id is the source id',
    'nativeIds.parent equals source.ids.issue',
    (r) => (r.nativeIds.parent = ISSUE),
  ],
  [
    'native ids collide',
    'nativeIds.child equals nativeIds.parent',
    (r) => (r.nativeIds.child = NATIVE_PARENT),
  ],
  [
    'canonical link of another issue',
    'is not the https source route',
    (r) => (r.canonicalLink = CANONICAL_ORIGIN + '/tasks/source/linear/' + ORG + '/' + CHILD),
  ],
  [
    'canonical link over http',
    'is not the https source route',
    (r) => (r.canonicalLink = r.canonicalLink.replace('https:', 'http:')),
  ],
  [
    'canonical link with a query',
    'is not the https source route',
    (r) => (r.canonicalLink += '?x=1'),
  ],
  ['after changed under its hash', 'hashes.after', (r) => (r.after = 'other')],
  [
    'canonical description changed under its hash',
    'hashes.canonicalLinearDescription',
    (r) => (r.canonicalLinearDescription += ' '),
  ],
  ['business changed under its hash', 'hashes.business', (r) => (r.business = 'other')],
  [
    'legacy notice changed under its hash',
    'hashes.legacyNotice',
    (r) => (sourceIssue(r).description += ' '),
  ],
  ['tampered hash of another text', 'hashes.tampered', (r) => (r.hashes.tampered = hex('other'))],
  [
    'after is not the business text',
    'after differs from business',
    (r) => rehash(r, 'after', 'other'),
  ],
  [
    'legacy description is not a managed notice',
    'is not a managed migration notice',
    (r) => setLegacy(r, BUSINESS),
  ],
  [
    'legacy notice signs another target',
    'not original.targetId',
    (r) => (r.original.targetId = OTHER),
  ],
  [
    'legacy notice labels its link with another code',
    'labels its link',
    (r) => setLegacy(r, legacyNotice({ label: 'SNAB-8' })),
  ],
  [
    'legacy notice links the canonical origin',
    'legacy-origin code link',
    (r) => setLegacy(r, legacyNotice({ link: CANONICAL_ORIGIN + '/tasks/' + CODE })),
  ],
  [
    'legacy notice body is not the business text',
    'description body differs from business',
    (r) => setLegacy(r, legacyNotice({ body: 'other' })),
  ],
  [
    'legacy migration record link differs from its link',
    'migration record link',
    (r) =>
      setLegacy(
        r,
        legacyNotice().replace(
          '(' + LEGACY_ORIGIN + '/tasks/' + CODE + '#',
          '(' + LEGACY_ORIGIN + '/tasks/SNAB-8#',
        ),
      ),
  ],
  [
    'canonical description links elsewhere',
    'instead of canonicalLink',
    (r) =>
      rehash(
        r,
        'canonicalLinearDescription',
        canonicalNotice({ link: LEGACY_ORIGIN + '/tasks/source/linear/' + ORG + '/' + ISSUE }),
      ),
  ],
  [
    'canonical notice signs the legacy target',
    'not nativeIds.parent',
    (r) =>
      rehash(
        r,
        'canonicalLinearDescription',
        canonicalNotice({ tuple: [ORG, ISSUE, LEGACY_TARGET, CODE] }),
      ),
  ],
  [
    'canonical notice signs the child source',
    'not original.sourceId',
    (r) =>
      rehash(
        r,
        'canonicalLinearDescription',
        canonicalNotice({ tuple: [ORG, CHILD, NATIVE_PARENT, CODE] }),
      ),
  ],
  [
    'canonical notice signs the native key instead of the source identifier',
    'not original.code',
    (r) =>
      rehash(
        r,
        'canonicalLinearDescription',
        canonicalNotice({ tuple: [ORG, ISSUE, NATIVE_PARENT, 'SNAB-9'] }),
      ),
  ],
  [
    'canonical notice body is not after',
    'canonicalLinearDescription body differs from after',
    (r) => rehash(r, 'canonicalLinearDescription', canonicalNotice({ body: 'other' })),
  ],
  [
    'canonical notice keeps the legacy label',
    'labels its link',
    (r) => rehash(r, 'canonicalLinearDescription', canonicalNotice({ label: CODE })),
  ],
];

test('the receipt parser rejects each cross-field contradiction with its own reason', () => {
  expect(parseSignedNoticeReceipt(receipt())).toEqual(receipt());
  for (const [name, fragment, contradict] of CONTRADICTIONS) {
    const value = receipt();
    contradict(value);
    expect(() => parseSignedNoticeReceipt(value), name).toThrow(fragment);
  }
});

test('the source identifier and the native key stay distinct but related', () => {
  const value = receipt();
  // Different keys of the same issue are the intended state, not a contradiction.
  expect(value.nativeKey).not.toBe(value.sourceIdentifier);
  expect(parseSignedNoticeReceipt(value).nativeKey).toBe('SNAB-9');
  value.nativeKey = 'OTHERTEAM-12';
  expect(parseSignedNoticeReceipt(value).nativeKey).toBe('OTHERTEAM-12');
});

test('captureArtifact refuses a missing or empty file and hashes the bytes read back', () => {
  const dir = temp();
  try {
    expect(() => captureArtifact(dir, 'signed-notice-before.png')).toThrow('missing');
    writeFileSync(join(dir, 'signed-notice-before.png'), '');
    expect(() => captureArtifact(dir, 'signed-notice-before.png')).toThrow('empty');
    writeFileSync(join(dir, 'signed-notice-before.png'), 'png-bytes');
    expect(captureArtifact(dir, 'signed-notice-before.png')).toEqual({
      file: 'signed-notice-before.png',
      sha256: hex('png-bytes'),
      bytes: 9,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Synthetic unit-test bundles: digest-correct files and a schema-complete provenance record that
// prove only the validator. They are not browser, CI, Linear or production evidence.
const SYNTHETIC_SCOPE = 'synthetic unit-test bundle; no browser, CI, Linear or production run';
const HEAD = hex('synthetic unit-test head').slice(0, 40);
const PHASE_CHECKS = {
  'legacy-before': ['readbackIsLegacyNotice'],
  'canonical-source-projection': [
    'readbackIsCanonicalProjection',
    'helperStringMatchesHash',
    'openLinkIsCanonical',
    'migrationRecordLinkIsSigned',
    'noOldOriginLink',
    'businessQuoteVisible',
    'acceptanceNotesVisible',
    'titleUnchanged',
  ],
  'native-cleanup': [
    'noticeGone',
    'noLegacyLink',
    'businessQuoteVisible',
    'titleUnchanged',
    'readbackIsNativeCleanup',
  ],
  'source-route': ['resolvesToNativeTask', 'sourceIdDiffersFromNativeId'],
};
const NULL_CI = {
  CI: null,
  GITHUB_SHA: null,
  GITHUB_RUN_ID: null,
  GITHUB_SERVER_URL: null,
  GITHUB_REPOSITORY: null,
};

function syntheticProvenance(dir, browser) {
  mkdirSync(dir, { recursive: true });
  const artifacts = SIGNED_NOTICE_SCREENSHOTS.map((file) => {
    writeFileSync(join(dir, file), 'synthetic bytes of ' + file);
    return captureArtifact(dir, file);
  });
  const helper = receipt();
  const taskId = '22222222-2222-4222-8222-222222222222';
  const url = 'http://127.0.0.1:4173/tasks/' + taskId;
  const label = 'synthetic unit-test phase';
  return {
    status: 'passed',
    error: null,
    scope: SYNTHETIC_SCOPE,
    ciHead: HEAD,
    ci: { ...NULL_CI },
    browser,
    artifacts,
    helper,
    phases: [
      {
        phase: 'legacy-before',
        label,
        signedCode: helper.original.code,
        readbackSha256: helper.hashes.legacyNotice,
        url,
        screenshot: artifacts[0],
      },
      {
        phase: 'canonical-source-projection',
        label,
        readbackSha256: helper.hashes.canonicalLinearDescription,
        url,
        screenshot: artifacts[1],
      },
      {
        phase: 'native-cleanup',
        label,
        readbackSha256: helper.hashes.after,
        url,
        screenshot: artifacts[2],
      },
      {
        phase: 'source-route',
        label,
        route: new URL(helper.canonicalLink).pathname,
        url,
        sourceIssueId: helper.source.ids.issue,
        e2eNativeTaskId: taskId,
        signedCode: helper.original.code,
        sourceIdentifier: helper.sourceIdentifier,
        e2eNativeKey: helper.sourceIdentifier,
        e2eNativeKeyEqualsSourceIdentifier: true,
        helperNativeKey: helper.nativeKey,
        screenshot: artifacts[3],
      },
    ],
    checks: [
      ...SIGNED_NOTICE_INVARIANTS.map((name) => ({ phase: 'helper', name, value: true })),
      ...Object.entries(PHASE_CHECKS).flatMap(([phase, names]) =>
        names.map((name) => ({ phase, name, value: true })),
      ),
    ],
    gaps: ['synthetic unit-test fixture; it proves only the validator'],
  };
}

function failedProvenance(browser) {
  return {
    status: 'failed-or-incomplete',
    error: 'synthetic body failure',
    scope: SYNTHETIC_SCOPE,
    ciHead: HEAD,
    ci: { ...NULL_CI },
    browser,
    artifacts: [],
    helper: null,
    phases: [],
    checks: [],
    gaps: ['synthetic unit-test fixture; it proves only the validator'],
  };
}

function completeEvidence(dir, browser = dir.includes('chromium') ? 'chromium' : 'webkit') {
  const record = syntheticProvenance(dir, browser);
  persistProvenance(dir, record, { browser });
  return record;
}

// The linear-source-link spec's own per-browser screenshot, in its own test output directory.
function sourceTaskLink(root, browser, bytes = 'synthetic source-task-link png') {
  const dir = join(root, browser, 'linear-source-link-a-source-link-opens');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'source-task-link.png'), bytes);
}

function completeTree(root) {
  for (const browser of ['chromium', 'webkit']) {
    completeEvidence(join(root, browser, 'signed-notice-migration-a-legacy-signed'), browser);
    sourceTaskLink(root, browser);
  }
}

test('persistProvenance propagates a failing write and an incomplete passed bundle', () => {
  const dir = temp();
  try {
    const record = syntheticProvenance(join(dir, 'source'), 'webkit');
    expect(() => persistProvenance(join(dir, 'absent'), record, { browser: 'webkit' })).toThrow();
    expect(() => persistProvenance(dir, record, { browser: 'webkit' })).toThrow(
      'evidence incomplete',
    );
    expect(() =>
      persistProvenance(dir, failedProvenance('webkit'), { browser: 'webkit' }),
    ).not.toThrow();
    expect(() =>
      persistProvenance(
        dir,
        { ...failedProvenance('webkit'), ciHead: null },
        { browser: 'webkit' },
      ),
    ).toThrow('ciHead');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeEvidence never swallows a provenance failure', async () => {
  const body = new Error('body failed');
  const provenance = new Error('provenance failed');
  const failing = () => {
    throw provenance;
  };
  expect(await finalizeEvidence({ ok: true }, failing).catch((e) => e)).toBe(provenance);
  expect(await finalizeEvidence({ ok: false, error: body }, () => {}).catch((e) => e)).toBe(body);
  const both = await finalizeEvidence({ ok: false, error: body }, failing).catch((e) => e);
  expect(both).toBeInstanceOf(AggregateError);
  expect(both.errors).toEqual([body, provenance]);
  let persisted = false;
  await finalizeEvidence({ ok: true }, async () => {
    persisted = true;
  });
  expect(persisted).toBe(true);
});

for (const thrown of [false, 0, ''])
  test(`finalizeEvidence fails on a provenance step that throws ${JSON.stringify(thrown)}`, async () => {
    const body = new Error('body failed');
    const failing = () => Promise.reject(thrown);
    const settle = (promise) =>
      promise.then(
        () => ({ resolved: true }),
        (rejected) => ({ rejected }),
      );
    expect(await settle(finalizeEvidence({ ok: true }, failing))).toEqual({ rejected: thrown });
    const both = await settle(finalizeEvidence({ ok: false, error: body }, failing));
    expect(both.rejected).toBeInstanceOf(AggregateError);
    expect(both.rejected.errors).toEqual([body, thrown]);
  });

/**
 * Each tamper keeps every screenshot digest valid; only the provenance record lies. A 'ci-only'
 * tamper needs the checked commit, which only CI knows; the writer cannot detect it.
 */
const TAMPERS = [
  ['chromium provenance in the webkit directory', 'browser', (r) => (r.browser = 'chromium')],
  ['unknown browser', 'browser', (r) => (r.browser = 'firefox')],
  ['missing helper receipt', 'helper', (r) => (r.helper = null)],
  ['helper receipt without invariants', 'helper', (r) => delete r.helper.invariants],
  ['false helper invariant', 'helper', (r) => (r.helper.invariants.applied = false)],
  [
    'false phase check',
    'noticeGone',
    (r) => (r.checks.find((c) => c.name === 'noticeGone').value = false),
  ],
  ['missing check', 'checks', (r) => r.checks.pop()],
  [
    'extra check',
    'checks',
    (r) => r.checks.push({ phase: 'source-route', name: 'x', value: true }),
  ],
  ['no checks', 'checks', (r) => (r.checks = [])],
  ['no phases', 'phases', (r) => (r.phases = [])],
  ['reordered phases', 'phases', (r) => r.phases.reverse()],
  ['extra phase field', 'phases', (r) => (r.phases[0].extra = 1)],
  [
    'phase screenshot differs from its artifact',
    'screenshot',
    (r) => (r.phases[1].screenshot = r.artifacts[2]),
  ],
  [
    'phase readback unrelated to the helper',
    'readbackSha256',
    (r) => (r.phases[0].readbackSha256 = hex('other')),
  ],
  [
    'route unrelated to the helper link',
    'route',
    (r) => (r.phases[3].route = '/tasks/source/linear/other'),
  ],
  ['phases on different tasks', 'url', (r) => (r.phases[2].url = 'http://127.0.0.1:4173/tasks/x')],
  ['null ciHead', 'ciHead', (r) => (r.ciHead = null)],
  ['all-zero ciHead', 'ciHead', (r) => (r.ciHead = '0'.repeat(40))],
  ['short ciHead', 'ciHead', (r) => (r.ciHead = HEAD.slice(0, 12))],
  [
    'ciHead of another commit',
    'ciHead',
    (r) => (r.ciHead = hex('other head').slice(0, 40)),
    'ci-only',
  ],
  ['missing ci record', 'ci', (r) => delete r.ci],
  ['passed with an error', 'error', (r) => (r.error = 'boom')],
  ['unexpected top-level field', 'unexpected', (r) => (r.surprise = true)],
  ['no gaps', 'gaps', (r) => (r.gaps = [])],
  ['reordered artifacts', 'artifacts', (r) => r.artifacts.reverse()],
  // The reviewers' single-field probes: hashes, checks and phases stay untouched.
  [
    'helper signs another source than the imported issue',
    'original.sourceId',
    (r) => (r.helper.original.sourceId = OTHER),
  ],
  ['helper after changed under its hash', 'hashes.after', (r) => (r.helper.after = 'other')],
  [
    'helper canonical description changed under its hash',
    'hashes.canonicalLinearDescription',
    (r) => (r.helper.canonicalLinearDescription = 'other'),
  ],
];

test('the CI check rejects each digest-valid but incomplete or tampered provenance', () => {
  const root = temp();
  try {
    const webkit = join(root, 'webkit', 'signed-notice-migration-a-legacy-signed');
    completeTree(root);
    expect(checkArtifacts(root, HEAD).ok).toBe(true);
    // The reviewers' counterexample: status and digests only.
    const bare = syntheticProvenance(webkit, 'webkit');
    writeFileSync(
      join(webkit, SIGNED_NOTICE_PROVENANCE),
      JSON.stringify({ status: 'passed', artifacts: bare.artifacts }),
    );
    expect(checkArtifacts(root, HEAD).ok).toBe(false);
    for (const [name, fragment, tamper, stage] of TAMPERS) {
      const record = syntheticProvenance(webkit, 'webkit');
      tamper(record);
      writeFileSync(join(webkit, SIGNED_NOTICE_PROVENANCE), JSON.stringify(record));
      const result = checkArtifacts(root, HEAD);
      expect(result.ok, name).toBe(false);
      expect(result.browsers.webkit.ok, name).toBe(false);
      expect(JSON.stringify(result.browsers.webkit.problems), name).toContain(fragment);
      expect(result.browsers.chromium.ok, name).toBe(true);
      // Every other record is refused at write time, before it can reach CI.
      if (stage !== 'ci-only')
        expect(() => persistProvenance(webkit, record, { browser: 'webkit' }), name).toThrow();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkArtifacts requires a complete passed bundle for every browser', () => {
  const root = temp();
  try {
    const chromium = join(root, 'chromium', 'signed-notice-migration-a-legacy-signed');
    const webkit = join(root, 'webkit', 'signed-notice-migration-a-legacy-signed');
    completeEvidence(chromium);
    sourceTaskLink(root, 'chromium');
    sourceTaskLink(root, 'webkit');
    expect(checkArtifacts(root, HEAD).ok).toBe(false);
    expect(JSON.stringify(checkArtifacts(root, HEAD).browsers.webkit)).toContain(
      'no ' + SIGNED_NOTICE_PROVENANCE,
    );
    completeEvidence(webkit);
    expect(checkArtifacts(root, HEAD)).toMatchObject({
      ok: true,
      browsers: { chromium: { ok: true }, webkit: { ok: true } },
    });

    rmSync(join(webkit, 'signed-notice-source-link.png'));
    const missing = checkArtifacts(root, HEAD);
    expect(missing.ok).toBe(false);
    expect(JSON.stringify(missing.browsers.webkit)).toContain(
      'signed-notice-source-link.png missing',
    );

    completeEvidence(webkit);
    writeFileSync(join(webkit, 'signed-notice-before.png'), 'tampered bytes');
    expect(JSON.stringify(checkArtifacts(root, HEAD).browsers.webkit)).toContain(
      'signed-notice-before.png sha256 mismatch',
    );

    completeEvidence(webkit);
    writeFileSync(join(webkit, 'signed-notice-native-cleanup.png'), '');
    expect(checkArtifacts(root, HEAD).ok).toBe(false);

    completeEvidence(webkit);
    writeFileSync(join(webkit, 'signed-notice-extra.png'), 'extra');
    expect(JSON.stringify(checkArtifacts(root, HEAD).browsers.webkit)).toContain(
      'unexpected signed-notice-extra.png',
    );
    rmSync(join(webkit, 'signed-notice-extra.png'));

    const record = completeEvidence(webkit);
    writeFileSync(
      join(webkit, SIGNED_NOTICE_PROVENANCE),
      JSON.stringify({ ...record, status: 'failed-or-incomplete', error: 'synthetic' }),
    );
    expect(JSON.stringify(checkArtifacts(root, HEAD).browsers.webkit)).toContain('status');

    writeFileSync(
      join(webkit, SIGNED_NOTICE_PROVENANCE),
      JSON.stringify({ ...record, artifacts: record.artifacts.slice(1) }),
    );
    expect(checkArtifacts(root, HEAD).ok).toBe(false);

    // One failed attempt beside a complete attempt (Playwright `-retry1`) still satisfies it.
    completeEvidence(webkit);
    const retry = join(root, 'webkit', 'signed-notice-migration-a-legacy-signed-retry1');
    mkdirSync(retry);
    persistProvenance(retry, failedProvenance('webkit'), { browser: 'webkit' });
    expect(checkArtifacts(root, HEAD).ok).toBe(true);
    expect(checkArtifacts(root, HEAD).browsers.webkit.problems).toHaveProperty(
      join('webkit', 'signed-notice-migration-a-legacy-signed-retry1'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the CI check requires each browser source-task-link.png beside complete signed-notice bundles', () => {
  const root = temp();
  try {
    for (const browser of ['chromium', 'webkit'])
      completeEvidence(join(root, browser, 'signed-notice-migration-a-legacy-signed'), browser);
    // Signed-notice files alone satisfy the widened upload globs; they must not satisfy the check.
    expect(checkArtifacts(root, HEAD).ok).toBe(false);
    sourceTaskLink(root, 'chromium');
    expect(checkArtifacts(root, HEAD).ok).toBe(false);
    sourceTaskLink(root, 'webkit', '');
    expect(checkArtifacts(root, HEAD).ok).toBe(false);
    sourceTaskLink(root, 'webkit');
    expect(checkArtifacts(root, HEAD).ok).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkSourceTaskLinks needs a non-empty source-task-link.png per browser', () => {
  const root = temp();
  try {
    for (const browser of ['chromium', 'webkit'])
      completeEvidence(join(root, browser, 'signed-notice-migration-a-legacy-signed'), browser);
    const bare = checkSourceTaskLinks(root);
    expect(bare.ok).toBe(false);
    expect(bare.browsers.chromium.ok).toBe(false);
    expect(bare.browsers.webkit.ok).toBe(false);
    sourceTaskLink(root, 'chromium');
    sourceTaskLink(root, 'webkit', '');
    const emptyWebkit = checkSourceTaskLinks(root);
    expect(emptyWebkit.ok).toBe(false);
    expect(emptyWebkit.browsers.chromium).toMatchObject({
      ok: true,
      files: [
        {
          file: join('chromium', 'linear-source-link-a-source-link-opens', 'source-task-link.png'),
          bytes: 30,
          sha256: hex('synthetic source-task-link png'),
        },
      ],
    });
    expect(emptyWebkit.browsers.webkit.ok).toBe(false);
    expect(JSON.stringify(emptyWebkit.browsers.webkit.problems)).toContain('is empty');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('provenanceProblems accepts the synthetic record only for its own browser', () => {
  const dir = temp();
  try {
    const record = syntheticProvenance(dir, 'chromium');
    expect(provenanceProblems(record, { browser: 'chromium', head: HEAD })).toEqual([]);
    expect(provenanceProblems(failedProvenance('chromium'), { browser: 'chromium' })).toEqual([]);
    const wrong = provenanceProblems(record, { browser: 'webkit' });
    expect(wrong).toEqual(['browser chromium provenance is in the webkit evidence directory']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the literal phase checks of the synthetic record are the exported contract', () => {
  expect(PHASE_CHECKS).toEqual(
    Object.fromEntries(
      Object.entries(SIGNED_NOTICE_PHASE_CHECKS).map(([phase, names]) => [phase, [...names]]),
    ),
  );
});

const checkCommand = (root, ...rest) =>
  runBounded(
    process.execPath,
    [join(import.meta.dir, 'signed-notice-evidence.mjs'), 'check-artifacts', root, ...rest],
    { timeoutMs: 10000 },
  );

test('the check-artifacts command exits non-zero on an incomplete tree', async () => {
  const root = temp();
  try {
    const empty = await checkCommand(root, HEAD);
    expect(empty.status).toBe(1);
    expect(JSON.parse(empty.stdout).ok).toBe(false);
    for (const browser of ['chromium', 'webkit'])
      completeEvidence(join(root, browser, 'signed-notice-migration-a-legacy-signed'), browser);
    const noSourceLink = await checkCommand(root, HEAD);
    expect(noSourceLink.status).toBe(1);
    expect(noSourceLink.stdout).toContain('source-task-link.png');
    completeTree(root);
    const complete = await checkCommand(root, HEAD);
    expect(complete.status, complete.stdout + complete.stderr).toBe(0);
    const otherHead = await checkCommand(root, hex('other head').slice(0, 40));
    expect(otherHead.status).toBe(1);
    expect(otherHead.stdout).toContain('ciHead');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the check-artifacts command exits 2 without a valid commit SHA', async () => {
  const root = temp();
  try {
    completeTree(root);
    for (const head of [[], ['HEAD'], [HEAD.slice(0, 12)], ['0'.repeat(40)], [HEAD, 'extra']]) {
      const run = await checkCommand(root, ...head);
      expect(run.status, JSON.stringify(head)).toBe(2);
      expect(run.stderr).toContain('usage');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runBounded returns status and output of a finishing child', async () => {
  const run = await runBounded(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout); console.error("side"); process.exitCode = 4'],
    { input: 'echoed', timeoutMs: 10000 },
  );
  expect(run).toEqual({ status: 4, signal: null, stdout: 'echoed', stderr: 'side\n' });
});

test('runBounded rejects a command that cannot be started', async () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, 'not-executable'), 'data');
    for (const [file, code] of [
      ['missing', 'ENOENT'],
      ['not-executable', 'EACCES'],
    ]) {
      const outcome = await runBounded(join(dir, file), [], { timeoutMs: 10000 }).then(
        (run) => ({ resolved: run }),
        (error) => error,
      );
      expect(outcome.resolved, file).toBeUndefined();
      expect(outcome.code, file).toBe(code);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBounded gives the child exactly its environment plus the run markers', async () => {
  // PWD and SHLVL are values a shell would set or change by itself.
  const env = { KEPT: 'a value with spaces', PWD: '/not/the/cwd', SHLVL: '7' };
  const run = await runBounded(
    process.execPath,
    ['-e', "process.stdout.write(require('node:fs').readFileSync('/proc/self/environ', 'utf8'))"],
    { env, timeoutMs: 10000 },
  );
  const isMark = (entry) => entry.startsWith(SIGNED_NOTICE_RUN_MARK);
  const entries = run.stdout.split('\0').filter(Boolean);
  expect(entries.filter((entry) => !isMark(entry)).sort()).toEqual(
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .sort(),
  );
  const enclosing = Object.keys(process.env).filter(isMark);
  expect(entries.filter(isMark)).toHaveLength(enclosing.length + 1);
  expect(entries.filter(isMark).every((entry) => entry.endsWith('=1'))).toBe(true);
});

test(
  'runBounded kills a child that never exits within its deadline',
  async () => {
    const started = Date.now();
    const failure = await runBounded(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 300,
    }).catch((error) => error);
    expect(failure.code).toBe('PROCESS_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2500);
  },
  { timeout: 5000 },
);

/**
 * The /proc/<pid>/stat fields after the command name (0: state, 2: pgid, 19: start time), or null.
 */
function statFields(pid) {
  let stat;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
}
/**
 * Whether the process a test recorded, by pid and start time, still runs. False once it is gone,
 * a zombie (state Z/X) that only awaits a reaper, which a job container without an init may never
 * provide, or once its number names a later process. A record without a start time cannot name
 * one process, so it is refused rather than read as gone.
 */
function running(identity) {
  if (identity.start === null) throw new Error(`pid ${identity.pid} has no recorded start time`);
  return liveAs(identity) !== null;
}
/**
 * Source of an expression, for a started script that imports readFileSync, giving the identity
 * its process records: "<pid> <start time>". A pid alone may by then name a later process.
 */
const SELF =
  "process.pid + ' ' + ((stat) => stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])(readFileSync('/proc/self/stat', 'utf8'))";
/** A recorded identity: the pid, and its start time or null when the record has none. */
function parseIdentity(text) {
  const [pid, start] = text.trim().split(' ');
  return { pid: Number(pid), start: start ?? null };
}
const readIdentity = (path) => parseIdentity(readFileSync(path, 'utf8'));
/** The stat fields of the live process at the recorded pid if it has the recorded start time. */
function liveAs({ pid, start }) {
  const fields = pid > 0 && start !== null ? statFields(pid) : null;
  return fields && fields[19] === start && fields[0] !== 'Z' && fields[0] !== 'X' ? fields : null;
}
/**
 * Signals a process this test started only while it is verified by its recorded start time: a
 * record without one, or one whose pid now names another process, signals nothing.
 */
function signalOwn(identity, signal) {
  if (!liveAs(identity)) return false;
  try {
    process.kill(identity.pid, signal);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}
/** Kills a process this test started, if a failing assertion left it running. */
function reapOwn(pidFile) {
  if (existsSync(pidFile)) signalOwn(readIdentity(pidFile), 'SIGKILL');
}
// The started process records its identity, then idles until it is killed.
const IDLE = `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], ${SELF});
setInterval(() => {}, 1000);
`;

test(
  'runBounded deadline kills and reaps a grandchild in the child process tree',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'grandchild.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      writeFileSync(
        join(dir, 'parent.mjs'),
        `import { spawn } from 'node:child_process';
spawn(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, process.argv[2]], { stdio: 'inherit' });
setInterval(() => {}, 1000);
`,
      );
      const failure = await runBounded(process.execPath, [join(dir, 'parent.mjs'), pidFile], {
        timeoutMs: 1500,
      }).catch((error) => error);
      expect(failure.code).toBe('PROCESS_TIMEOUT');
      const grandchild = readIdentity(pidFile);
      expect(grandchild.pid).toBeGreaterThan(0);
      expect(running(grandchild)).toBe(false);
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

test(
  'an outer deadline stops a nested runBounded chain and the helper still removes its temp dir',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'cli.pid');
    const ownFile = join(dir, 'helper-own-dir');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      // Mirrors E2E -> fixture helper -> CLI: the helper's own deadline outlives the outer one.
      writeFileSync(
        join(dir, 'helper.mjs'),
        `import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBounded } from ${JSON.stringify(join(import.meta.dir, 'signed-notice-evidence.mjs'))};
const own = mkdtempSync(join(${JSON.stringify(dir)}, 'helper-own-'));
writeFileSync(${JSON.stringify(ownFile)}, own);
try {
  await runBounded(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, ${JSON.stringify(pidFile)}], { timeoutMs: 60000 });
} finally {
  rmSync(own, { recursive: true, force: true });
}
`,
      );
      const failure = await runBounded(process.execPath, [join(dir, 'helper.mjs')], {
        timeoutMs: 2000,
      }).catch((error) => error);
      expect(failure.code).toBe('PROCESS_TIMEOUT');
      const cli = readIdentity(pidFile);
      expect(cli.pid).toBeGreaterThan(0);
      expect(running(cli)).toBe(false);
      expect(existsSync(readFileSync(ownFile, 'utf8'))).toBe(false);
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

test(
  'runBounded escalates to SIGKILL when the child ignores SIGTERM',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'stubborn.pid');
    try {
      writeFileSync(
        join(dir, 'stubborn.mjs'),
        `process.on('SIGTERM', () => {});
${IDLE}`,
      );
      const started = Date.now();
      const failure = await runBounded(process.execPath, [join(dir, 'stubborn.mjs'), pidFile], {
        timeoutMs: 1000,
        graceMs: 300,
      }).catch((error) => error);
      expect(failure.code).toBe('PROCESS_TIMEOUT');
      expect(Date.now() - started).toBeLessThan(5000);
      expect(running(readIdentity(pidFile))).toBe(false);
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

// Supervised-tree regressions. Every started process records its identity, pid and start time,
// and every test reaps what it recorded, so a failing assertion cannot leave a process or a temp
// dir behind, and a teardown never signals a later process that reused a recorded number.
const EVIDENCE = JSON.stringify(join(import.meta.dir, 'signed-notice-evidence.mjs'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** Waits until a started process has written `path`; fails naming the path after `ms`. */
async function waitForFile(path, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (text) return text;
    if (Date.now() >= deadline) throw new Error(`${path} was not written within ${ms} ms`);
    await sleep(25);
  }
}
/** Polls until the recorded process no longer runs; false while it still runs after `ms`. */
async function waitGone(identity, ms = 5000) {
  const deadline = Date.now() + ms;
  while (running(identity)) {
    if (Date.now() >= deadline) return false;
    await sleep(10);
  }
  return true;
}
/**
 * Kills the group a recorded leader leads, then the leader, if a failure left them. The group is
 * signalled only if, right before, the recorded leader is verified live by its start time and
 * still leads it, so a reused number is never signalled.
 */
function reapLeader(pidFile) {
  if (!existsSync(pidFile)) return;
  const leader = readIdentity(pidFile);
  if (Number(liveAs(leader)?.[2]) === leader.pid)
    try {
      process.kill(-leader.pid, 'SIGKILL');
    } catch {}
  signalOwn(leader, 'SIGKILL');
}
/**
 * Stands in for the Playwright worker: it supervises the helper with runBounded in its own
 * process, so the forwarded signal reaches the harness and never this test runner.
 */
const HARNESS = (helper, graceMs) => `import { readFileSync, writeFileSync } from 'node:fs';
import { runBounded } from ${EVIDENCE};
const [pidFile, resultFile, ...args] = process.argv.slice(2);
writeFileSync(pidFile, ${SELF});
try {
  const pending = runBounded(process.execPath, [${JSON.stringify(helper)}, ...args], { timeoutMs: 60000, graceMs: ${graceMs} });
  writeFileSync(resultFile + '.ready', 'ready');
  const run = await pending;
  writeFileSync(resultFile, JSON.stringify({ resolved: run }));
} catch (error) {
  writeFileSync(resultFile, JSON.stringify({ code: error.code, message: error.message }));
}
`;
/** Starts harness -> helper, waits for `ready`, SIGTERMs the harness, returns what it recorded. */
async function forwardSigterm(dir, { helper, args = [], graceMs, ready }) {
  writeFileSync(join(dir, 'helper.mjs'), helper);
  writeFileSync(join(dir, 'harness.mjs'), HARNESS(join(dir, 'helper.mjs'), graceMs));
  const resultFile = join(dir, 'result.json');
  const harness = runBounded(
    process.execPath,
    [join(dir, 'harness.mjs'), join(dir, 'harness.pid'), resultFile, ...args],
    { timeoutMs: 30000 },
  );
  // Awaited below; a failing wait before that must not surface as an unhandled rejection.
  harness.catch(() => {});
  for (const path of Array.isArray(ready) ? ready : [ready]) await waitForFile(path);
  // A descendant can become ready before the harness installs its signal listener.
  await waitForFile(resultFile + '.ready');
  const started = Date.now();
  expect(signalOwn(parseIdentity(await waitForFile(join(dir, 'harness.pid'))), 'SIGTERM')).toBe(
    true,
  );
  const exit = await harness;
  const elapsed = Date.now() - started;
  return { exit, elapsed, result: JSON.parse(await waitForFile(resultFile, 1000)) };
}
const reapAll = (dir) =>
  ['harness.pid', 'helper.pid', 'cli.pid'].forEach((file) => reapLeader(join(dir, file)));

test(
  'a forwarded SIGTERM lets the helper stop its nested CLI group and remove its temp dir',
  async () => {
    const dir = temp();
    const cliPid = join(dir, 'cli.pid');
    const ownFile = join(dir, 'helper-own-dir');
    const helperReady = join(dir, 'helper-ready');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      // The fixture helper's shape: its CLI leads another group under the helper's runBounded.
      const helper = `import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBounded } from ${EVIDENCE};
writeFileSync(${JSON.stringify(join(dir, 'helper.pid'))}, ${SELF});
const own = mkdtempSync(join(${JSON.stringify(dir)}, 'helper-own-'));
writeFileSync(${JSON.stringify(ownFile)}, own);
try {
  const cli = runBounded(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, ${JSON.stringify(cliPid)}], { timeoutMs: 60000 });
  writeFileSync(${JSON.stringify(helperReady)}, 'ready');
  await cli;
} finally {
  rmSync(own, { recursive: true, force: true });
}
`;
      const { exit, elapsed, result } = await forwardSigterm(dir, {
        helper,
        graceMs: 3000,
        // A live CLI alone can precede its supervisor's synchronous signal registration.
        ready: [cliPid, helperReady],
      });
      expect(result.code).toBe('PROCESS_TERMINATED');
      expect(running(readIdentity(cliPid))).toBe(false);
      expect(running(readIdentity(join(dir, 'helper.pid')))).toBe(false);
      expect(existsSync(readFileSync(ownFile, 'utf8'))).toBe(false);
      // The helper finished its own cleanup within the grace period; no backstop was needed.
      expect(result.message).not.toContain('after SIGTERM');
      expect(result.message).not.toContain('sent SIGKILL');
      expect(result.message).not.toContain('denied');
      // The harness re-raised the signal once its supervised run had settled.
      expect(exit.signal).toBe('SIGTERM');
      expect(elapsed).toBeLessThan(3000);
    } finally {
      reapAll(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 20000 },
);

for (const [mode, behaviour] of [
  ['ignore', 'ignores SIGTERM'],
  ['die', 'dies on SIGTERM'],
])
  test(
    `a forwarded SIGTERM kills and names the process a helper that ${behaviour} left behind`,
    async () => {
      const dir = temp();
      const cliPid = join(dir, 'cli.pid');
      const graceMs = 500;
      try {
        writeFileSync(join(dir, 'idle.mjs'), IDLE);
        // No runBounded: the helper moves its CLI into a new group and never forwards a signal.
        const helper = `import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
if (process.argv[2] === 'ignore') process.on('SIGTERM', () => {});
writeFileSync(${JSON.stringify(join(dir, 'helper.pid'))}, ${SELF});
spawn(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, ${JSON.stringify(cliPid)}], { detached: true, stdio: 'ignore' });
setInterval(() => {}, 1000);
`;
        const { result, elapsed } = await forwardSigterm(dir, {
          helper,
          args: [mode],
          graceMs,
          ready: cliPid,
        });
        const cli = readIdentity(cliPid);
        expect(result.code).toBe('PROCESS_TERMINATED');
        expect(result.message).toMatch(new RegExp(`sent SIGKILL to pids [\\d, ]*\\b${cli.pid}\\b`));
        expect(result.message).not.toContain('denied');
        if (mode === 'ignore')
          expect(result.message).toContain(`still present ${graceMs} ms after SIGTERM`);
        expect(running(cli)).toBe(false);
        expect(running(readIdentity(join(dir, 'helper.pid')))).toBe(false);
        expect(elapsed).toBeLessThan(graceMs + 3000);
      } finally {
        reapAll(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { timeout: 20000 },
  );

test(
  'runTerminable refuses new runs after a forwarded signal and exits by it after cleanup',
  async () => {
    const dir = temp();
    const cliPid = join(dir, 'cli.pid');
    const ownFile = join(dir, 'helper-own-dir');
    const reported = join(dir, 'reported');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      // The fixture helper's entry point; the signal arrives during its database work, before
      // any supervised child runs, so only runTerminable can stop it from starting the CLI.
      const helper = `import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBounded, runTerminable } from ${EVIDENCE};
writeFileSync(${JSON.stringify(join(dir, 'helper.pid'))}, ${SELF});
await runTerminable(async () => {
  const own = mkdtempSync(join(${JSON.stringify(dir)}, 'helper-own-'));
  writeFileSync(${JSON.stringify(ownFile)}, own);
  try {
    await new Promise((done) => setTimeout(done, 1500));
    await runBounded(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, ${JSON.stringify(cliPid)}], { timeoutMs: 60000 });
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});
writeFileSync(${JSON.stringify(reported)}, 'main reported a result after the signal');
`;
      const { result, elapsed } = await forwardSigterm(dir, {
        helper,
        graceMs: 5000,
        ready: ownFile,
      });
      expect(result.code).toBe('PROCESS_TERMINATED');
      expect(existsSync(readFileSync(ownFile, 'utf8'))).toBe(false);
      expect(existsSync(cliPid)).toBe(false);
      expect(existsSync(reported)).toBe(false);
      expect(running(readIdentity(join(dir, 'helper.pid')))).toBe(false);
      expect(result.message).not.toContain('after SIGTERM');
      expect(elapsed).toBeLessThan(5000);
    } finally {
      reapAll(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 20000 },
);

for (const exitCode of [0, 3])
  test(
    `runBounded fails closed when a child exiting ${exitCode} leaves a live member in its group`,
    async () => {
      const dir = temp();
      const parentPid = join(dir, 'parent.pid');
      const pidFile = join(dir, 'grandchild.pid');
      try {
        writeFileSync(join(dir, 'idle.mjs'), IDLE);
        // The grandchild stays in the child's group, holds no pipe and is unreferenced: the child
        // exits and its pipes close while the grandchild still runs.
        writeFileSync(
          join(dir, 'parent.mjs'),
          `import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(parentPid)}, ${SELF});
const pidFile = ${JSON.stringify(pidFile)};
spawn(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, pidFile], { stdio: 'ignore' }).unref();
while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8'))
  await new Promise((done) => setTimeout(done, 10));
process.exitCode = ${exitCode};
`,
        );
        const started = Date.now();
        const outcome = await runBounded(process.execPath, [join(dir, 'parent.mjs')], {
          timeoutMs: 10000,
        }).then(
          (run) => ({ resolved: run }),
          (error) => error,
        );
        const grandchild = readIdentity(pidFile);
        expect(outcome.code).toBe('PROCESS_LEFTOVER');
        expect(outcome.message).toContain(`process group ${readIdentity(parentPid).pid}`);
        expect(outcome.message).toContain(String(grandchild.pid));
        expect(outcome.message).toContain(`status ${exitCode}`);
        expect(running(grandchild)).toBe(false);
        expect(Date.now() - started).toBeLessThan(5000);
      } finally {
        reapOwn(pidFile);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { timeout: 15000 },
  );

test(
  'runBounded fails closed when a child exiting 0 leaves an unmarked process in its group',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'grandchild.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      // The grandchild drops the run marker (an empty env) yet stays in the child's group, holds
      // no pipe and is unreferenced: the child exits 0 and is reaped before any scan runs.
      writeFileSync(
        join(dir, 'parent.mjs'),
        `import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
const pidFile = ${JSON.stringify(pidFile)};
spawn(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, pidFile], { env: {}, stdio: 'ignore' }).unref();
while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8'))
  await new Promise((done) => setTimeout(done, 10));
`,
      );
      const outcome = await runBounded(process.execPath, [join(dir, 'parent.mjs')], {
        timeoutMs: 10000,
      }).then(
        (run) => ({ resolved: run }),
        (error) => error,
      );
      const grandchild = readIdentity(pidFile);
      expect(grandchild.pid).toBeGreaterThan(0);
      expect(outcome.resolved).toBeUndefined();
      // Checked right after the run settled: it settles only once the grandchild is gone.
      expect(running(grandchild)).toBe(false);
      expect(outcome.code).toBe('PROCESS_LEFTOVER');
      expect(outcome.message).toContain('status 0');
      expect(outcome.message).toContain(String(grandchild.pid));
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

// A grandchild that calls setsid() (detached: true) leaves the child's group and, once the child
// exits, is reparented away from it; neither group nor parent links can find it then.
const DETACHED_PARENT = (dir, pidFile, stdio) => `import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
const pidFile = ${JSON.stringify(pidFile)};
spawn(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, pidFile], { detached: true, stdio: ${JSON.stringify(stdio)} }).unref();
while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8'))
  await new Promise((done) => setTimeout(done, 10));
`;

test(
  'runBounded fails closed and kills a detached grandchild left by a child exiting 0',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'grandchild.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      writeFileSync(join(dir, 'parent.mjs'), DETACHED_PARENT(dir, pidFile, 'ignore'));
      const outcome = await runBounded(process.execPath, [join(dir, 'parent.mjs')], {
        timeoutMs: 10000,
      }).then(
        (run) => ({ resolved: run }),
        (error) => error,
      );
      const grandchild = readIdentity(pidFile);
      expect(grandchild.pid).toBeGreaterThan(0);
      // Checked right after the run settled: it settles only once the grandchild is gone.
      expect(running(grandchild)).toBe(false);
      expect(outcome.code).toBe('PROCESS_LEFTOVER');
      expect(outcome.message).toContain('status 0');
      expect(outcome.message).toContain(String(grandchild.pid));
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

test(
  'a deadline kills a detached grandchild that holds the pipes of a child that already exited',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'grandchild.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      writeFileSync(join(dir, 'parent.mjs'), DETACHED_PARENT(dir, pidFile, 'inherit'));
      const started = Date.now();
      const failure = await runBounded(process.execPath, [join(dir, 'parent.mjs')], {
        timeoutMs: 1500,
      }).catch((error) => error);
      const grandchild = readIdentity(pidFile);
      expect(grandchild.pid).toBeGreaterThan(0);
      // Checked right after the rejection: the run settles only once the grandchild is gone.
      expect(running(grandchild)).toBe(false);
      expect(failure.code).toBe('PROCESS_TIMEOUT');
      expect(failure.message).toContain(String(grandchild.pid));
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

test(
  'a stopped run leaves no timer that keeps its process alive',
  async () => {
    const dir = temp();
    try {
      writeFileSync(
        join(dir, 'harness.mjs'),
        `import { writeFileSync } from 'node:fs';
import { runBounded } from ${EVIDENCE};
const error = await runBounded(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 200 }).catch((caught) => caught);
writeFileSync(process.argv[2], String(error.code));
`,
      );
      const started = Date.now();
      const run = await runBounded(
        process.execPath,
        [join(dir, 'harness.mjs'), join(dir, 'code')],
        {
          timeoutMs: 10000,
        },
      );
      expect(run.status).toBe(0);
      expect(readFileSync(join(dir, 'code'), 'utf8')).toBe('PROCESS_TIMEOUT');
      // The reap wait is 5000 ms: a timer still referenced after the race would hold the harness
      // open that long after its last statement.
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

/** Live processes in process group `pgid`. */
const groupMembers = (pgid) =>
  readdirSync('/proc').filter((name) => {
    const fields = /^\d+$/.test(name) ? statFields(name) : null;
    return fields !== null && Number(fields[2]) === pgid && fields[0] !== 'Z' && fields[0] !== 'X';
  });

test(
  'a settled run leaves no live process in the child group, its anchor included',
  async () => {
    const dir = temp();
    const exitedFile = join(dir, 'exited.pid');
    const stoppedFile = join(dir, 'stopped.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      writeFileSync(
        join(dir, 'record.mjs'),
        `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], ${SELF});
`,
      );
      const run = await runBounded(process.execPath, [join(dir, 'record.mjs'), exitedFile], {
        timeoutMs: 10000,
      });
      expect(run.status).toBe(0);
      expect(groupMembers(readIdentity(exitedFile).pid)).toEqual([]);
      const failure = await runBounded(process.execPath, [join(dir, 'idle.mjs'), stoppedFile], {
        timeoutMs: 1000,
      }).catch((error) => error);
      expect(failure.code).toBe('PROCESS_TIMEOUT');
      expect(groupMembers(readIdentity(stoppedFile).pid)).toEqual([]);
    } finally {
      reapLeader(exitedFile);
      reapLeader(stoppedFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

// killRun on its own, against processes this test starts outside any run. Each starts detached,
// so it leads its own group, with no run marker inherited from an enclosing run.
const unmarkedEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith(SIGNED_NOTICE_RUN_MARK)),
  );
const startIdle = (dir, pidFile, env) =>
  spawn(process.execPath, [join(dir, 'idle.mjs'), pidFile], {
    detached: true,
    stdio: 'ignore',
    env,
  });
const newMark = () => SIGNED_NOTICE_RUN_MARK + randomUUID().replaceAll('-', '');

test(
  'killRun signals no group whose recorded leader is not the process now leading it',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'unrelated.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      startIdle(dir, pidFile, unmarkedEnv());
      const { pid, start } = parseIdentity(await waitForFile(pidFile));
      // The recorded child was reaped and its number now leads an unrelated group: the recorded
      // start time differs, or none could be read.
      for (const recorded of [String(Number(start) + 1), null]) {
        const group = {
          pgid: pid,
          start: recorded,
          anchorToken: null,
          anchor: null,
          members: new Map(),
        };
        expect(await killRun(newMark(), group)).toEqual({ sent: [], denied: [], present: [] });
        expect(group.members.size).toBe(0);
        expect(running({ pid, start })).toBe(true);
      }
      // Control: the same group with its true leader identity is killed.
      await killRun(newMark(), {
        pgid: pid,
        start,
        anchorToken: null,
        anchor: null,
        members: new Map(),
      });
      expect(running({ pid, start })).toBe(false);
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

test(
  'killRun settles on fresh scans, not on the pids it managed to kill',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'forked.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      const mark = newMark();
      startIdle(dir, pidFile, { ...unmarkedEnv(), [mark]: '1' });
      const forked = parseIdentity(await waitForFile(pidFile));
      // Marked A forks marked B right after the first scan saw only A, then exits before its
      // SIGKILL. A reaped pid stands in for A; the live `forked` is B, hidden from that scan.
      const stale = spawnSync(process.execPath, ['-e', '']).pid;
      let scans = 0;
      const scan = (runMark, group) =>
        ++scans === 1 ? new Map([[stale, 'exited']]) : scanRun(runMark, group);
      const outcome = await killRun(
        mark,
        { pgid: stale, start: null, anchorToken: null, anchor: null, members: new Map() },
        scan,
      );
      expect(running(forked)).toBe(false);
      expect(outcome).toEqual({ sent: [forked.pid], denied: [], present: [] });
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

test(
  'killRun reports a refused SIGKILL as denied and its process as still present, never as killed',
  async () => {
    const dir = temp();
    const sentFile = join(dir, 'sent.pid');
    const deniedFile = join(dir, 'denied.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      const mark = newMark();
      startIdle(dir, sentFile, { ...unmarkedEnv(), [mark]: '1' });
      startIdle(dir, deniedFile, { ...unmarkedEnv(), [mark]: '1' });
      const sent = parseIdentity(await waitForFile(sentFile));
      const denied = parseIdentity(await waitForFile(deniedFile));
      // An injected EPERM for one of this test's own processes, as kill() reports for a process
      // of another user; every other signal goes through unchanged.
      let refusals = 0;
      const kill = (target, signal) => {
        if (target === denied.pid) {
          refusals++;
          throw Object.assign(new Error(`kill ${target} ${signal}: injected EPERM`), {
            code: 'EPERM',
            syscall: 'kill',
          });
        }
        return process.kill(target, signal);
      };
      const stale = spawnSync(process.execPath, ['-e', '']).pid;
      const group = {
        pgid: stale,
        start: null,
        anchorToken: null,
        anchor: null,
        members: new Map(),
      };
      const started = Date.now();
      const outcome = await killRun(mark, group, scanRun, kill);
      const elapsed = Date.now() - started;
      expect(outcome).toEqual({ sent: [sent.pid], denied: [denied.pid], present: [denied.pid] });
      expect(refusals).toBeGreaterThan(1);
      // It never settled quiet while the refused process lived: it returned at the REAP_MS
      // deadline, and a fresh scan still finds that process.
      expect(elapsed).toBeGreaterThanOrEqual(5000);
      expect(elapsed).toBeLessThan(8000);
      expect(running(sent)).toBe(false);
      expect(running(denied)).toBe(true);
      expect(scanRun(mark, group).get(denied.pid)).toBe(denied.start);
      const notes = killNotes(outcome);
      expect(notes).toEqual([
        `sent SIGKILL to pids ${sent.pid} of this run`,
        `SIGKILL denied (EPERM) for pids ${denied.pid} of this run`,
        `pids ${denied.pid} of this run were still live 5000 ms into the SIGKILL backstop`,
      ]);
      expect(notes.filter((note) => /killed/i.test(note))).toEqual([]);
      // Cleanup of the test's own process, by its recorded identity.
      expect(signalOwn(denied, 'SIGKILL')).toBe(true);
      expect(await waitGone(denied)).toBe(true);
    } finally {
      reapOwn(sentFile);
      reapOwn(deniedFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

// A test-owned group outside any run: a detached, unmarked leader and one member it starts in
// its own group, each recording its identity.
const GROUP_LEADER = (dir, memberFile) => `import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
spawn(process.execPath, [${JSON.stringify(join(dir, 'idle.mjs'))}, ${JSON.stringify(memberFile)}], { stdio: 'ignore' });
writeFileSync(process.argv[2], ${SELF});
setInterval(() => {}, 1000);
`;
function startGroup(dir, leaderFile, memberFile) {
  writeFileSync(join(dir, 'leader.mjs'), GROUP_LEADER(dir, memberFile));
  spawn(process.execPath, [join(dir, 'leader.mjs'), leaderFile], {
    detached: true,
    stdio: 'ignore',
    env: unmarkedEnv(),
  });
}

test(
  'scanRun searches a group whose child was reaped only while its recorded anchor is verified in it',
  async () => {
    const dir = temp();
    const leaderFile = join(dir, 'leader.pid');
    const memberFile = join(dir, 'member.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      startGroup(dir, leaderFile, memberFile);
      const leader = parseIdentity(await waitForFile(leaderFile));
      const member = parseIdentity(await waitForFile(memberFile));
      // The recorded child start time differs, as once the child is reaped. The member stands in
      // for the anchor, the leader for an unmarked process left in the group.
      const reaped = (anchor) => ({
        pgid: leader.pid,
        start: String(Number(leader.start) + 1),
        anchorToken: null,
        anchor,
        members: new Map(),
      });
      for (const anchor of [null, { pid: member.pid, start: String(Number(member.start) + 1) }])
        expect(scanRun(newMark(), reaped(anchor))).toEqual(new Map());
      // Control: with its anchor verified the group is searched; the anchor itself is left out.
      expect(scanRun(newMark(), reaped(member))).toEqual(new Map([[leader.pid, leader.start]]));
    } finally {
      reapLeader(leaderFile);
      reapOwn(memberFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

// Teardown regressions: a record whose pid a test-owned bystander now holds, with another start
// time or none, as after the recorded process was reaped and its number reused.
const staleRecords = ({ pid, start }) => [`${pid} ${Number(start) + 1}`, String(pid)];

test(
  'reapOwn kills no process whose recorded start time differs or is missing',
  async () => {
    const dir = temp();
    const pidFile = join(dir, 'bystander.pid');
    const staleFile = join(dir, 'stale.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      startIdle(dir, pidFile, unmarkedEnv());
      const bystander = parseIdentity(await waitForFile(pidFile));
      for (const record of staleRecords(bystander)) {
        writeFileSync(staleFile, record);
        reapOwn(staleFile);
        expect(await waitGone(bystander, 200), record).toBe(false);
      }
      // Control: its own record kills it.
      reapOwn(pidFile);
      expect(await waitGone(bystander)).toBe(true);
    } finally {
      reapOwn(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);

test(
  'reapLeader signals no group whose recorded leader start time differs or is missing',
  async () => {
    const dir = temp();
    const leaderFile = join(dir, 'leader.pid');
    const memberFile = join(dir, 'member.pid');
    const staleFile = join(dir, 'stale.pid');
    try {
      writeFileSync(join(dir, 'idle.mjs'), IDLE);
      startGroup(dir, leaderFile, memberFile);
      const leader = parseIdentity(await waitForFile(leaderFile));
      const member = parseIdentity(await waitForFile(memberFile));
      expect(Number(statFields(member.pid)[2])).toBe(leader.pid);
      for (const record of staleRecords(leader)) {
        writeFileSync(staleFile, record);
        reapLeader(staleFile);
        expect(await waitGone(leader, 200), record).toBe(false);
        expect(await waitGone(member, 200), record).toBe(false);
      }
      // Control: the leader's own record kills its whole group.
      reapLeader(leaderFile);
      expect(await waitGone(leader)).toBe(true);
      expect(await waitGone(member)).toBe(true);
    } finally {
      reapLeader(leaderFile);
      reapOwn(memberFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 15000 },
);
