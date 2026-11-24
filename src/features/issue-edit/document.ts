export const documentBackend = 'state-lib';
export { useInlineDocument } from './document-state-lib';
if (typeof document !== 'undefined') document.documentElement.dataset.documentBackend = documentBackend;
