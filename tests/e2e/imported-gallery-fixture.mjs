import { readFile } from 'node:fs/promises';
import { id, sha256, hashPassword } from '../../packages/server/core/crypto.mjs';
import { MODULES } from '../../packages/server/core/modules.mjs';
import { createTeam, sessionScopes } from '../../packages/server/modules/identity/service.mjs';

// Only scripts/test-server.mjs imports this seed. It creates a separate synthetic
// workspace and user; the ordinary demo workspace and its visual baselines stay unchanged.
export const importedGalleryLogin = {
  email: 'imported-gallery@example.test',
  password: ['synthetic', 'gallery', 'test', 'login'].join('-'),
};
export const importedGalleryReferences = [
  { file: 'issue-detail-visual.png', kind: 'creation', source: 'task-details.png' },
  { file: 'issues-mobile-visual.png', kind: 'implementation', source: 'phone-tasks.png' },
];
const fixtureRoot = 'tests/e2e/__screenshots__/linux-x64/visual.spec.ts/';
export const importedGalleryDescription =
  '## Imported references\n\n' +
  importedGalleryReferences
    .map(
      (image) =>
        '* ' +
        image.kind +
        ':\n\n  ![' +
        image.kind +
        '](https://uploads.linear.app/gallery-fixture/' +
        image.source +
        ')',
    )
    .join('\n\n');

export async function seedImportedGallery(db, storage) {
  const workspace = id(),
    user = id(),
    run = id(),
    stamp = '2026-09-10T10:00:00.000Z';
  const passwordHash = await hashPassword(importedGalleryLogin.password);
  const files = await Promise.all(
    importedGalleryReferences.map(async (reference) => {
      const bytes = await readFile(fixtureRoot + reference.file);
      const file = id(),
        objectKey = 'synthetic-imported-gallery/' + file;
      await storage.put(objectKey, bytes, 'image/png');
      return { ...reference, id: file, objectKey, bytes };
    }),
  );
  await db.transaction(async (tx) => {
    await tx.exec('INSERT INTO workspaces(id,name,slug,created_at) VALUES(?,?,?,?)', [
      workspace,
      'Imported gallery fixture',
      'imported-gallery-fixture',
      stamp,
    ]);
    await tx.exec('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)', [
      user,
      importedGalleryLogin.email,
      'Gallery fixture owner',
      passwordHash,
      stamp,
    ]);
    await tx.exec('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)', [
      workspace,
      user,
      'owner',
    ]);
    const actor = {
      id: user,
      workspace_id: workspace,
      role: 'owner',
      scopes: sessionScopes('owner'),
    };
    const team = await createTeam(tx, actor, { key: 'IMG', name: 'Image archive fixture' });
    for (const module of MODULES)
      await tx.exec(
        'INSERT INTO module_settings(workspace_id,module,enabled,config) VALUES(?,?,1,?)',
        [workspace, module.id, '{}'],
      );
    const status = await tx.one(
      'SELECT id FROM statuses WHERE workspace_id=? AND team_id=? ORDER BY position LIMIT 1',
      [workspace, team.id],
    );
    await tx.exec(
      "INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at,completed_at) VALUES(?,?,?,'completed','{}',?,?,?)",
      [run, workspace, id(), user, stamp, stamp],
    );
    for (const file of files) {
      const source = 'https://uploads.linear.app/gallery-fixture/' + file.source;
      await tx.exec(
        'INSERT INTO linear_import_files(id,workspace_id,import_id,source_url,source_hash,status,sha256,bytes,mime,filename,object_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [
          file.id,
          workspace,
          run,
          source,
          sha256(source),
          'ready',
          sha256(file.bytes),
          file.bytes.length,
          'image/png',
          file.source,
          file.objectKey,
        ],
      );
    }
    for (const [number, browser] of [
      [1, 'Chromium'],
      [2, 'WebKit'],
    ]) {
      const issue = id();
      await tx.exec(
        'INSERT INTO issues(id,workspace_id,team_id,number,key,title,description,status_id,creator_id,position,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        [
          issue,
          workspace,
          team.id,
          number,
          'IMG-' + number,
          'Imported gallery ' + browser,
          importedGalleryDescription,
          status.id,
          user,
          number,
          stamp,
          stamp,
        ],
      );
      await tx.exec(
        'INSERT INTO activity(id,workspace_id,issue_id,actor_id,action,data,created_at) VALUES(?,?,?,?,?,?,?)',
        [id(), workspace, issue, user, 'created', '{}', stamp],
      );
    }
    await tx.exec('UPDATE teams SET next_number=3 WHERE id=?', [team.id]);
  });
}
