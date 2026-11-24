/** Numeric recovery revision publisher for the native renderer. No graph or editor
 * state lives here; notification and disposed phases reject reentrant commands. */
import { StateError } from '@ultrabricks/state-lib';
import type { DraftRevisionHost } from '@ultrabricks/state-toolkit-async/draft-persistence';
export function createNativeRevisionHost(): DraftRevisionHost & { dispose(): void } {
  let disposed = false;
  let notifying = false;
  const assertOperationBoundary = () => {
    if (disposed) throw new StateError('STATE_DISPOSED', 'Recovery revision host is disposed');
    if (notifying)
      throw new StateError('STATE_NOTIFY', 'Recovery host operation during notification');
  };
  return {
    inTransaction: false,
    assertOperationBoundary,
    signal(initial) {
      assertOperationBoundary();
      let value = initial;
      const listeners = new Set<(value: number, previous: number) => void>();
      return {
        peek: () => value,
        set(next) {
          assertOperationBoundary();
          if (Object.is(next, value)) return;
          const previous = value;
          value = next;
          notifying = true;
          try {
            const failures: unknown[] = [];
            for (const listener of [...listeners]) {
              try {
                listener(value, previous);
              } catch (error) {
                failures.push(error);
              }
            }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1)
              throw new AggregateError(failures, 'Recovery revision observers failed');
          } finally {
            notifying = false;
          }
        },
        subscribe(listener) {
          assertOperationBoundary();
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    },
    dispose() {
      if (disposed) return;
      assertOperationBoundary();
      disposed = true;
    },
  };
}
