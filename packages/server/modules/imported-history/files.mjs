import { IMPORTED_FILE_ORDER } from './image-files.mjs';
import { assert, missing, requirePermission } from '../../core/errors.mjs';
// Imported files and source records are read-only: the import that wrote them is retired, but the
// history it retained must stay readable. Table names are the stored schema (see migrations 0005, 0007).
export const listImportedFiles = (tx, workspace) =>
  tx.all(
    "SELECT f.id,f.source_url,f.status,f.source_status FROM linear_import_files f JOIN linear_imports r ON r.id=f.import_id AND r.workspace_id=f.workspace_id WHERE f.workspace_id=? AND r.status='completed' AND f.status<>'pending' ORDER BY " +
      IMPORTED_FILE_ORDER,
    [workspace],
  );
export async function getImportedFile(tx, actor, fileId) {
  requirePermission(actor, 'read');
  const file = await tx.one(
    "SELECT f.* FROM linear_import_files f JOIN linear_imports r ON r.id=f.import_id AND r.workspace_id=f.workspace_id WHERE f.workspace_id=? AND f.id=? AND r.status='completed'",
    [actor.workspace_id, fileId],
  );
  if (!file) throw missing('Imported file');
  assert(
    file.status === 'ready',
    410,
    'SOURCE_FILE_UNAVAILABLE',
    'The original file was no longer available when this history was imported; its source link and import record were preserved',
  );
  return file;
}
export async function sourceRecord(tx, actor, collection, sourceId) {
  requirePermission(actor, ['users', 'teamMembers'].includes(collection) ? 'admin' : 'read');
  const row = await tx.one(
    "SELECT r.payload FROM linear_import_records r JOIN linear_imports i ON i.id=r.import_id AND i.workspace_id=r.workspace_id WHERE r.workspace_id=? AND r.collection=? AND r.source_id=? AND i.status='completed' ORDER BY i.completed_at DESC LIMIT 1",
    [actor.workspace_id, collection, sourceId],
  );
  if (!row) throw missing('Imported source record');
  return JSON.parse(row.payload);
}
