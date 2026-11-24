export const preferenceBackend = 'state-lib';
export { usePreferences, usePreferencePersistence } from './state-lib';
if (typeof document !== 'undefined') document.documentElement.dataset.preferenceBackend=preferenceBackend;
