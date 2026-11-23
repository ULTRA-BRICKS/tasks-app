/** React binding for framework-neutral cached field/section projections.
 * Methods are bound once per store so callers need no per-render subscription wrappers. */
import { useCallback, useSyncExternalStore } from 'react';
import type { ExternalStore } from '@ultrabricks/state-lib';

export function useExternalValue<T>(store: ExternalStore<T>): T {
  const subscribe = useCallback((notify: () => void) => store.subscribe(notify), [store]);
  const snapshot = useCallback(() => store.getSnapshot(), [store]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
