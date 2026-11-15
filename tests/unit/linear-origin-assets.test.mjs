import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { assetFixture } from './linear-origin-assets-fixture.mjs';
async function using(fn) {
  const c = await assetFixture();
  try {
    await fn(c);
  } finally {
    await c.f.close();
  }
}
test('asset preview verifies bytes and ownership without storage/database writes', async () =>
  using(async (c) => {
    const before = await c.read(),
      preview = await c.run();
    expect(preview.applied).toBe(false);
    expect(preview.files[0].id).toBe(c.file.id);
    expect(preview.files[0].targetIssueId).toBe(c.row.id);
    expect(c.calls).toEqual([]);
    expect(await c.read()).toEqual(before);
  }));
test('restores exact file under the mapped deleted parent with original ID and proven uploader, without resurrecting or notifying', async () =>
  using(async (c) => {
    const before = await c.read(),
      preview = await c.run();
    const applied = await c.run({ ...c.input, plan_hash: preview.plan_hash });
    expect(applied.applied).toBe(true);
    const after = await c.read(),
      file = after.attachments[0];
    expect(after.parent).toEqual(before.parent);
    expect(after.dispatches).toEqual(before.dispatches);
    expect(file).toMatchObject({
      id: c.file.id,
      issue_id: c.row.id,
      owner_id: c.actor.id,
      filename: 'proof.txt',
      mime: 'text/plain',
      bytes: c.bytes.length,
      status: 'ready',
      created_at: c.file.createdAt,
    });
    expect(c.objects.get(file.object_key)).toEqual(c.bytes);
    expect(applied.files[0].sourceOwnerId).toBe(c.file.sourceOwnerId);
    expect(applied.files[0].canonicalOwnerId).toBe(c.actor.id);
    const repeated = await c.run({ ...c.input, plan_hash: preview.plan_hash });
    expect(repeated.unchanged).toBe(true);
    expect((await c.read()).attachments).toHaveLength(1);
  }));
test('rejects wrong source-parent or unproven uploader email before any writes', async () =>
  using(async (c) => {
    await assert.rejects(
      c.run({ ...c.input, files: [{ ...c.file, sourceIssueId: crypto.randomUUID() }] }),
      { code: 'ORIGIN_ASSET_PARENT_MISSING' },
    );
    await assert.rejects(
      c.run({ ...c.input, files: [{ ...c.file, sourceOwnerEmail: 'unverified@example.test' }] }),
      { code: 'ORIGIN_ASSET_UPLOADER_MISSING' },
    );
    expect(c.calls).toEqual([]);
    expect((await c.read()).attachments).toEqual([]);
  }));
test('rejects altered file bytes or MIME instead of recording a ready attachment', async () =>
  using(async (c) => {
    await assert.rejects(c.run(c.input, { loadBytes: async () => Buffer.from('changed') }), {
      code: 'ORIGIN_ASSET_BYTES_MISMATCH',
    });
    await assert.rejects(c.run({ ...c.input, files: [{ ...c.file, mime: 'image/png' }] }), {
      code: 'MEDIA_MISMATCH',
    });
    expect((await c.read()).attachments).toEqual([]);
  }));
test('a corrupt storage readback prevents metadata insertion', async () =>
  using(async (c) => {
    const preview = await c.run();
    await assert.rejects(
      c.run(
        { ...c.input, plan_hash: preview.plan_hash },
        {
          storage: { ...c.storage, download: async () => ({ bytes: Buffer.from('corrupt') }) },
        },
      ),
      { code: 'ORIGIN_ASSET_READBACK_MISMATCH' },
    );
    expect((await c.read()).attachments).toEqual([]);
  }));
test('changed parent metadata during storage transfer invalidates the transaction without changing deletion state', async () =>
  using(async (c) => {
    const preview = await c.run();
    await assert.rejects(
      c.run(
        { ...c.input, plan_hash: preview.plan_hash },
        {
          storage: {
            ...c.storage,
            put: async (...args) => {
              await c.storage.put(...args);
              await c.f.db.transaction((tx) =>
                tx.exec('UPDATE issues SET title=?,version=version+1 WHERE id=?', [
                  'Newer user edit',
                  c.row.id,
                ]),
              );
            },
          },
        },
      ),
      { code: 'ORIGIN_ASSET_PLAN_CHANGED' },
    );
    const actual = await c.read();
    expect(actual.parent.title).toBe('Newer user edit');
    expect(actual.parent.deleted_at).toBe('2026-11-01T00:00:00Z');
    expect(actual.attachments).toEqual([]);
  }));
