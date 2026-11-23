/** A fixed backend is an eager build choice, not six asynchronous product features. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyBackendGraph(manifest) {
  const selectors =
    /src\/(?:features\/(?:issue-edit|keyboard|preferences)|pages\/(?:knowledge|issue-new)|shared\/lib\/knowledge-recovery)\//;
  const asynchronousBackends = Object.entries(manifest)
    .filter(([source, chunk]) => selectors.test(source) && chunk.isDynamicEntry)
    .map(([source]) => source);
  assert.deepEqual(
    asynchronousBackends,
    [],
    'Fixed backend modules must be statically selected at build time',
  );
  const editor = manifest['src/shared/ui/document/rich-description.tsx'];
  assert.ok(editor?.isDynamicEntry, 'The user-facing rich editor must retain its lazy boundary');
  const initial = new Set();
  function visit(name) {
    if (initial.has(name)) return;
    initial.add(name);
    for (const child of manifest[name]?.imports ?? []) visit(child);
  }
  for (const [name, chunk] of Object.entries(manifest)) if (chunk.isEntry) visit(name);
  assert.ok(
    !initial.has('src/shared/ui/document/rich-description.tsx'),
    'Rich editor must not become an eager dependency',
  );
  return {
    fixedBackendChunks: asynchronousBackends.length,
    richEditorIsLazy: true,
    initialChunks: initial.size,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const roots = process.argv.slice(2);
  if (!roots.length)
    throw new Error('Usage: bun scripts/check-backend-graph.mjs BUILD_DIR [BUILD_DIR]');
  for (const root of roots) {
    const manifest = JSON.parse(await readFile(resolve(root, '.vite/manifest.json'), 'utf8'));
    console.log(JSON.stringify({ build: root, ...verifyBackendGraph(manifest) }));
  }
}
