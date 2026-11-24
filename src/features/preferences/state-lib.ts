/** Runtime-backed preference hook entry. */
import { createPreferenceStore } from './model';
import { createPreferenceHooks } from './react';
export const { usePreferences, usePreferencePersistence } =
  createPreferenceHooks(createPreferenceStore);
