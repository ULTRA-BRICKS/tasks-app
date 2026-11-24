/** Validate the emitted production import graph, not the spelling of a source selector. */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
const [directory, backend] = process.argv.slice(2);
if (!directory || !['baseline', 'state-lib'].includes(backend))
  throw Error('Usage: bun scripts/check-state-build.mjs BUILD_DIRECTORY baseline|state-lib');
const root = resolve(directory),
  manifest = JSON.parse(readFileSync(join(root, '.vite/manifest.json'), 'utf8'));
const forbidden = backend === 'baseline' ? 'state-lib' : 'baseline';
const sources = Object.keys(manifest);
for (const entry of sources) {
  if (
    new RegExp(
      `(?:keyboard|issue-new|knowledge-recovery)/${forbidden}\\.tsx?$|issue-edit/document-${forbidden}\\.ts$|preferences/${forbidden}\\.ts$`,
    ).test(entry)
  )
    throw Error(`Alternate backend emitted: ${entry}`);
}
for (const file of readdirSync(join(root, 'assets')).filter((file) => file.endsWith('.js.map'))) {
  const map = JSON.parse(readFileSync(join(root, 'assets', file), 'utf8'));
  for (const source of map.sources) {
    if (
      new RegExp(
        `(?:keyboard|issue-new|knowledge-recovery)/${forbidden}\\.tsx?$|issue-edit/document-${forbidden}\\.ts$|preferences/${forbidden}\\.ts$`,
      ).test(source)
    )
      throw Error(`Alternate backend source in emitted chunk: ${source}`);
    if (backend === 'state-lib' && /src\/shared\/lib\/draft-persistence\.ts$/.test(source))
      throw Error('Obsolete application recovery implementation emitted in state build');
    if (backend === 'baseline' && /packages\/state-(?:lib|toolkit)\/dist\//.test(source))
      throw Error('State-only library emitted in baseline graph');
  }
}
console.log(JSON.stringify({ backend, passed: true, entries: sources }));
