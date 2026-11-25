import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture } from './helpers.mjs';
import { runWorker } from '../../packages/server/modules/integrations/service.mjs';
import { seedImportedHistory } from './imported-history-fixture.mjs';
import { targetId } from '../../packages/server/modules/imported-history/source-ids.mjs';

// Synthetic login for an in-memory test database only.
const viewerLogin = ['synthetic', 'viewer', 'login'].join('-');
const t = (name, fn) =>
  test(name, async () => {
    const f = await fixture();
    try {
      await fn(f);
    } finally {
      await f.close();
    }
  });

async function seedFile(f, importId, { status, bytes, hash }) {
  const file = crypto.randomUUID();
  await f.db.transaction((tx) =>
    tx.exec(
      'INSERT INTO linear_import_files(id,workspace_id,import_id,source_url,source_hash,status,sha256,bytes,mime,filename,object_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      [
        file,
        f.init.workspace_id,
        importId,
        'https://example.test/' + file,
        file,
        status,
        hash ?? null,
        bytes?.length ?? null,
        'text/html',
        'page.html',
        'objects/' + file,
      ],
    ),
  );
  if (bytes) f.objects.set('objects/' + file, Buffer.from(bytes));
  return file;
}

async function viewerSession(f) {
  const invite = (
    await f.request('POST', '/api/v1/invitations', { email: 'reader@example.test', role: 'viewer' })
  ).data;
  await f.request('POST', '/api/auth/accept-invite', {
    token: invite.token,
    name: 'Reader',
    password: viewerLogin,
  });
  const login = await f.request('POST', '/api/auth/login', {
    email: 'reader@example.test',
    password: viewerLogin,
  });
  return login.headers.get('set-cookie').split(';')[0];
}

test('imported target ids keep the values stored before the importer was retired', () => {
  // Captured from the retired importer's targetId; the stored rows were derived the same way.
  assert.equal(
    targetId(
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      'issues',
      '33333333-3333-4333-8333-333333333333',
    ),
    'add257e1-59c5-54c7-a629-d28128dec800',
  );
});

t('source people records are admin-only while source issues stay readable', async (f) => {
  const { source } = await seedImportedHistory(f);
  const users = `/api/v1/imported-source/users/${source.ids.user}`;
  const issues = `/api/v1/imported-source/issues/${source.ids.issue}`;
  assert.equal((await f.request('GET', users)).status, 200);
  assert.equal((await f.request('GET', issues)).status, 200);
  assert.equal((await f.request('GET', issues, undefined, { anonymous: true })).status, 401);
  f.setSession(await viewerSession(f));
  assert.equal((await f.request('GET', users)).status, 403);
  assert.equal((await f.request('GET', issues)).status, 200);
});

t('imported source records of a run that never completed stay hidden', async (f) => {
  const { source } = await seedImportedHistory(f);
  await f.db.transaction((tx) =>
    tx.exec("UPDATE linear_imports SET status='staging' WHERE id=?", [source.ids.import]),
  );
  assert.equal(
    (await f.request('GET', `/api/v1/imported-source/issues/${source.ids.issue}`)).status,
    404,
  );
});

t('imported files download verified bytes and refuse unavailable or unfinished ones', async (f) => {
  const { source } = await seedImportedHistory(f);
  const bytes = '<script>alert(1)</script>';
  const hash = createHash('sha256').update(bytes).digest('hex');
  const ready = await seedFile(f, source.ids.import, { status: 'ready', bytes, hash });
  const gone = await seedFile(f, source.ids.import, { status: 'source_unavailable' });
  const content = (id, options) =>
    f.request('GET', `/api/v1/imported-files/${id}/content`, undefined, options);
  const ok = await content(ready);
  assert.equal(ok.status, 200);
  assert.equal(ok.data, bytes);
  assert.match(ok.headers.get('content-disposition'), /^attachment;/);
  assert.match(ok.headers.get('content-security-policy'), /^sandbox/);
  assert.equal((await content(ready, { anonymous: true })).status, 401);
  const unavailable = await content(gone);
  assert.equal(unavailable.status, 410);
  assert.equal(unavailable.data.error.code, 'SOURCE_FILE_UNAVAILABLE');
  f.objects.set('objects/' + ready, Buffer.from('tampered'));
  assert.equal((await content(ready)).status, 502);
  await f.db.transaction((tx) =>
    tx.exec("UPDATE linear_imports SET status='staging' WHERE id=?", [source.ids.import]),
  );
  assert.equal((await content(ready)).status, 404);
});

t('imported files and records of another workspace are never served', async (f) => {
  const { source } = await seedImportedHistory(f);
  const other = crypto.randomUUID();
  const otherImport = crypto.randomUUID();
  const otherFile = crypto.randomUUID();
  const stamp = new Date().toISOString();
  await f.db.transaction(async (tx) => {
    await tx.exec('INSERT INTO workspaces(id,name,slug,created_at) VALUES(?,?,?,?)', [
      other,
      'Other',
      'other',
      stamp,
    ]);
    await tx.exec("INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,'owner')", [
      other,
      f.init.user_id,
    ]);
    await tx.exec(
      "INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at,completed_at) VALUES(?,?,?,'completed','{}',?,?,?)",
      [otherImport, other, source.ids.org, f.init.user_id, stamp, stamp],
    );
    await tx.exec(
      "INSERT INTO linear_import_files(id,workspace_id,import_id,source_url,source_hash,status,sha256,bytes,object_key) VALUES(?,?,?,?,?,'ready','x',1,'objects/x')",
      [otherFile, other, otherImport, 'https://example.test/x', 'x'],
    );
    await tx.exec(
      'INSERT INTO linear_import_records(workspace_id,import_id,collection,source_id,payload,payload_hash) VALUES(?,?,?,?,?,?)',
      [other, otherImport, 'issues', 'foreign-issue', '{}', 'x'],
    );
  });
  assert.equal((await f.request('GET', `/api/v1/imported-files/${otherFile}/content`)).status, 404);
  assert.equal(
    (await f.request('GET', '/api/v1/imported-source/issues/foreign-issue')).status,
    404,
  );
});

t('request bodies over the size limit are refused before they are read', async (f) => {
  const oversized = 'x'.repeat(1024 * 1024 + 1);
  const r = await f.request('POST', '/api/webhooks/github', oversized, {
    anonymous: true,
    raw: true,
  });
  assert.equal(r.status, 413);
});

t('the worker leaves jobs of the retired tracker untouched', async (f) => {
  await f.db.transaction((tx) =>
    tx.exec(
      "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'linear','entity','{}','pending',0,?,?)",
      [
        crypto.randomUUID(),
        f.init.workspace_id,
        '2000-01-01T00:00:00.000Z',
        '2000-01-01T00:00:00.000Z',
      ],
    ),
  );
  assert.equal((await runWorker(f.db, f.env)).processed, 0);
  const row = await f.db.transaction((tx) =>
    tx.one("SELECT status,attempts FROM outbox WHERE provider='linear'"),
  );
  assert.equal(row.status, 'pending');
  assert.equal(Number(row.attempts), 0);
});
