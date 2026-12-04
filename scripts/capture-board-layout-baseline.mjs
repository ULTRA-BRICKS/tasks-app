import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appSource = '88595078fefa8416a86c29200ddcb41e7a7c88cf';
const harnessSource = 'f7ec72c6990b692470131a79895a6c27e246ce68';
const [baselineArg, candidateArg] = process.argv.slice(2);
if (!baselineArg || !candidateArg)
  throw new Error('Expected baseline and candidate checkout paths');
const baseline = resolve(baselineArg),
  candidate = resolve(candidateArg);
const workflow = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const revision = (cwd) =>
  execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (revision(baseline) !== appSource || revision(candidate) !== harnessSource)
  throw new Error('Baseline application or harness revision differs from the pinned source');
const source = await readFile(resolve(candidate, 'tests/e2e/board-scrolling.spec.ts'), 'utf8');
const start = source.indexOf('async function boardPage(');
const end = source.indexOf('// Cross-engine gesture dispatch', start);
if (start < 0 || end < start) throw new Error('Reviewed board fixture boundaries were not found');
const fixture = source.slice(start, end);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const provenance = {
  appSource,
  harnessSource,
  workflowSource: revision(workflow),
  harnessFileSha256: sha256(source),
  fixtureSha256: sha256(fixture),
  phase: 'before',
  input: 'no gesture',
  scope:
    'Actual pre-change layout at rest; no old gesture or physical iPhone bounce reproduction claim',
};
const spec = `import { test, expect, type Page } from '@playwright/test';
import { login } from './session-fixture';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

test.use({ viewport: { width: 393, height: 740 }, hasTouch: true });
const provenance = ${JSON.stringify(provenance, null, 2)};
${fixture}
test.afterEach(async ({ page }, info) => {
  const bytes = await readFile(info.outputPath('board-layout-before.png')).catch(() => null);
  await writeFile(info.outputPath('board-layout-before-provenance.json'), JSON.stringify({
    ...provenance, status: info.status, browser: info.project.name, viewport: page.viewportSize(),
    actualAppSource: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    imageSha256: bytes ? createHash('sha256').update(bytes).digest('hex') : null,
  }, null, 2));
});
test('pre-change board layout context only', async ({ page, browserName }, info) => {
  expect(browserName).toBe('webkit');
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(provenance.appSource);
  await boardPage(page);
  await page.screenshot({ path: info.outputPath('board-layout-before.png') });
});
`;
await writeFile(resolve(baseline, 'tests/e2e/board-layout-baseline.spec.ts'), spec, { flag: 'wx' });
console.log(JSON.stringify(provenance, null, 2));
