const selected =
  import.meta.env.VITE_STATE_BACKEND === 'baseline'
    ? await import('./baseline')
    : await import('./state-lib');
export const KnowledgeRecoveryProvider = selected.KnowledgeRecoveryProvider;
export const useKnowledgeRecovery = selected.useKnowledgeRecovery;
export type { Choice, Recovery } from './types';
