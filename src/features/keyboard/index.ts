/** Load exactly one keyboard implementation per build (see shared/lib/state/backend). */
const selected =
  import.meta.env.VITE_STATE_BACKEND === 'baseline'
    ? await import('./baseline')
    : await import('./state-lib');
export const WorkspaceKeyboard = selected.WorkspaceKeyboard;
