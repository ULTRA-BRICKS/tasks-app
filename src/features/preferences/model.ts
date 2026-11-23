/** State publication adapter for the common preference persistence policy. */
import { Runtime, toExternalStore } from '@ultrabricks/state-lib';
import { createPreferencePolicy, type PreferenceSnapshot, type PreferencePorts } from './policy';
export type { Preferences, PersistenceKind, PersistenceStatus } from './policy';
export function createPreferenceStore(...args: PreferencePorts) {
  return createPreferencePolicy(
    (initial) => {
      const runtime = new Runtime();
      const signal = runtime.signal<PreferenceSnapshot>(initial),
        store = toExternalStore(signal);
      return {
        get: () => signal.get(),
        set: (value) => signal.set(value),
        subscribe: (notify) => store.subscribe(notify),
        assertOperationBoundary: () => runtime.assertOperationBoundary(),
        dispose: () => runtime.dispose(),
      };
    },
    ...args,
  );
}
