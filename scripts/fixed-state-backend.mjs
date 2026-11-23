/** Statically link the already chosen backend; leave actual product lazy imports alone. */
import { resolve } from 'node:path';

/** @type {Array<[string, string, string, string[], string?]>} */
const boundaries = [
  [
    'src/features/issue-edit/document.ts',
    './document-baseline',
    './document-state-lib',
    ['useInlineDocument'],
    'documentBackend',
  ],
  [
    'src/features/preferences/index.ts',
    './baseline-entry',
    './state-lib',
    ['usePreferences', 'usePreferencePersistence'],
    'preferenceBackend',
  ],
  ['src/features/keyboard/index.ts', './baseline', './state-lib', ['WorkspaceKeyboard']],
  ['src/pages/issue-new/index.ts', './baseline', './state-lib', ['NewIssuePage']],
  [
    'src/pages/knowledge/model.ts',
    './model-baseline',
    './model-state-lib',
    ['useKnowledgeDraft', 'useKnowledgeCreate'],
  ],
  [
    'src/shared/lib/knowledge-recovery/index.ts',
    './baseline',
    './state-lib',
    ['KnowledgeRecoveryProvider', 'useKnowledgeRecovery'],
  ],
];

/** @param {string} id @param {string | undefined} backend @param {string} root */
export function resolveBackendModule(id, backend, root) {
  const selected = backend === undefined || backend === '' ? 'state-lib' : backend;
  if (!['baseline', 'state-lib'].includes(selected))
    throw new Error(`Unsupported VITE_STATE_BACKEND: ${JSON.stringify(backend)}`);
  const boundary = boundaries.find(
    ([file]) => resolve(root, file).replaceAll('\\', '/') === id.replaceAll('\\', '/'),
  );
  if (!boundary) return null;
  const [, native, state, names, marker] = boundary;
  const target = selected === 'baseline' ? native : state;
  const code = [`export { ${names.join(', ')} } from ${JSON.stringify(target)};`];
  if (marker) {
    code.push(`export const ${marker} = ${JSON.stringify(selected)};`);
    code.push(
      `if (typeof document !== 'undefined') document.documentElement.dataset.${marker} = ${marker};`,
    );
  }
  return code.join('\n') + '\n';
}

/** @returns {import('vite').Plugin} */
export function fixedStateBackend() {
  let root;
  let backend;
  return {
    name: 'tasks-fixed-state-backend',
    apply: 'build',
    enforce: 'pre',
    configResolved(config) {
      root = config.root;
      backend = config.env.VITE_STATE_BACKEND;
      // Fail a misspelled production selection before any application artifact is emitted.
      resolveBackendModule('', backend, root);
    },
    load(id) {
      return resolveBackendModule(id, backend, root);
    },
  };
}
