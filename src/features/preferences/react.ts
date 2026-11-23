/** Shared browser wiring exposes identical persistence feedback in both controls. */
import { useSyncExternalStore } from 'react';
import type { createPreferencePolicy, PreferencePorts } from './policy';
export function createPreferenceHooks(
  createStore: (...args: PreferencePorts) => ReturnType<typeof createPreferencePolicy>,
) {
  function browserStorage() {
    try {
      return typeof window === 'undefined' ? undefined : window.localStorage;
    } catch {
      return undefined;
    }
  }
  // CSR-only singleton. SSR would require a separate store per request.
  const storage = browserStorage();
  const store = createStore(storage, (changed) => {
    if (typeof window === 'undefined') return () => {};
    const receive = (event: StorageEvent) => {
      if (event.storageArea === storage && (event.key === 'tickets-ui' || event.key === null))
        changed(event.newValue);
    };
    window.addEventListener('storage', receive);
    return () => window.removeEventListener('storage', receive);
  });
  function usePreferences() {
    return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  }

  if (import.meta.hot) import.meta.hot.dispose(() => store.dispose());

  function usePreferencePersistence() {
    const status = useSyncExternalStore(
      store.subscribePersistence,
      store.getPersistenceSnapshot,
      store.getPersistenceSnapshot,
    );
    return { ...status, retry: store.retryPersistence };
  }

  return {
    usePreferences: Object.assign(usePreferences, { getState: store.getSnapshot }),
    usePreferencePersistence,
  };
}
