import { createHash } from 'node:crypto';
import { fixture } from './helpers.mjs';
import { digest } from '../../packages/imports/linear-source.mjs';
import { restoreOriginAssets } from '../../packages/server/modules/linear-origin/assets.mjs';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export async function assetFixture() {
  const f = await fixture({
    APP_URL: 'https://tasks.glide.vc',
    LINEAR_WEBHOOK_SECRET: 'synthetic-origin-assets-signing-key',
  });
  f.env.LINEAR_SYNC_WORKSPACE_ID = f.init.workspace_id;
  const row = (
    await f.create({ title: 'Deleted original owner', description: 'Do not modify the body' })
  ).data;
  await f.db.transaction((tx) =>
    tx.exec('UPDATE issues SET deleted_at=?,archived_at=? WHERE id=?', [
      '2026-11-01T00:00:00Z',
      '2026-10-30T00:00:00Z',
      row.id,
    ]),
  );
  const actor = await f.db.transaction(async (tx) => ({
    ...(await tx.one(
      'SELECT u.id,u.email,m.role FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.workspace_id=?',
      [f.init.workspace_id],
    )),
    workspace_id: f.init.workspace_id,
    scopes: ['read', 'write', 'admin'],
  }));
  const org = crypto.randomUUID(),
    source = crypto.randomUUID(),
    importId = crypto.randomUUID();
  await f.db.transaction(async (tx) => {
    await tx.exec(
      'INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at) VALUES(?,?,?,?,?,?,?)',
      [importId, actor.workspace_id, org, 'completed', '{}', actor.id, new Date().toISOString()],
    );
    await tx.exec(
      'INSERT INTO linear_source_map(workspace_id,source_workspace_id,collection,source_id,target_id,payload_hash,import_id) VALUES(?,?,?,?,?,?,?)',
      [actor.workspace_id, org, 'issues', source, row.id, digest({}), importId],
    );
  });
  const bytes = Buffer.from('Original proof evidence; keep exact UTF-8.\n');
  const file = {
    id: crypto.randomUUID(),
    sourceIssueId: source,
    sourceOwnerId: crypto.randomUUID(),
    sourceOwnerEmail: actor.email.toUpperCase(),
    filename: 'proof.txt',
    mime: 'text/plain',
    bytes: bytes.length,
    sha256: sha(bytes),
    createdAt: '2026-10-15T04:02:22.937Z',
  };
  const input = {
    source_workspace_id: org,
    source_native_workspace_id: crypto.randomUUID(),
    authority_sha256: 'a'.repeat(64),
    runtime_proof_sha256: 'b'.repeat(64),
    files: [file],
  };
  const objects = new Map(),
    calls = [];
  const storage = {
    kind: 'blob',
    put: async (key, value, mime) => {
      calls.push({ kind: 'put', key, mime });
      objects.set(key, Buffer.from(value));
    },
    download: async (key) => {
      calls.push({ kind: 'get', key });
      return { bytes: objects.get(key) };
    },
  };
  const run = (request = input, overrides = {}) =>
    restoreOriginAssets({
      db: f.db,
      storage,
      actor,
      input: request,
      env: f.env,
      loadBytes: async () => bytes,
      ...overrides,
    });
  const read = () =>
    f.db.transaction(async (tx) => ({
      parent: await tx.one('SELECT * FROM issues WHERE id=?', [row.id]),
      attachments: await tx.all('SELECT * FROM attachments WHERE workspace_id=? ORDER BY id', [
        actor.workspace_id,
      ]),
      dispatches: await tx.all(
        "SELECT * FROM outbox WHERE workspace_id=? AND status!='state' ORDER BY id",
        [actor.workspace_id],
      ),
    }));
  return { f, row, actor, file, input, run, bytes, storage, objects, calls, read };
}
