import { test, expect } from 'bun:test';
import { fixture } from './helpers.mjs';

test('GraphQL unlink records the same target snapshot and direction as REST', async () => {
  const f = await fixture();
  try {
    const source = (await f.create({ title: 'Blocking task' })).data;
    const target = (await f.create({ title: 'Known blocked task' })).data;
    const relation = (
      await f.request('POST', '/api/v1/issues/' + source.id + '/relations', {
        target_id: target.id,
        type: 'blocks',
      })
    ).data;
    const result = await f.request('POST', '/graphql', {
      query: 'mutation($id:String!){issueRelationDelete(id:$id){success}}',
      variables: { id: relation.id },
    });
    expect(result.data.errors).toBeUndefined();
    expect(result.data.data.issueRelationDelete.success).toBe(true);
    const detail = (await f.request('GET', '/api/v1/issues/' + source.id)).data;
    const removed = detail.activity.find((event) => event.action === 'unlinked');
    expect(removed.operation).toBe('unlinked:blocks');
    expect(removed.reference).toMatchObject({
      label: target.key + ': Known blocked task',
      href: '/tasks/' + target.id,
      verb: 'removed blocking relationship to',
    });
    expect(detail.relations).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('unchanged lifecycle, labels, fields and comments do not create completed activity', async () => {
  const f = await fixture();
  try {
    let issue = (await f.create()).data;
    const patch = async (input) => {
      const result = await f.request('PATCH', '/api/v1/issues/' + issue.id, {
        version: issue.version,
        ...input,
      });
      expect(result.status).toBe(200);
      expect(result.data.version).toBe(issue.version + 1);
      issue = result.data;
    };
    await patch({ archived: true });
    await patch({ archived: true });
    await patch({ archived: false });
    await patch({ archived: false, deleted: false, label_ids: [], title: issue.title });
    await patch({ deleted: false, title: 'Actual title change' });
    const comment = (
      await f.request('POST', '/api/v1/issues/' + issue.id + '/comments', { body: 'Same body' })
    ).data;
    expect(
      (
        await f.request('PATCH', '/api/v1/comments/' + comment.id, {
          version: comment.version,
          body: comment.body,
        })
      ).status,
    ).toBe(200);
    const detail = (await f.request('GET', '/api/v1/issues/' + issue.id)).data;
    expect(detail.activity.filter((event) => event.action === 'updated')).toHaveLength(3);
    expect(detail.activity.filter((event) => event.action === 'restored')).toHaveLength(0);
    expect(detail.activity.filter((event) => event.action === 'edited comment')).toHaveLength(0);
    const titles = detail.activity.filter((event) => event.data.title);
    expect(titles).toHaveLength(1);
    expect(titles[0].changes[0]).toMatchObject({ field: 'title', to: 'Actual title change' });
  } finally {
    await f.close();
  }
});

test('disabled attachments keep their names in history without offering rejected downloads', async () => {
  const f = await fixture();
  try {
    const issue = (await f.create()).data;
    const bytes = Buffer.from('Attachment contents');
    const reserved = (
      await f.request('POST', '/api/v1/issues/' + issue.id + '/attachments', {
        filename: 'unavailable.txt',
        mime: 'text/plain',
        bytes: bytes.length,
      })
    ).data;
    expect((await f.request('PUT', reserved.upload_url, bytes, { raw: true })).status).toBe(201);
    const before = (await f.request('GET', '/api/v1/issues/' + issue.id)).data;
    expect(before.activity.find((event) => event.action === 'attached').reference.href).toBe(
      reserved.upload_url,
    );
    expect(
      (await f.request('PATCH', '/api/v1/modules/attachments', { enabled: false })).status,
    ).toBe(200);
    const after = (await f.request('GET', '/api/v1/issues/' + issue.id)).data;
    expect(after.activity.find((event) => event.action === 'attached').reference).toMatchObject({
      label: 'unavailable.txt',
      unavailable: 'File unavailable',
    });
    expect(
      after.activity.find((event) => event.action === 'attached').reference.href,
    ).toBeUndefined();
    expect((await f.request('GET', reserved.upload_url)).status).toBe(409);
  } finally {
    await f.close();
  }
});

test('reordering an unchanged label set adds no activity and clearing a source assignee does', async () => {
  const f = await fixture();
  try {
    const issue = (await f.create()).data;
    const first = (await f.request('POST', '/api/v1/labels', { name: 'First', color: '#ff0000' }))
      .data;
    const second = (await f.request('POST', '/api/v1/labels', { name: 'Second', color: '#00ff00' }))
      .data;
    const person = crypto.randomUUID();
    await f.db.transaction((tx) =>
      tx.exec(
        'INSERT INTO source_people(id,workspace_id,provider,source_id,name,email) VALUES(?,?,?,?,?,?)',
        [person, f.init.workspace_id, 'linear', 'person-source', 'Source Assignee', null],
      ),
    );
    const assigned = (
      await f.request('PATCH', '/api/v1/issues/' + issue.id, {
        version: issue.version,
        assignee_id: person,
        label_ids: [first.id, second.id],
      })
    ).data;
    const reordered = (
      await f.request('PATCH', '/api/v1/issues/' + issue.id, {
        version: assigned.version,
        label_ids: [second.id, first.id],
      })
    ).data;
    expect(reordered.version).toBe(assigned.version + 1);
    expect(
      (
        await f.request('PATCH', '/api/v1/issues/' + issue.id, {
          version: reordered.version,
          assignee_id: null,
        })
      ).status,
    ).toBe(200);
    const activity = (await f.request('GET', '/api/v1/issues/' + issue.id)).data.activity;
    expect(activity.filter((row) => row.action === 'updated')).toHaveLength(2);
    expect(
      activity
        .flatMap((row) => row.changes ?? [])
        .find((change) => change.field === 'assignee' && change.to_id === null),
    ).toMatchObject({ from: 'Source Assignee', to: 'Unassigned', from_id: person });
  } finally {
    await f.close();
  }
});