test('conflicting existing attachment identity cannot be overwritten', async () =>
  using(async (c) => {
    await c.f.db.transaction((tx) =>
      tx.exec(
        'INSERT INTO attachments(id,workspace_id,issue_id,owner_id,object_key,filename,mime,bytes,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          c.file.id,
          c.actor.workspace_id,
          c.row.id,
          c.actor.id,
          'existing/other',
          'another.txt',
          'text/plain',
          1,
          'ready',
          c.file.createdAt,
        ],
      ),
    );
    await assert.rejects(c.run(), { code: 'ORIGIN_ASSET_ID_OCCUPIED' });
    expect(c.calls).toEqual([]);
  }));
test('asset restoration requires actual current admin membership, not only a supplied actor object', async () =>
  using(async (c) => {
    await c.f.db.transaction((tx) =>
      tx.exec('UPDATE memberships SET role=? WHERE workspace_id=? AND user_id=?', [
        'viewer',
        c.actor.workspace_id,
        c.actor.id,
      ]),
    );
    await assert.rejects(c.run(), { code: 'FORBIDDEN' });
    expect(c.calls).toEqual([]);
  }));

test('identical original bytes keep distinct attachment identities and unique private objects', async () => {
  const c = await assetFixture();
  try {
    const second = { ...c.file, id: crypto.randomUUID(), filename: 'same-proof-copy.txt' };
    const input = { ...c.input, files: [c.file, second] };
    const preview = await c.run(input);
    expect(new Set(preview.files.map((file) => file.objectKey)).size).toBe(2);
    const applied = await c.run({ ...input, plan_hash: preview.plan_hash });
    expect(applied.applied).toBe(true);
    expect((await c.read()).attachments.map((row) => row.id).sort()).toEqual(
      [c.file.id, second.id].sort(),
    );
  } finally {
    await c.f.close();
  }
});
test('production restoration refuses a local storage fallback before metadata or object writes', async () => {
  const c = await assetFixture();
  try {
    await assert.rejects(c.run(c.input, { storage: { ...c.storage, kind: 'local' } }), {
      code: 'ORIGIN_ASSET_STORAGE_MISMATCH',
    });
    expect(c.calls).toEqual([]);
    expect((await c.read()).attachments).toEqual([]);
  } finally {
    await c.f.close();
  }
});

test('asset receipt hashes the actual restored row including database defaults', async () => {
  const c = await assetFixture();
  try {
    await c.f.db.transaction((tx) =>
      tx.exec("ALTER TABLE attachments ADD COLUMN provenance_note TEXT DEFAULT 'schema-default'"),
    );
    const preview = await c.run();
    const input = { ...c.input, plan_hash: preview.plan_hash };
    expect((await c.run(input)).applied).toBe(true);
    expect((await c.read()).attachments[0].provenance_note).toBe('schema-default');
    expect((await c.run(input)).unchanged).toBe(true);
  } finally {
    await c.f.close();
  }
});

test('a restored row changed by the database is refused before a completion receipt is recorded', async () => {
  const c = await assetFixture();
  try {
    await c.f.db.transaction((tx) =>
      tx.exec(
        "CREATE TRIGGER altered_origin_attachment AFTER INSERT ON attachments BEGIN UPDATE attachments SET filename='changed-by-trigger.txt' WHERE id=NEW.id; END",
      ),
    );
    const preview = await c.run();
    await assert.rejects(c.run({ ...c.input, plan_hash: preview.plan_hash }), {
      code: 'ORIGIN_ASSET_READBACK_MISMATCH',
    });
    expect((await c.read()).attachments).toEqual([]);
    const receipts = await c.f.db.transaction((tx) =>
      tx.all("SELECT id FROM outbox WHERE provider='linear' AND event='origin-assets'"),
    );
    expect(receipts).toEqual([]);
  } finally {
    await c.f.close();
  }
});
