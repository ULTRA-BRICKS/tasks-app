import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const helper = resolve(root, 'scripts/linear-origin-backfill/signed-origin-helper/rich-origin.mjs');
const oldOrigin = 'https://tasks-ultrabricks.vercel.app';
const canonicalOrigin = 'https://tasks.glide.vc';
const secret = 'test-fixture-signing-key-never-a-real-credential';
const original = {
  organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceId: '11111111-1111-4111-8111-111111111111',
  targetId: '22222222-2222-4222-8222-222222222222',
  code: 'UB-7',
};
const canonical = { ...original, targetId: '33333333-3333-4333-8333-333333333333' };
const business =
  '## Acceptance\n\nKeep **bold** and `code`.\n\n<linear-image>{"type":"image","attrs":{"src":"https://uploads.linear.app/proof.png","alt":"Proof","width":640}}</linear-image>';
const digest = (identity, origin) =>
  createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'tasks-linear-migration',
        1,
        origin,
        identity.organizationId,
        identity.sourceId,
        identity.targetId,
        identity.code,
      ]),
    )
    .digest('hex');
function record(identity, origin) {
  return [
    'tasks-linear-migration-v1',
    identity.organizationId,
    identity.sourceId,
    identity.targetId,
    identity.code,
    digest(identity, origin),
  ].join('.');
}
function notice(identity = original, origin = oldOrigin, body = business) {
  const path =
    origin === oldOrigin
      ? '/tasks/' + identity.code
      : '/tasks/source/linear/' + identity.organizationId + '/' + identity.sourceId;
  const url = origin + path;
  return (
    '> **Managed in Tasks-app** — [' +
    (origin === oldOrigin ? identity.code : 'Open task in Tasks-app') +
    '](' +
    url +
    ')\n>\n> Continue work in Tasks-app. [Migration record](' +
    url +
    '#' +
    record(identity, origin) +
    ')\n\n---\n\n' +
    body
  );
}
function inputFor(overrides = {}) {
  return {
    description: notice(),
    expected: original,
    allowedIdentities: [original],
    canonicalIdentities: [canonical],
    containingLinearIdentifier: original.code,
    secret,
    businessUrlMap: {},
    ...overrides,
  };
}
function run(overrides = {}, options = {}) {
  const input = inputFor(overrides);
  const child = Bun.spawnSync([process.execPath, helper], {
    ...options,
    stdin: new TextEncoder().encode(JSON.stringify(input)),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = JSON.parse(new TextDecoder().decode(child.stdout));
  return { output, status: child.exitCode };
}
function success(overrides) {
  const result = run(overrides);
  expect(result.status).toBe(0);
  return result.output;
}

test('re-signs verified old target to exact canonical source mapping without touching business text', () => {
  const output = success();
  expect(output.description).toBe(notice(canonical, canonicalOrigin));
  expect(output.changedTuples[0].identity.targetId).toBe(original.targetId);
  expect(output.changedTuples[0].canonicalIdentity.targetId).toBe(canonical.targetId);
});
test('rejects missing canonical mapping before producing a replacement', () => {
  expect(run({ canonicalIdentities: [] }).status).not.toBe(0);
});
test('rejects canonical mapping for another organization', () => {
  expect(
    run({
      canonicalIdentities: [
        { ...canonical, organizationId: '44444444-4444-4444-8444-444444444444' },
      ],
    }).status,
  ).not.toBe(0);
});
test('rejects canonical mapping for another source', () => {
  expect(
    run({
      canonicalIdentities: [{ ...canonical, sourceId: '44444444-4444-4444-8444-444444444444' }],
    }).status,
  ).not.toBe(0);
});
test('rejects ambiguous duplicate canonical targets', () => {
  expect(
    run({
      canonicalIdentities: [
        canonical,
        { ...canonical, targetId: '44444444-4444-4444-8444-444444444444' },
      ],
    }).status,
  ).not.toBe(0);
});
test('rejects an old target absent from original tuple authority', () => {
  expect(
    run({ allowedIdentities: [{ ...original, targetId: canonical.targetId }] }).status,
  ).not.toBe(0);
});
test('rejects tampered original signature even with matching source map', () => {
  expect(
    run({ description: notice().replace(digest(original, oldOrigin), '0'.repeat(64)) }).status,
  ).not.toBe(0);
});
test('accepts raw uppercase UUID signature but emits normalized canonical identity', () => {
  const upper = Object.fromEntries(
    Object.entries(original).map(([key, value]) => [
      key,
      key === 'code' ? value : value.toUpperCase(),
    ]),
  );
  const output = success({
    description: notice(upper),
    expected: upper,
    allowedIdentities: [upper],
  });
  expect(output.description).toBe(notice(canonical, canonicalOrigin));
});
test('a canonical replacement rerun is idempotent with original authority and current source map', () => {
  const output = success({ description: notice(canonical, canonicalOrigin), expected: canonical });
  expect(output.description).toBe(notice(canonical, canonicalOrigin));
});
test('retargets copied canonical headers inside business content', () => {
  const output = success({
    description: 'Historical context.\n\n' + notice(original, canonicalOrigin),
    expected: undefined,
  });
  expect(output.description).toBe('Historical context.\n\n' + notice(canonical, canonicalOrigin));
  expect(output.copiedNoticeCount).toBe(1);
});
test('removes only verified primary Tasks header for exact mapped native container', () => {
  const output = success({ stripPrimary: true, containingTaskId: canonical.targetId });
  expect(output.description).toBe(business);
  expect(output.primaryRemoved).toBe(true);
});
test('refuses Tasks header removal for a different native container', () => {
  expect(
    run({ stripPrimary: true, containingTaskId: '44444444-4444-4444-8444-444444444444' }).status,
  ).not.toBe(0);
});
test('retargets a standalone signed historical URL without deleting its prose', () => {
  const url = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
  const output = success({ description: 'Evidence: ' + url, expected: undefined });
  expect(output.description).toBe(
    'Evidence: ' +
      canonicalOrigin +
      '/tasks/source/linear/' +
      original.organizationId +
      '/' +
      original.sourceId +
      '#' +
      record(canonical, canonicalOrigin),
  );
});
test('rewrites HTTP and case variants while preserving query, fragment, punctuation and foreign hosts', () => {
  const oldPath = '/issues/' + original.sourceId;
  const to =
    canonicalOrigin + '/tasks/source/linear/' + original.organizationId + '/' + original.sourceId;
  const source =
    'http://TASKS-ULTRABRICKS.VERCEL.APP' +
    oldPath +
    '?a=1#proof, https://tasks-ultrabricks.vercel.app.evil.example/no';
  const output = success({
    description: source,
    expected: undefined,
    allowedIdentities: [],
    canonicalIdentities: [],
    businessUrlMap: { [oldOrigin + oldPath]: to },
  });
  expect(output.description).toBe(
    to + '?a=1#proof, https://tasks-ultrabricks.vercel.app.evil.example/no',
  );
});

const astRequire = createRequire(
  resolve(root, 'scripts/linear-origin-backfill/ast-tools/package.json'),
);
const Y = astRequire('yjs');
const { Schema } = astRequire('prosemirror-model');
const { prosemirrorJSONToYDoc } = astRequire('y-prosemirror');
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    text: { group: 'inline' },
    paragraph: { content: 'inline*', group: 'block' },
    blockquote: { content: 'block+', group: 'block' },
    horizontal_rule: { group: 'block' },
    image: {
      group: 'block',
      attrs: { src: {}, alt: {}, title: {}, width: {}, height: {}, ownerId: {} },
    },
    table: { group: 'block', content: 'table_row+', attrs: { layout: {} } },
    table_row: { content: 'table_cell+' },
    table_cell: {
      content: 'block+',
      attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null } },
    },
  },
  marks: {
    strong: {},
    link: { attrs: { href: {}, title: { default: null } } },
    attribution: { attrs: { userId: {}, actorType: { default: 'user' } } },
  },
});
const stateOf = (ast) =>
  Buffer.from(Y.encodeStateAsUpdate(prosemirrorJSONToYDoc(schema, ast))).toString('base64');
