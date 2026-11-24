/** Native Zustand preference hook entry with the common persistence policy. */
import { createNativePreferenceStore } from './native';
import { createPreferenceHooks } from './react';
export const { usePreferences, usePreferencePersistence } = createPreferenceHooks(
  createNativePreferenceStore,
);
