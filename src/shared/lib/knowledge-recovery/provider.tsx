/** Knowledge's per-account recovery policy uses a borrowed revision host.
 * Browser listeners connect only in an effect; SSR creates an isolated inert owner. */
import { createContext, useContext, useEffect, useState } from 'react';
import type { DraftRevisionHost } from '@ultrabricks/state-toolkit-async/draft-persistence';
import { createKnowledgeRecovery } from './owner';
import type { Recovery, ProviderProps } from './types';

const Context = createContext<Recovery | null>(null);
export function RecoveryProvider({
  owner,
  children,
  host,
  disposeHost,
}: ProviderProps & { host: DraftRevisionHost; disposeHost?: () => void }) {
  const [held] = useState(() => {
    const runtime = host;
    const empty = {
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    const draft = createKnowledgeRecovery(runtime, owner, {
      local: () => (typeof window === 'undefined' ? empty : window.localStorage),
      session: () => (typeof window === 'undefined' ? empty : window.sessionStorage),
      now: () => Date.now(),
      uuid: () => crypto.randomUUID(),
      path: () => (typeof window === 'undefined' ? '/documents' : location.pathname),
      subscribe: (listener) => {
        if (typeof window === 'undefined') return () => {};
        const receive = (event: StorageEvent) => {
          if (event.storageArea === window.localStorage) listener(event);
        };
        window.addEventListener('storage', receive);
        return () => window.removeEventListener('storage', receive);
      },
    });
    let leases = 0,
      disconnected = false;
    const finish = () => {
      if (disconnected && leases === 0) {
        draft.dispose();
        disposeHost?.();
      }
    };
    const api: Recovery = {
      getItem: draft.getItem,
      setItem: draft.setItem,
      removeItem: draft.removeItem,
      capture: (key) => {
        const copy = draft.capture(key);
        if (!copy) return null;
        leases++;
        let open = true;
        const release = () => {
          if (!open) return;
          open = false;
          leases--;
          finish();
        };
        return {
          acknowledge: () => {
            try {
              draft.acknowledge(copy);
            } finally {
              release();
            }
          },
          release,
        };
      },
      subscribe: draft.subscribe,
      getSnapshot: draft.getSnapshot,
      choices: (key) => {
        const current = draft.capture(key);
        return draft
          .list(owner)
          .filter(
            (copy) =>
              copy.key === key &&
              copy.value !== null &&
              copy.valueVersion !== current?.valueVersion,
          )
          .map((copy) => {
            const value: unknown = JSON.parse(copy.value ?? 'null');
            const title =
              value &&
              typeof value === 'object' &&
              'title' in value &&
              typeof value.title === 'string'
                ? value.title
                : 'Untitled draft';
            const body =
              value &&
              typeof value === 'object' &&
              'body' in value &&
              typeof value.body === 'string'
                ? value.body
                : '';
            return {
              key: copy.key,
              title,
              body,
              id: copy.writer + ':' + copy.valueVersion,
              restore: () => draft.restore(copy, owner),
            };
          });
      },
      warnings: () => [
        ...draft.warnings(owner).map(
          (item) =>
            ({
              'memory-only': 'Your draft is retained only on this page',
              'session-only': 'Only this tab retains your draft',
              unreadable: 'A draft copy could not be read or mirrored',
              'unknown-format': 'An unsupported draft format was preserved unchanged',
            })[item.status],
        ),
        ...draft.migrationWarnings(),
      ],
      retry: (key) => {
        draft.retry(key);
        draft.migrateLegacy();
      },
    };
    let generation = 0;
    return {
      api,
      connect: () => {
        generation++;
        disconnected = false;
        const stop = draft.connect();
        try {
          draft.migrateLegacy();
        } catch (error) {
          if (!(error instanceof DOMException)) throw error;
        }
        return () => {
          stop();
          const token = ++generation;
          queueMicrotask(() => {
            if (token === generation) {
              disconnected = true;
              finish();
            }
          });
        };
      },
    };
  });
  useEffect(() => held.connect(), [held]);
  return <Context.Provider value={held.api}>{children}</Context.Provider>;
}
export function useKnowledgeRecovery(): Recovery {
  const value = useContext(Context);
  if (!value) throw Error('Knowledge recovery requires its account owner');
  return value;
}
