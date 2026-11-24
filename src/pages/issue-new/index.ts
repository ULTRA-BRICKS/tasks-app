/** Load exactly one issue-creation implementation per build. */
const selected =
  import.meta.env.VITE_STATE_BACKEND === 'baseline'
    ? await import('./baseline')
    : await import('./state-lib');
export const NewIssuePage = selected.NewIssuePage;
