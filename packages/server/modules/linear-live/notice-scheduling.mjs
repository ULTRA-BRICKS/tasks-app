import { digest } from '../../../imports/linear-source.mjs';

function noticeEligibleJob(job, result) {
  return (
    job.data.kind === 'entity' &&
    job.data.collection === 'issues' &&
    !['migration-notice', 'remove'].includes(job.data.action) &&
    !result?.ignored
  );
}
function noticeEligibleMapping(mapping) {
  return mapping && !mapping.deleted_at && !mapping.key.startsWith('PENDING-');
}
function noticeCodesMatch(state, mapping) {
  return state?.sourceCode === mapping.key && state?.nativeCode === mapping.key;
}
function movedNotice(state, mapping, organizationId) {
  return (
    state?.migrationNotice?.sourceId === mapping.source_id &&
    state.migrationNotice.targetId === mapping.target_id &&
    state.migrationNotice.organizationId === organizationId &&
    state.migrationNotice.code !== mapping.key &&
    noticeCodesMatch(state, mapping)
  );
}
function currentNotice(state, mapping) {
  return (
    state?.collection === 'issues' &&
    state.migrationNotice?.sourceId === mapping.source_id &&
    state.migrationNotice?.targetId === mapping.target_id &&
    state.migrationNotice?.code === mapping.key
  );
}
export async function scheduleMigrationNotice(tx, job, result, enqueue, readState) {
  if (!noticeEligibleJob(job, result)) return;
  const setting = await tx.one(
    "SELECT enabled FROM module_settings WHERE workspace_id=? AND module='linear-migration-notices'",
    [job.workspace_id],
  );
  if (!setting?.enabled) return;
  const mapping = await tx.one(
    "SELECT m.source_id,m.target_id,i.key,i.deleted_at FROM linear_source_map m JOIN issues i ON i.workspace_id=m.workspace_id AND i.id=m.target_id WHERE m.workspace_id=? AND m.source_workspace_id=? AND m.collection='issues' AND m.source_id=?",
    [job.workspace_id, job.config.organizationId, job.data.sourceId],
  );
  if (!noticeEligibleMapping(mapping)) return;
  const state = await readState(tx, job.workspace_id, 'issues', mapping.source_id);
  // Ordinary sync with numbering disabled may retain an independent native key.
  // Only an explicit notice operation may mark that mapping: the ordinary reader
  // deliberately keeps its source/native code-equality fence.
  if (!noticeCodesMatch(state, mapping)) return;
  // A confirmed identity/code move needs its signed link refreshed even when an
  // unrelated business field conflicts. The refresh only wraps the current
  // source body and cannot resolve or overwrite that business-field conflict.
  if (result?.conflicts?.length && !movedNotice(state, mapping, job.config.organizationId)) return;
  // An origin-only change is handled by the explicit, checked AST migration,
  // not by background rewrites of existing rich descriptions. Matching a code
  // here does not certify the notice's origin or link format as canonical.
  if (currentNotice(state, mapping)) return;
  const fingerprint = digest([mapping.source_id, mapping.key, state?.sourceUpdatedAt ?? null]);
  await enqueue(
    tx,
    job.workspace_id,
    {
      kind: 'entity',
      collection: 'issues',
      sourceId: mapping.source_id,
      targetId: mapping.target_id,
      side: 'source',
      action: 'migration-notice',
      noticeMode: 'automatic',
    },
    'migration-notice:' + fingerprint,
  );
}
