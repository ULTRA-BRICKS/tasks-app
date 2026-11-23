/** Build and verify the exact unpublished core/toolkit pair from an explicit source checkout. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [sourceArg, outputArg] = process.argv.slice(2);
if (!sourceArg || !outputArg)
  throw Error('Usage: bun scripts/sync-state-toolkit.mjs SOURCE_CHECKOUT NEW_OUTPUT_DIRECTORY');
const source = resolve(sourceArg);
const output = resolve(outputArg);
if (existsSync(output)) throw Error('Output must be new; existing artifacts are never overwritten');
for (const input of [source, app]) {
  const offset = relative(realpathSync(input), realpathSync(dirname(output)));
  if (offset === '' || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`)))
    throw Error('Output must be outside source and consumer checkouts');
}
const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
if (base !== '7fbba5c10e04e47a39a2a6cbbff314596ba5af29')
  throw Error('Unexpected source base; review provenance before updating this pin');
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const coreRoot = join(source, 'packages/state-lib/runtime');
const toolkitRoot = join(source, 'packages/state-lib/toolkit');
const core = read(join(coreRoot, 'package.json'));
const toolkit = read(join(toolkitRoot, 'package.json'));
if (
  core.version !== '0.1.0-pilot.3' ||
  toolkit.version !== '0.0.0-pilot.4' ||
  toolkit.peerDependencies[core.name] !== core.version
)
  throw Error('Unexpected source versions or incompatible peer');
mkdirSync(output, { recursive: true });
execFileSync(
  process.execPath,
  [join(coreRoot, 'tools/export-pilot.mjs'), join(output, 'state-lib')],
  { stdio: 'inherit' },
);
const { exportPackage } = await import(
  pathToFileURL(join(toolkitRoot, 'tools/export-package.mjs')).href
);
exportPackage({ dest: join(output, 'state-toolkit') });
for (const [directory, sourceRoot, expected] of [
  ['state-lib', coreRoot, core],
  ['state-toolkit', toolkitRoot, toolkit],
]) {
  const artifact = join(output, directory);
  const provenance = read(join(artifact, 'PROVENANCE.json'));
  const manifest = read(join(artifact, 'package.json'));
  if (
    manifest.name !== expected.name ||
    manifest.version !== expected.version ||
    provenance.sourceBase !== base ||
    provenance.package !== expected.name ||
    provenance.version !== expected.version
  )
    throw Error('Artifact identity/provenance mismatch');
  for (const [file, expectedHash] of Object.entries(provenance.sourceFiles)) {
    if (hash(join(sourceRoot, file)) !== expectedHash)
      throw Error(`Source provenance mismatch: ${file}`);
  }
  for (const [file, expectedHash] of Object.entries(provenance.builtFiles)) {
    if (hash(join(artifact, file)) !== expectedHash)
      throw Error(`Artifact provenance mismatch: ${file}`);
  }
  const destination = join(app, 'packages', directory);
  if (existsSync(destination) && read(join(destination, 'package.json')).name !== expected.name)
    throw Error(`Refusing unrelated package destination: ${directory}`);
}
// Both artifacts validate before either installed package is replaced.
for (const directory of ['state-lib', 'state-toolkit']) {
  const destination = join(app, 'packages', directory);
  rmSync(destination, { recursive: true, force: true });
  cpSync(join(output, directory), destination, { recursive: true });
}
console.info(
  'Installed verified core/toolkit pair; run bun install and the full application check.',
);
