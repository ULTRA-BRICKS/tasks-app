/** Validate the emitted production import graph, not the spelling of a source selector. */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decode } from '@jridgewell/sourcemap-codec';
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
      `(?:keyboard|issue-new|knowledge-recovery|knowledge)/${forbidden}\\.tsx?$|issue-edit/document-${forbidden}\\.ts$|preferences/${forbidden}\\.ts$`,
    ).test(entry)
  )
    throw Error(`Alternate backend emitted: ${entry}`);
}
for (const file of readdirSync(join(root, 'assets')).filter((file) => file.endsWith('.js.map'))) {
  const map = JSON.parse(readFileSync(join(root, 'assets', file), 'utf8'));
  for (const [index, source] of map.sources.entries()) {
    if (
      new RegExp(
        `(?:keyboard|issue-new|knowledge-recovery|knowledge)/${forbidden}\\.tsx?$|issue-edit/document-${forbidden}\\.ts$|preferences/${forbidden}\\.ts$`,
      ).test(source)
    )
      throw Error(`Alternate backend source in emitted chunk: ${source}`);
    if (backend === 'state-lib' && /src\/shared\/lib\/draft-persistence\.ts$/.test(source))
      throw Error('Obsolete application recovery implementation emitted in state build');
    if (backend === 'baseline' && /state-lib\/dist\//.test(source)) {
      const mappedLines = decode(map.mappings)
        .flat()
        .filter((segment) => segment.length >= 4 && segment[1] === index)
        .map((segment) => segment[2]);
      // Source maps retain whole input files; only mapped generated ranges ship.
      const sourceBody = map.sourcesContent[index];
      const errorEnd = sourceBody.indexOf('export class NotificationError');
      const errorLines = sourceBody.slice(0, errorEnd).split('\n').length - 1;
      if (
        !source.endsWith('/core.js') ||
        errorEnd < 0 ||
        mappedLines.some((line) => line >= errorLines)
      )
        throw Error(`Runtime graph emitted in native renderer/shared protocol control: ${source}`);
    }
    if (new RegExp(`knowledge/model-${forbidden}\\.ts$`).test(source))
      throw Error('Native Knowledge mutation engine emitted in state graph');
  }
}
console.log(JSON.stringify({ backend, passed: true, entries: sources }));
