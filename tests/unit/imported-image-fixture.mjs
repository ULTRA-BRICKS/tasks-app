import { seedImportedHistory } from './imported-history-fixture.mjs';
import { sha256 } from '../../packages/server/core/crypto.mjs';

const histories = new WeakMap();

/** Stored archive fixture. No retired import writer or external source request is used. */
export async function seedImageArchive(f, { description, files, title = 'Archived image task' }) {
  let history = histories.get(f);
  if (!history) {
    history = await seedImportedHistory(f);
    histories.set(f, history);
  }
  const run = crypto.randomUUID(),
    stamp = '2026-09-10T10:00:00.000Z';
  const created = await f.create({ title });
  if (created.status !== 201) throw new Error('Fixture task creation failed: ' + created.status);
  const child = created.data.id;
  const stored = files.map((file) => ({ ...file, id: crypto.randomUUID() }));
  await f.db.transaction(async (tx) => {
    await tx.exec(
      "INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at,completed_at) VALUES(?,?,?,'completed','{}',?,?,?)",
      [run, f.init.workspace_id, history.source.ids.org, f.init.user_id, stamp, stamp],
    );
    await tx.exec('UPDATE issues SET description=? WHERE id=?', [description, child]);
    for (const file of stored) {
      const objectKey = 'archive-images/' + file.id;
      await tx.exec(
        'INSERT INTO linear_import_files(id,workspace_id,import_id,source_url,source_hash,status,sha256,bytes,mime,filename,object_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [
          file.id,
          f.init.workspace_id,
          run,
          file.source_url,
          sha256(file.source_url),
          'ready',
          sha256(file.bytes),
          file.bytes.length,
          file.mime ?? 'image/png',
          file.filename ?? 'reference.png',
          objectKey,
        ],
      );
      f.objects.set(objectKey, Buffer.from(file.bytes));
    }
  });
  return { run, child, parent: history.issue, description, files: stored };
}
