import { expect, test } from 'bun:test';
import { fixture } from './helpers.mjs';
import { teamSourceFixture } from './linear-import-fixture.mjs';
import { collections, targetId } from '../../packages/imports/linear-source.mjs';

const outside = 'https://images.example.test/editor.png';
const runPage = 'https://github.com/example/product/actions/runs/123';
const importedSource = 'https://uploads.linear.app/fixture/placement.png';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a49kAAAAASUVORK5CYII=',
  'base64',
);
const picture = (source, caption = 'Editor preview') => '![' + caption + '](' + source + ')';
const issuePath = (issue) => '/api/v1/issues/' + issue.id;
const contentPath = (file) => '/api/v1/attachments/' + file.id + '/content';

async function withFixture(run) {
  const f = await fixture();
  try {
    await run(f);
  } finally {
    await f.close();
  }
}

async function upload(f, issue, { mime = 'image/png', bytes = png, ready = true } = {}) {
  const reserved = await f.request('POST', issuePath(issue) + '/attachments', {
    filename: mime === 'application/pdf' ? 'notes.pdf' : 'editor.png',
    mime,
    bytes: bytes.length,
  });
  expect(reserved.status).toBe(201);
  if (ready) {
    const result = await f.request('PUT', reserved.data.upload_url, bytes, {
      raw: true,
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(result.status).toBe(201);
  }
  return reserved.data;
}

function refused(response) {
  expect(response.status).toBe(422);
  expect(response.data.error.code).toBe('IMAGE_PLACEMENT_REQUIRED');
  expect(response.data.error.message).toContain('task attach');
  expect(response.data.error.message).toContain('[description](url)');
}

async function importLegacyImage(f) {
  const source = teamSourceFixture('OLD');
  source.data.issues[0].description += '\n\n' + picture(importedSource, 'Original editor');
  const created = await f.request('POST', '/api/v1/imports/linear', { manifest: source.manifest });
  expect(created.status).toBe(201);
  const run = created.data.id;
  for (const collection of collections)
    if (source.data[collection].length) {
      const staged = await f.request('POST', '/api/v1/imports/linear/' + run + '/records', {
        collection,
        records: source.data[collection],
      });
      expect(staged.status).toBe(200);
    }
  const plan = (await f.request('POST', '/api/v1/imports/linear/' + run + '/plan')).data;
  for (const file of plan.files) {
    const uploaded = await f.request(
      'PUT',
      '/api/v1/imports/linear/' + run + '/files/' + file.id + '/content',
      png,
      {
        raw: true,
        headers: {
          'content-type': 'image/png',
          'x-file-sha256': new Bun.CryptoHasher('sha256').update(png).digest('hex'),
          'x-file-name': 'editor.png',
        },
      },
    );
    expect(uploaded.status).toBe(200);
  }
  const ready = (await f.request('POST', '/api/v1/imports/linear/' + run + '/plan')).data;
  expect(
    (
      await f.request('POST', '/api/v1/imports/linear/' + run + '/apply', {
        plan_hash: ready.plan_hash,
      })
    ).status,
  ).toBe(200);
  return {
    id: targetId(f.init.workspace_id, source.ids.org, 'issues', source.ids.child),
  };
}

// These HTTP, import and fault-boundary cases run in the canonical unit CI job.
test('new tasks reject external or provisional image embeds before creating a task', () =>
  withFixture(async (f) => {
    const before = (await f.request('GET', '/api/v1/issues')).data.data.length;
    for (const source of [outside, '/tmp/editor.png', runPage]) {
      refused(await f.create({ description: picture(source) }));
    }
    expect((await f.request('GET', '/api/v1/issues')).data.data.length).toBe(before);
    const ordinary = await f.create({
      description: '[Build results](' + runPage + ')\n\n    ' + picture(outside),
    });
    expect(ordinary.status).toBe(201);
  }));

test('create without images, native upload, then conditional body write remains supported', () =>
  withFixture(async (f) => {
    const issue = (await f.create()).data;
    const file = await upload(f, issue);
    const body = picture(f.env.APP_URL + contentPath(file));
    const updated = await f.request('PATCH', issuePath(issue), {
      version: issue.version,
      description: body,
    });
    expect(updated.status).toBe(200);
    expect(updated.data.description).toBe(body);
    const comment = await f.request('POST', issuePath(issue) + '/comments', {
      body: picture(contentPath(file)),
    });
    expect(comment.status).toBe(201);
    const detail = (await f.request('GET', issuePath(issue))).data;
    expect(detail.attachments.map((attachment) => attachment.id)).toContain(file.id);
    expect(detail.comments[0].body).toBe(picture(contentPath(file)));
  }));

test('pending, another-task and foreign-origin attachments cannot establish placement', () =>
  withFixture(async (f) => {
    const issue = (await f.create()).data;
    const other = (await f.create({ title: 'Another task' })).data;
    const ready = await upload(f, issue);
    const pending = await upload(f, issue, { ready: false });
    const elsewhere = await upload(f, other);
    const before = (await f.request('GET', issuePath(issue))).data;
    for (const source of [
      contentPath(pending),
      contentPath(elsewhere),
      'https://foreign.example.test' + contentPath(ready),
      f.env.APP_URL + contentPath(ready) + '?download=1',
      f.env.APP_URL + contentPath(ready) + '#preview',
    ]) {
      refused(
        await f.request('PATCH', issuePath(issue), {
          version: before.version,
          description: picture(source),
        }),
      );
    }
    const after = (await f.request('GET', issuePath(issue))).data;
    expect(after.description).toBe(before.description);
    expect(after.version).toBe(before.version);
    expect(after.activity).toEqual(before.activity);
  }));

test('non-image attachments remain ordinary links and receive concrete embed advice', () =>
  withFixture(async (f) => {
    const issue = (await f.create()).data;
    const file = await upload(f, issue, {
      mime: 'application/pdf',
      bytes: Buffer.from('%PDF-1.7\nExample document'),
    });
    refused(
      await f.request('PATCH', issuePath(issue), {
        version: issue.version,
        description: picture(contentPath(file), 'Document'),
      }),
    );
    const linked = await f.request('PATCH', issuePath(issue), {
      version: issue.version,
      description: '[Document](' + contentPath(file) + ')',
    });
    expect(linked.status).toBe(200);
  }));

test('unrelated edits preserve each unchanged legacy image without allowing a new copy', () =>
  withFixture(async (f) => {
    const issue = (await f.create()).data;
    const legacy = picture(runPage, 'Original build evidence');
    // This is historical stored data, not a new accepted authoring request.
    await f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE workspace_id=? AND id=?', [
        legacy,
        f.init.workspace_id,
        issue.id,
      ]),
    );
    const changed = await f.request('PATCH', issuePath(issue), {
      version: issue.version,
      description: 'A clarified purpose.\n\n' + legacy,
    });
    expect(changed.status).toBe(200);
    expect(changed.data.description).toContain(legacy);
    const version = changed.data.version;
    for (const body of [
      legacy + '\n\n' + legacy,
      picture(runPage, 'A changed image caption'),
      picture(outside, 'Original build evidence'),
    ]) {
      refused(await f.request('PATCH', issuePath(issue), { version, description: body }));
    }
    const metadata = await f.request('PATCH', issuePath(issue), {
      version,
      title: 'A clarified task title',
    });
    expect(metadata.status).toBe(200);
    expect(metadata.data.description).toBe(changed.data.description);
  }));

