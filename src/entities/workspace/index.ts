import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type {
  Actor,
  Catalog,
  Project,
  Cycle,
  Milestone,
  Notification,
  SavedView,
} from '@tickets/contracts';
import { useEffect } from 'react';
import { draftPersistence, type DraftOwner } from '@/shared/lib/draft-persistence';
import { api, ApiError, setBrowserIdentity, completeBrowserLogout } from '@/shared/api/client';
export const useMe = () => {
  const client = useQueryClient();
  useEffect(() => {
    const changed = () => {
      void client.invalidateQueries({ queryKey: ['me'] });
    };
    window.addEventListener('tasks:account-changed', changed);
    return () => window.removeEventListener('tasks:account-changed', changed);
  }, [client]);
  const clearOtherQueries = async () => {
    const otherQueries = {
      predicate: (query: { queryKey: readonly unknown[] }) =>
        !['me', 'account-options', 'browser-signout-notice'].includes(String(query.queryKey[0])),
    };
    await client.cancelQueries(otherQueries);
    client.removeQueries(otherQueries);
  };
  return useQuery({
    queryKey: ['me'],
    queryFn: async ({ signal }) => {
      let actor;
      try {
        actor = await api<Actor>('/v1/me', { signal });
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.code === 'GLIDE_HANDOFF_REQUIRED' &&
          error.details?.continuation_url &&
          !draftPersistence.hasMemoryOnly()
        ) {
          setBrowserIdentity(undefined);
          window.location.assign(
            error.details.continuation_url +
              '?' +
              new URLSearchParams({
                app: 'tasks',
                path: window.location.pathname + window.location.search + window.location.hash,
              }).toString(),
          );
          throw error; // If beforeunload keeps the page, expose the same retryable continuation.
        }
        if (error instanceof ApiError) {
          setBrowserIdentity(undefined);
          if ([401, 403].includes(error.status)) await clearOtherQueries();
        }
        throw error;
      }
      const previous = client.getQueryData<Actor>(['me']);
      if (
        !setBrowserIdentity(actor.id + ':' + actor.workspace_id, draftPersistence.hasMemoryOnly())
      ) {
        if (draftPersistence.hasMemoryOnly()) {
          await clearOtherQueries();
          throw new ApiError(
            409,
            'ACCOUNT_RESTORE_REQUIRED',
            'This tab keeps unsaved work for its original account. Sign in to that account in another tab, then check this tab again.',
          );
        }
        window.location.reload();
        throw new ApiError(
          409,
          'ACCOUNT_RELOAD_REQUIRED',
          'Your Glide account changed. Reload this page to continue with the current account.',
        );
      }
      if (previous && (previous.id !== actor.id || previous.workspace_id !== actor.workspace_id))
        await clearOtherQueries();
      return actor;
    },
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
};
export const useCatalog = () =>
  useQuery({
    queryKey: ['catalog'],
    queryFn: () => api<Catalog>('/v1/catalog'),
    staleTime: 30000,
    refetchInterval: (query) => (query.state.status === 'success' ? 30000 : false),
    refetchIntervalInBackground: false,
  });
export const useProjects = (enabled = true) =>
  useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/v1/projects'), enabled });
export const useCycles = (enabled = true) =>
  useQuery({ queryKey: ['cycles'], queryFn: () => api<Cycle[]>('/v1/cycles'), enabled });
export const useMilestones = (enabled = true) =>
  useQuery({
    queryKey: ['milestones'],
    queryFn: () => api<Milestone[]>('/v1/milestones'),
    enabled,
  });
export const useNotifications = (enabled = true) =>
  useQuery({
    queryKey: ['notifications'],
    queryFn: () => api<Notification[]>('/v1/notifications'),
    enabled,
  });
export const useViews = (enabled = true) =>
  useQuery({ queryKey: ['views'], queryFn: () => api<SavedView[]>('/v1/views'), enabled });
export function moduleEnabled(catalog: Catalog | undefined, id: string) {
  return catalog?.modules.some((m) => m.id === id && m.enabled) ?? false;
}
export { PersonCardById, PersonChip } from './person-chip';

/** Revoke succeeded: remove private UI even if the subsequent document navigation is cancelled. */
export async function clearBrowserSession(client: QueryClient, owner?: DraftOwner) {
  completeBrowserLogout();
  let cleanupComplete = true;
  if (owner) {
    try {
      draftPersistence.removeLocalCopies(owner, true);
    } catch {
      cleanupComplete = false; // Session revocation and private UI teardown still complete.
    }
  }
  await client.cancelQueries();
  client.removeQueries({
    predicate: (query) =>
      !['me', 'account-options', 'browser-signout-notice'].includes(String(query.queryKey[0])),
  });
  client.setQueryData(
    ['browser-signout-notice'],
    cleanupComplete
      ? null
      : 'Signed out. Some saved drafts could not be removed from this browser.',
  );
  await client.resetQueries({ queryKey: ['me'] });
  return cleanupComplete;
}
