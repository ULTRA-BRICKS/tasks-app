import { test, expect } from 'bun:test';
import { resolve } from 'node:path';
import { fixedStateBackend, resolveBackendModule } from '../../scripts/fixed-state-backend.mjs';
import { verifyBackendGraph } from '../../scripts/check-backend-graph.mjs';
const root = resolve(import.meta.dir, '../..');
const path = (name) => resolve(root, name);

test('fixed builds choose exactly the requested public backend and preserve DOM markers', () => {
  for (const backend of ['baseline', 'state-lib']) {
    const source = resolveBackendModule(path('src/features/issue-edit/document.ts'), backend, root);
    expect(source).toContain(`from "./document-${backend}"`);
    expect(source).toContain(`documentBackend = "${backend}"`);
    expect(source).not.toContain('await');
    expect(source).not.toContain('import(');
  }
  expect(resolveBackendModule(path('src/pages/knowledge/model.ts'), 'baseline', root)).toContain(
    'useKnowledgeDraft, useKnowledgeCreate',
  );
  expect(
    resolveBackendModule(path('src/shared/lib/knowledge-recovery/index.ts'), 'state-lib', root),
  ).toContain('KnowledgeRecoveryProvider, useKnowledgeRecovery');
});
test('selection is build-only, validates explicit values, and leaves product lazy boundaries untouched', () => {
  expect(fixedStateBackend().apply).toBe('build');
  expect(resolveBackendModule(path('src/pages/issue-new/index.ts'), undefined, root)).toContain(
    './state-lib',
  );
  expect(() => resolveBackendModule('', 'unknown', root)).toThrow('Unsupported VITE_STATE_BACKEND');
  expect(
    resolveBackendModule(path('src/shared/ui/document/index.tsx'), 'state-lib', root),
  ).toBeNull();
  expect(
    resolveBackendModule(path('src/features/keyboard/index.ts') + '?raw', 'state-lib', root),
  ).toBeNull();
});
test('the production graph guard rejects hidden backend imports and eager rich editors', () => {
  const editor = 'src/shared/ui/document/rich-description.tsx';
  const manifest = {
    'index.html': { isEntry: true, imports: [] },
    [editor]: { isDynamicEntry: true },
  };
  expect(verifyBackendGraph(manifest).richEditorIsLazy).toBe(true);
  expect(() =>
    verifyBackendGraph({
      ...manifest,
      'src/features/keyboard/state-lib.tsx': { isDynamicEntry: true },
    }),
  ).toThrow('statically selected');
  expect(() =>
    verifyBackendGraph({ ...manifest, 'index.html': { isEntry: true, imports: [editor] } }),
  ).toThrow('must not become');
});