test('legacy reference syntax is matched by its actual destination and occurrence count', () =>
  withFixture(async (f) => {
    const issue = (await f.create()).data;
    const legacy = '![Original build evidence][proof]\n\n[proof]: ' + runPage;
    await f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET description=? WHERE workspace_id=? AND id=?', [
        legacy,
        f.init.workspace_id,
        issue.id,
      ]),
    );
    const unchanged = await f.request('PATCH', issuePath(issue), {
      version: issue.version,
      description: 'A clarified purpose.\n\n' + legacy,
    });
    expect(unchanged.status).toBe(200);
    refused(
      await f.request('PATCH', issuePath(issue), {
        version: unchanged.data.version,
        description: '![Original build evidence][proof]\n\n[proof]: ' + outside,
      }),
    );
  }));

test('comment edits preserve their own legacy references and cannot borrow another object', () =>
  withFixture(async (f) => {
    const issue = (await f.create()).data;
    const created = await f.request('POST', issuePath(issue) + '/comments', {
      body: 'Original note',
    });
    expect(created.status).toBe(201);
    const comment = created.data;
    const legacy = picture(outside, 'Historical editor');
    await f.db.transaction((tx) =>
      tx.exec('UPDATE comments SET body=? WHERE workspace_id=? AND id=?', [
        legacy,
        f.init.workspace_id,
        comment.id,
      ]),
    );
    const edited = await f.request('PATCH', '/api/v1/comments/' + comment.id, {
      version: comment.version,
      body: legacy + '\n\nA clarified note.',
    });
    expect(edited.status).toBe(200);
    refused(
      await f.request('PATCH', '/api/v1/comments/' + comment.id, {
        version: edited.data.version,
        body: picture(outside, 'Changed image'),
      }),
    );
    refused(await f.request('POST', issuePath(issue) + '/comments', { body: legacy }));
    const detail = (await f.request('GET', issuePath(issue))).data;
    expect(detail.comments).toHaveLength(1);
    expect(detail.comments[0].body).toBe(edited.data.body);
  }));

