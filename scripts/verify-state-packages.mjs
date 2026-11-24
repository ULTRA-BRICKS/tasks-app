/** Verify the owned generated package pair before offline consumer installation.
 * Committed exports are checked against provenance; this never builds or edits dist. */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const packages = ['state-lib', 'state-toolkit'].map((name) => {
  const directory = resolve(root, 'packages', name);
  const manifest = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
  const provenance = JSON.parse(readFileSync(resolve(directory, 'PROVENANCE.json'), 'utf8'));
  if (manifest.name !== provenance.package || manifest.version !== provenance.version)
    throw Error(`Package identity differs from provenance: ${name}`);
  const files = Object.entries(provenance.builtFiles);
  if (!files.length) throw Error(`Missing built-file inventory: ${name}`);
  for (const [path, expected] of files) {
    const actual = createHash('sha256')
      .update(readFileSync(resolve(directory, path)))
      .digest('hex');
    if (actual !== expected) throw Error(`Generated file differs from provenance: ${name}/${path}`);
  }
  for (const entry of Object.values(manifest.exports)) {
    for (const path of Object.values(entry)) {
      if (!existsSync(resolve(directory, path))) throw Error(`Missing export: ${name}/${path}`);
    }
  }
  return {
    name: manifest.name,
    version: manifest.version,
    sourceBase: provenance.sourceBase,
    files: files.length,
    peer: manifest.peerDependencies,
  };
});
const [core, toolkit] = packages;
if (toolkit.peer[core.name] !== core.version)
  throw Error('Generated core/toolkit peer versions differ');
console.log(JSON.stringify({ verified: true, packages }, null, 2));