function richFixture() {
  const oldUrl = oldOrigin + '/tasks/' + original.code;
  const imageUrl = oldOrigin + '/api/v1/attachments/44444444-4444-4444-8444-444444444444/content';
  const ordinaryUrl = oldOrigin + '/issues/' + original.sourceId;
  return {
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'Managed in Tasks-app',
                marks: [{ type: 'strong', attrs: {} }],
              },
              { type: 'text', text: ' — ' },
              {
                type: 'text',
                text: original.code,
                marks: [{ type: 'link', attrs: { href: oldUrl, title: null } }],
              },
            ],
          },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Continue work in Tasks-app. ' },
              {
                type: 'text',
                text: 'Migration record',
                marks: [
                  {
                    type: 'link',
                    attrs: { href: oldUrl + '#' + record(original, oldOrigin), title: null },
                  },
                ],
              },
            ],
          },
        ],
      },
      { type: 'horizontal_rule' },
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'Owner-authored business text.',
            marks: [{ type: 'strong', attrs: {} }],
          },
        ],
      },
      {
        type: 'image',
        attrs: {
          src: imageUrl,
          alt: 'Proof',
          title: 'Evidence title',
          width: 640,
          height: 480,
          ownerId: 'business-owner-id',
        },
      },
      {
        type: 'table',
        attrs: { layout: 'wide' },
        content: [
          {
            type: 'table_row',
            content: [
              {
                type: 'table_cell',
                attrs: { colspan: 1, rowspan: 1, colwidth: [320] },
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      {
                        type: 'text',
                        text: ordinaryUrl.slice(0, 20),
                        marks: [{ type: 'strong', attrs: {} }],
                      },
                      {
                        type: 'text',
                        text: ordinaryUrl.slice(20),
                        marks: [{ type: 'strong', attrs: {} }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}
test('retargets native rich links while preserving image attributes, table metadata and business formatting', () => {
  const before = richFixture();
  const imageUrl =
    canonicalOrigin + '/api/v1/attachments/55555555-5555-4555-8555-555555555555/content';
  const sourceUrl =
    canonicalOrigin + '/tasks/source/linear/' + original.organizationId + '/' + original.sourceId;
  const output = success({
    state: stateOf(before),
    businessUrlMap: {
      [before.content[3].attrs.src]: imageUrl,
      [oldOrigin + '/issues/' + original.sourceId]: sourceUrl,
    },
  });
  expect(output.ast.content[0].content[0].content[2].marks[0].attrs.href).toBe(sourceUrl);
  expect(output.ast.content[0].content[0].content[2].text).toBe('Open task in Tasks-app');
  expect(output.ast.content[0].content[1].content[1].marks[0].attrs.href).toBe(
    sourceUrl + '#' + record(canonical, canonicalOrigin),
  );
  expect(output.ast.content[2]).toEqual(before.content[2]);
  expect(output.ast.content[3]).toEqual({
    type: 'image',
    attrs: {
      src: imageUrl,
      alt: 'Proof',
      title: 'Evidence title',
      width: 640,
      height: 480,
      ownerId: 'business-owner-id',
    },
  });
  expect(output.ast.content[4]).toEqual({
    type: 'table',
    attrs: { layout: 'wide' },
    content: [
      {
        type: 'table_row',
        content: [
          {
            type: 'table_cell',
            attrs: { colspan: 1, rowspan: 1, colwidth: [320] },
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: sourceUrl, marks: [{ type: 'strong', attrs: {} }] },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  expect(output.imageCount).toBe(1);
  expect(output.primaryRecords).toBe(1);
});
test('rejects a rich document carrying an extra unverified signed block', () => {
  const before = richFixture();
  before.content.push(structuredClone(before.content[0]));
  expect(run({ state: stateOf(before) }).status).not.toBe(0);
});
test('does not permit the Tasks primary-removal mode to delete a Linear rich block', () => {
  expect(
    run({ state: stateOf(richFixture()), stripPrimary: true, containingTaskId: canonical.targetId })
      .status,
  ).not.toBe(0);
});

test('Tasks primary removal retains and re-signs a historical nested notice', () => {
  const other = { ...original, sourceId: '66666666-6666-4666-8666-666666666666', code: 'GL-12' };
  const otherCanonical = { ...other, targetId: '77777777-7777-4777-8777-777777777777' };
  const output = success({
    description: notice(
      original,
      oldOrigin,
      'Keep the historical explanation.\n\n' + notice(other, oldOrigin, 'Nested business.'),
    ),
    allowedIdentities: [original, other],
    canonicalIdentities: [canonical, otherCanonical],
    stripPrimary: true,
    containingTaskId: canonical.targetId,
  });
  expect(output.description).toBe(
    'Keep the historical explanation.\n\n' +
      notice(otherCanonical, canonicalOrigin, 'Nested business.'),
  );
  expect(output.primaryRemoved).toBe(true);
  expect(output.copiedNoticeCount).toBe(1);
});

function tombstoneFixture() {
  const before = richFixture();
  before.content = before.content.slice(0, 4);
  before.content[3].attrs.src = 'https://uploads.linear.app/retained-proof.png';
  const options = {
    state: stateOf(before),
    canonicalIdentities: [{ ...canonical, targetDeletedAt: '2026-11-12T00:00:00Z' }],
    removeLinearPrimary: true,
    containingLinearSourceId: original.sourceId,
  };
  return { before, options };
}
test('Linear tombstone removal deletes only the verified primary quote and divider while preserving the business AST and images', () => {
  const { before, options } = tombstoneFixture();
  const output = success(options);
  expect(output.description).toBe(business);
  expect(output.primaryRemoved).toBe(true);
  expect(output.primaryRemovalReason).toBe('canonical-tombstone');
  expect(output.ast).toEqual({ type: 'doc', content: before.content.slice(2) });
  expect(output.beforeImageHash).toBe(output.afterImageHash);
  expect(output.removedPrimaryNodes).toBe(2);
});
test('Linear tombstone removal refuses a live or unproven canonical target', () => {
  const { options } = tombstoneFixture();
  expect(run({ ...options, canonicalIdentities: [canonical] }).status).not.toBe(0);
  expect(
    run({ ...options, canonicalIdentities: [{ ...canonical, targetDeletedAt: 'not-a-date' }] })
      .status,
  ).not.toBe(0);
});
test('Linear tombstone removal refuses another source container and requires native rich proof', () => {
  const { options } = tombstoneFixture();
  expect(
    run({ ...options, containingLinearSourceId: '77777777-7777-4777-8777-777777777777' }).status,
  ).not.toBe(0);
  expect(run({ ...options, state: undefined }).status).not.toBe(0);
  expect(
    run({ ...options, stripPrimary: true, containingTaskId: canonical.targetId }).status,
  ).not.toBe(0);
});
test('Linear tombstone removal refuses an unexpected native boundary or protected node inside the header', () => {
  const { before, options } = tombstoneFixture();
  const unexpected = structuredClone(before);
  unexpected.content[1] = {
    type: 'paragraph',
    content: [{ type: 'text', text: 'Business, not divider' }],
  };
  expect(run({ ...options, state: stateOf(unexpected) }).status).not.toBe(0);
  const imageHeader = structuredClone(before);
  imageHeader.content[0].content.push(structuredClone(before.content[3]));
  expect(run({ ...options, state: stateOf(imageHeader) }).status).not.toBe(0);
});

test('rich helper rejects an input-selected verifier and unknown action', () => {
  const fake =
    'data:text/javascript,' +
    encodeURIComponent('export const readMigrationNotice = text => ({body:text,notice:null});');
  expect(run({ description: 'Plain body', expected: undefined, parserPath: fake }).status).not.toBe(
    0,
  );
  expect(run({ action: 'transfrom' }).status).not.toBe(0);
});
test('rich helper preserves a UTF-8 character split across stdin chunks', () => {
  const body = 'Before Ж after';
  const bytes = Buffer.from(
    JSON.stringify(inputFor({ description: notice(original, oldOrigin, body) })),
  );
  const boundary = bytes.indexOf(Buffer.from('Ж')) + 1;
  const chunks = [bytes.subarray(0, boundary), bytes.subarray(boundary)].map((part) => [...part]);
  const wrapper =
    'import {Readable} from "node:stream"; ' +
    'Object.defineProperty(process,"stdin",{value:Readable.from(' +
    JSON.stringify(chunks) +
    '.map(part=>Buffer.from(part)),{objectMode:true})}); await import(' +
    JSON.stringify(helper) +
    ');';
  const child = Bun.spawnSync([process.execPath, '-e', wrapper], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(child.exitCode).toBe(0);
  const output = JSON.parse(new TextDecoder().decode(child.stdout));
  expect(output.description).toBe(notice(canonical, canonicalOrigin, body));
});
for (const suffix of ['.', ',', ';', ':'])
  test('standalone signed punctuation is retained after canonical re-signing: ' + suffix, () => {
    const old = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
    const output = success({ description: 'Evidence: ' + old + suffix, expected: undefined });
    expect(output.description).toBe(
      'Evidence: ' +
        canonicalOrigin +
        '/tasks/source/linear/' +
        original.organizationId +
        '/' +
        original.sourceId +
        '#' +
        record(canonical, canonicalOrigin) +
        suffix,
    );
  });
for (const suffix of ['?', '#', '?q=Привет#доказательство'])
  test('ordinary URL replacement preserves raw query and fragment bytes: ' + suffix, () => {
    const old = oldOrigin + '/issues/' + original.targetId;
    const next = canonicalOrigin + '/tasks/' + canonical.targetId;
    const output = success({
      description: old + suffix,
      expected: undefined,
      allowedIdentities: [],
      canonicalIdentities: [],
      businessUrlMap: { [old]: next },
    });
    expect(output.description).toBe(next + suffix);
  });
for (const value of ['See tasks-ultrabricks.vercel.app', oldOrigin + '.', oldOrigin + ','])
  test('rich final proof rejects an unresolved retired reference: ' + value, () => {
    expect(
      run({
        description: value,
        expected: undefined,
        allowedIdentities: [],
        canonicalIdentities: [],
      }).status,
    ).not.toBe(0);
  });
test('bare homepage punctuation uses the explicit canonical root mapping', () => {
  const output = success({
    description: 'Visit ' + oldOrigin + ',',
    expected: undefined,
    allowedIdentities: [],
    canonicalIdentities: [],
    businessUrlMap: { [oldOrigin]: canonicalOrigin },
  });
  expect(output.description).toBe('Visit ' + canonicalOrigin + ',');
});
test('rich final proof detects an old hostname split across differently formatted text', () => {
  const old = oldOrigin + '/issues/' + original.targetId;
  const ast = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: old.slice(0, 17), marks: [{ type: 'strong', attrs: {} }] },
          { type: 'text', text: old.slice(17) },
        ],
      },
    ],
  };
  expect(
    run({
      description: old,
      expected: undefined,
      allowedIdentities: [],
      canonicalIdentities: [],
      state: stateOf(ast),
      businessUrlMap: { [old]: canonicalOrigin + '/tasks/' + canonical.targetId },
    }).status,
  ).not.toBe(0);
});
test('rich final proof permits only explicitly deferred exact retired API paths', () => {
  const asset = oldOrigin + '/api/v1/attachments/44444444-4444-4444-8444-444444444444/content';
  const input = {
    description: 'Evidence ' + asset,
    expected: undefined,
    allowedIdentities: [],
    canonicalIdentities: [],
    deferredUrlBases: [asset],
  };
  expect(success(input).description).toBe(input.description);
  expect(run({ ...input, description: asset + '/other' }).status).not.toBe(0);
  expect(run({ ...input, deferredUrlBases: [oldOrigin] }).status).not.toBe(0);
});

test('ordinary URL action cannot return unresolved legacy references or reissue an unverified signed fragment', () => {
  expect(
    run({ action: 'urls', text: 'See tasks-ultrabricks.vercel.app', urls: {} }).status,
  ).not.toBe(0);
  const sourceRecord = record(original, oldOrigin);
  expect(
    run({
      action: 'urls',
      text: oldOrigin + '/tasks/UB-7#' + sourceRecord,
      urls: { [oldOrigin + '/tasks/UB-7']: canonicalOrigin + '/tasks/' + canonical.targetId },
      records: { [sourceRecord]: 'unverified-fragment' },
    }).status,
  ).not.toBe(0);
});
test('rich helper validates the resolved log directory before any outside log write', () => {
  const directory = mkdtempSync(resolve(root, '.origin-rich-log-test-'));
  try {
    const result = run(
      {},
      { env: { ...process.env, TASKS_ORIGIN_LOG_DIR: '/tmp/..' + directory } },
    );
    expect(result.status).not.toBe(0);
    expect(result.output).toMatchObject({ code: 'ORIGIN_RICH_REJECTED' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test('rich helper errors never echo attacker-selected verifier exception text', () => {
  const marker = 'synthetic-private-error-content';
  const parserPath =
    'data:text/javascript,' + encodeURIComponent('throw Error(' + JSON.stringify(marker) + ');');
  const result = run({ parserPath });
  expect(result.status).not.toBe(0);
  expect(JSON.stringify(result.output)).not.toContain(marker);
  expect(result.output).toMatchObject({ code: 'ORIGIN_RICH_REJECTED' });
});

test('neutral canonical label keeps the signed Linear source code distinct from a different native task code', () => {
  const output = success({ canonicalIdentities: [{ ...canonical, nativeCode: 'UB-901' }] });
  expect(output.description).toStartWith('> **Managed in Tasks-app** — [Open task in Tasks-app](');
  expect(output.description).toContain('.' + original.code + '.');
  expect(output.changedTuples[0].canonicalIdentity.code).toBe(original.code);
  expect(output.description).not.toContain('UB-901');
});
test('rejects a signed rich header whose primary link text differs from verified Markdown', () => {
  const { before, options } = tombstoneFixture();
  before.content[0].content[0].content[2].text = 'Different business link';
  expect(run({ ...options, state: stateOf(before), removeLinearPrimary: false }).status).not.toBe(
    0,
  );
});
test('neutralizes only the verified primary rich link text across split attribution runs', () => {
  const { before, options } = tombstoneFixture();
  const paragraph = before.content[0].content[0];
  const link = paragraph.content.pop();
  const owners = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
  for (const [index, text] of [original.code.slice(0, 2), original.code.slice(2)].entries()) {
    const run = { ...structuredClone(link), text };
    run.marks.push({ type: 'attribution', attrs: { userId: owners[index], actorType: 'user' } });
    paragraph.content.push(run);
  }
  const output = success({ ...options, state: stateOf(before), removeLinearPrimary: false });
  const changed = output.ast.content[0].content[0].content.filter((node) =>
    node.marks?.some((mark) => mark.type === 'link'),
  );
  expect(changed).toHaveLength(2);
  expect(changed.map((node) => node.text).join('')).toBe('Open task in Tasks-app');
  expect(
    changed.map((node) => node.marks.find((mark) => mark.type === 'attribution').attrs.userId),
  ).toEqual(owners);
  expect(output.ast.content.slice(2)).toEqual(before.content.slice(2));
  expect(output.beforeImageHash).toBe(output.afterImageHash);
});

test('retargets a standalone signed native autolink with one Markdown token and two rich representations', () => {
  const old = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
  const next =
    canonicalOrigin +
    '/tasks/source/linear/' +
    original.organizationId +
    '/' +
    original.sourceId +
    '#' +
    record(canonical, canonicalOrigin);
  const ast = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: old,
            marks: [{ type: 'link', attrs: { href: old, title: null } }],
          },
        ],
      },
    ],
  };
  const output = success({
    description: '<' + old + '>',
    expected: undefined,
    state: stateOf(ast),
  });
  expect(output.description).toBe('<' + next + '>');
  expect(output.standaloneNoticeCount).toBe(1);
  expect(output.ast.content[0].content[0]).toEqual({
    type: 'text',
    text: next,
    marks: [{ type: 'link', attrs: { href: next, title: null } }],
  });
});

function standaloneAst(nodes) {
  return { type: 'doc', content: [{ type: 'paragraph', content: nodes }] };
}
const signedTextNode = (url, linked = true) => ({
  type: 'text',
  text: url,
  ...(linked ? { marks: [{ type: 'link', attrs: { href: url, title: null } }] } : {}),
});
for (const kind of ['duplicate-pair', 'unpaired-duplicates', 'missing-other-url']) {
  test('standalone autolink accounting rejects ' + kind, () => {
    const old = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
    const other = { ...original, sourceId: '44444444-4444-4444-8444-444444444444', code: 'UB-8' };
    const second = oldOrigin + '/tasks/UB-8#' + record(other, oldOrigin);
    let nodes = [signedTextNode(old), signedTextNode(old)];
    if (kind === 'unpaired-duplicates')
      nodes = [signedTextNode(old, false), signedTextNode(old, false)];
    if (kind === 'missing-other-url') nodes = [signedTextNode(old), signedTextNode(old, false)];
    const result = run({
      description: '<' + old + '>' + (kind === 'missing-other-url' ? '\n\n<' + second + '>' : ''),
      expected: undefined,
      allowedIdentities: [original, other],
      canonicalIdentities: [canonical, { ...other, targetId: canonical.targetId }],
      state: stateOf(standaloneAst(nodes)),
    });
    expect(result.status).not.toBe(0);
  });
}
test('explicit signed Markdown link retains its two source tokens without an autolink allowance', () => {
  const old = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
  const output = success({
    description: '[' + old + '](' + old + ')',
    expected: undefined,
    state: stateOf(standaloneAst([signedTextNode(old)])),
  });
  expect(output.standaloneNoticeCount).toBe(2);
  expect(output.ast.content[0].content[0].text).toBe(
    output.ast.content[0].content[0].marks[0].attrs.href,
  );
});
for (const field of ['code', 'sourceCode']) {
  test('rejects a conflicting supplied source code in canonical authority: ' + field, () => {
    expect(run({ canonicalIdentities: [{ ...canonical, [field]: 'UB-8' }] }).status).not.toBe(0);
  });
}
for (const identifier of [undefined, 'UB-8']) {
  test('rich primary requires its fresh containing Linear identifier: ' + identifier, () => {
    const { before, options } = tombstoneFixture();
    expect(
      run({ ...options, containingLinearIdentifier: identifier, state: stateOf(before) }).status,
    ).not.toBe(0);
  });
}

for (const form of ['angle', 'bare']) {
  test(
    'review mixed signed explicit and ' + form + ' autolinks credit only actual source autolinks',
    () => {
      const old = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
      const next =
        canonicalOrigin +
        '/tasks/source/linear/' +
        original.organizationId +
        '/' +
        original.sourceId +
        '#' +
        record(canonical, canonicalOrigin);
      const auto = form === 'angle' ? '<' + old + '>' : old;
      const nextAuto = form === 'angle' ? '<' + next + '>' : next;
      const separator = { type: 'text', text: ' and ' };
      const output = success({
        description: '[' + old + '](' + old + ') and ' + auto,
        expected: undefined,
        state: stateOf(standaloneAst([signedTextNode(old), separator, signedTextNode(old)])),
      });
      expect(output.description).toBe('[' + next + '](' + next + ') and ' + nextAuto);
      expect(output.standaloneNoticeCount).toBe(3);
      expect(output.ast).toEqual(
        standaloneAst([signedTextNode(next), separator, signedTextNode(next)]),
      );
    },
  );
}

test('review mixed signed links still reject an extra native text and href pair', () => {
  const old = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
  const result = run({
    description: '[' + old + '](' + old + ') and <' + old + '>',
    expected: undefined,
    state: stateOf(
      standaloneAst([
        signedTextNode(old),
        { type: 'text', text: ' and ' },
        signedTextNode(old),
        { type: 'text', text: ' injected ' },
        signedTextNode(old),
      ]),
    ),
  });
  expect(result.status).toBe(1);
  expect(result.output.code).toBe('ORIGIN_RICH_REJECTED');
});

for (const identifier of [undefined, 'UB-8']) {
  test(
    'review plain primary requires its fresh containing Linear identifier: ' + identifier,
    () => {
      const result = run({ containingLinearIdentifier: identifier });
      expect(result.status).toBe(1);
      expect(result.output.code).toBe('ORIGIN_RICH_REJECTED');
    },
  );
}

test('review native primary removal remains valid without a containing Linear identifier', () => {
  const output = success({
    stripPrimary: true,
    containingTaskId: canonical.targetId,
    containingLinearIdentifier: undefined,
  });
  expect(output.description).toBe(business);
});

test('review standalone signed references need no primary containing Linear identifier', () => {
  const old = oldOrigin + '/tasks/UB-7#' + record(original, oldOrigin);
  const next =
    canonicalOrigin +
    '/tasks/source/linear/' +
    original.organizationId +
    '/' +
    original.sourceId +
    '#' +
    record(canonical, canonicalOrigin);
  const output = success({
    description: 'Historical <' + old + '>',
    expected: undefined,
    containingLinearIdentifier: undefined,
  });
  expect(output.description).toBe('Historical <' + next + '>');
});