test('verified imported images can change caption only within their existing object association', () =>
  withFixture(async (f) => {
    const issue = await importLegacyImage(f);
    const before = (await f.request('GET', issuePath(issue))).data;
    expect(before.imported_images.some((file) => file.source_url === importedSource)).toBe(true);
    const changed = await f.request('PATCH', issuePath(issue), {
      version: before.version,
      description: picture(importedSource, 'A clearer editor caption'),
    });
    expect(changed.status).toBe(200);
    refused(
      await f.request('POST', issuePath(issue) + '/comments', {
        body: picture(importedSource, 'A copied image'),
      }),
    );
    const other = (await f.create({ title: 'An unrelated task' })).data;
    refused(
      await f.request('PATCH', issuePath(other), {
        version: other.version,
        description: picture(importedSource),
      }),
    );
  }));

const gql = (f, query, variables) => f.request('POST', '/graphql', { query, variables });
const createMutation =
  'mutation($input:IssueCreateInput!){issueCreate(input:$input){success issue{id description}}}';
const updateMutation =
  'mutation($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success issue{id description}}}';
const commentMutation =
  'mutation($input:CommentCreateInput!){commentCreate(input:$input){success comment{id body}}}';

function graphRefused(response) {
  expect(response.status).toBe(200);
  expect(response.data.errors[0].extensions.code).toBe('IMAGE_PLACEMENT_REQUIRED');
  expect(response.data.errors[0].message).toContain('task attach');
}

test('GraphQL issueCreate, issueUpdate and commentCreate use the same placement guard', () =>
  withFixture(async (f) => {
    graphRefused(
      await gql(f, createMutation, {
        input: { teamId: f.init.team_id, title: 'Unplaced image', description: picture(outside) },
      }),
    );
    expect((await f.request('GET', '/api/v1/issues')).data.data).toHaveLength(0);
    const created = await gql(f, createMutation, {
      input: {
        teamId: f.init.team_id,
        title: 'An editable task',
        description: 'Original purpose.',
      },
    });
    expect(created.data.errors).toBeUndefined();
    const issue = created.data.data.issueCreate.issue;
    const before = (await f.request('GET', issuePath(issue))).data;
    graphRefused(
      await gql(f, updateMutation, {
        id: issue.id,
        input: { description: picture(outside) },
      }),
    );
    graphRefused(
      await gql(f, commentMutation, {
        input: { issueId: issue.id, body: picture(outside) },
      }),
    );
    const rejected = (await f.request('GET', issuePath(issue))).data;
    expect(rejected.description).toBe(before.description);
    expect(rejected.version).toBe(before.version);
    expect(rejected.comments).toEqual([]);
    expect(rejected.activity).toEqual(before.activity);

    const file = await upload(f, issue);
    const body = picture(f.env.APP_URL + contentPath(file));
    const updated = await gql(f, updateMutation, { id: issue.id, input: { description: body } });
    expect(updated.data.errors).toBeUndefined();
    expect(updated.data.data.issueUpdate.issue.description).toBe(body);
    const comment = await gql(f, commentMutation, { input: { issueId: issue.id, body } });
    expect(comment.data.errors).toBeUndefined();
    expect(comment.data.data.commentCreate.comment.body).toBe(body);
  }));

test('bulk placement rejection leaves every body, version and activity unchanged', () =>
  withFixture(async (f) => {
    const first = (await f.create({ title: 'First task', description: 'First original body.' }))
      .data;
    const second = (await f.create({ title: 'Second task', description: 'Second original body.' }))
      .data;
    const beforeFirst = (await f.request('GET', issuePath(first))).data;
    const beforeSecond = (await f.request('GET', issuePath(second))).data;
    refused(
      await f.request('PATCH', '/api/v1/issues/bulk', {
        updates: [
          { id: first.id, patch: { version: first.version, description: 'A valid first edit.' } },
          { id: second.id, patch: { version: second.version, description: picture(outside) } },
        ],
      }),
    );
    for (const [issue, before] of [
      [first, beforeFirst],
      [second, beforeSecond],
    ]) {
      const after = (await f.request('GET', issuePath(issue))).data;
      expect(after.description).toBe(before.description);
      expect(after.version).toBe(before.version);
      expect(after.activity).toEqual(before.activity);
    }
    const valid = await f.request('PATCH', '/api/v1/issues/bulk', {
      updates: [
        { id: first.id, patch: { version: first.version, description: 'A valid first edit.' } },
        { id: second.id, patch: { version: second.version, description: 'A valid second edit.' } },
      ],
    });
    expect(valid.status).toBe(200);
  }));
