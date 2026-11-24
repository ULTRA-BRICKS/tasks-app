/** Preserved original recovery backend, selected only by the baseline build. */
import { createContext, useContext, useMemo } from 'react';
import { draftPersistence } from '../draft-persistence';
import type { ProviderProps, Recovery } from './types';
const Context = createContext<Recovery | null>(null);
export function KnowledgeRecoveryProvider({ children }: ProviderProps) {
  const api = useMemo<Recovery>(
    () => ({
      getItem: draftPersistence.getItem,
      setItem: draftPersistence.setItem,
      removeItem: draftPersistence.removeItem,
      capture: (key) => {
        const copy = draftPersistence.capture(key);
        return copy ? { acknowledge: () => draftPersistence.acknowledge(copy) } : null;
      },
      subscribe: draftPersistence.subscribe,
      getSnapshot: draftPersistence.getSnapshot,
      choices: () => [],
      warnings: () => [],
      retry: () => {},
    }),
    [],
  );
  return <Context.Provider value={api}>{children}</Context.Provider>;
}
export function useKnowledgeRecovery() {
  const value = useContext(Context);
  if (!value) throw Error('Missing recovery owner');
  return value;
}
