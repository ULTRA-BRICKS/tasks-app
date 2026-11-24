/** Zustand owns native preference mutations and rendering; recovery policy is shared. */
import { createStore } from 'zustand/vanilla';
import { createPreferencePolicy, type PreferenceSnapshot, type PreferencePorts } from './policy';
export function createNativePreferenceStore(...args: PreferencePorts) {
  return createPreferencePolicy(
    (initial) => {
      const store = createStore<PreferenceSnapshot>(() => initial);
      let notifying = false,
        closed = false;
      const boundary = () => {
        if (closed || notifying) throw Error('Preference publication outside idle phase');
      };
      return {
        get: store.getState,
        subscribe: (notify) => store.subscribe(notify),
        assertOperationBoundary: boundary,
        set(value) {
          boundary();
          notifying = true;
          try {
            store.setState(value, true);
          } finally {
            notifying = false;
          }
        },
        dispose() {
          boundary();
          closed = true;
        },
      };
    },
    ...args,
  );
}
