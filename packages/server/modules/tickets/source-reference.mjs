import { uuid } from '../../../imports/linear-source.mjs';
import { assert, missing, requirePermission } from '../../core/errors.mjs';
import { getIssue } from './service.mjs';

export async function resolveLinearTaskReference(tx, actor, organizationId, sourceId) {
  requirePermission(actor, 'read');
  assert(
    uuid(organizationId) && uuid(sourceId),
    422,
    'INVALID_SOURCE_REFERENCE',
    'Source identities must be UUIDs',
  );
  // Imports retain UUID casing. Reject case-fold collisions before checking task visibility.
  const mappings = await tx.all(
    "SELECT target_id FROM linear_source_map WHERE workspace_id=? AND LOWER(source_workspace_id)=? AND collection='issues' AND LOWER(source_id)=? LIMIT 2",
    [actor.workspace_id, organizationId.toLowerCase(), sourceId.toLowerCase()],
  );
  if (mappings.length !== 1) throw missing('Task', 'Issue');
  const task = await getIssue(tx, actor, mappings[0].target_id);
  return {
    task: { id: task.id, key: task.key, title: task.title },
    path: '/tasks/' + encodeURIComponent(task.id),
  };
}
