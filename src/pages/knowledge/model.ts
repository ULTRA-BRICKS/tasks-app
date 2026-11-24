/** Build-time backend boundary: native owns React mutations; state reuses the
 * shared editable owner. Creation's persisted POST attempt remains a separate flow. */
const selected =
  import.meta.env.VITE_STATE_BACKEND === 'baseline'
    ? await import('./model-baseline')
    : await import('./model-state-lib');
export const useKnowledgeDraft = selected.useKnowledgeDraft;
export const useKnowledgeCreate = selected.useKnowledgeCreate;
export type { Kind, Knowledge, KnowledgeDraft } from './domain';
