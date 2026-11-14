import { createRequire } from 'node:module';
import { openSync, appendFileSync, closeSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createOriginTransformer } from '../../../packages/server/modules/linear-origin/transform.mjs';
const require = createRequire(new URL('../ast-tools/package.json', import.meta.url));
const Y = require('yjs');
const { yDocToProsemirrorJSON } = require('y-prosemirror');
function decode(state) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(state, 'base64'));
  if (!doc.share.has('prosemirror')) throw Error('Missing ProseMirror document');
  return yDocToProsemirrorJSON(doc, 'prosemirror');
}
function openLog() {
  const directory = resolve(process.env.TASKS_ORIGIN_LOG_DIR ?? '/tmp');
  if (directory !== '/tmp' && !directory.startsWith('/tmp/'))
    throw Error('Operator logs must stay under /tmp');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(
    directory,
    'tasks-origin-rich-' +
      new Date().toISOString().replace(/[:.]/g, '-') +
      '-' +
      process.pid +
      '.log',
  );
  const descriptor = openSync(path, 'wx', 0o600);
  return {
    path,
    descriptor,
    write: (stage, details = {}) =>
      appendFileSync(
        descriptor,
        JSON.stringify({ at: new Date().toISOString(), stage, ...details }) + '\n',
      ),
  };
}
async function run(input) {
  const action = input.action ?? 'transform';
  if (!['decode', 'verify', 'urls', 'transform'].includes(action))
    throw Error('Unknown rich origin action');
  const transformer = createOriginTransformer(input);
  if (action === 'decode') return transformer.summarizeAst(decode(input.state));
  if (action === 'verify') return transformer.verifyAst(decode(input.state), input.expectedAst);
  if (action === 'urls') {
    const count = { urls: 0, records: 0 };
    return {
      text: transformer.rewriteUrls(input.text, input.urls, input.records ?? {}, count),
      count,
    };
  }
  const payload = { ...input };
  if (input.state) payload.ast = decode(input.state);
  return transformer.transform(payload);
}
async function main() {
  let log;
  try {
    log = openLog();
    process.stderr.write('LOG ' + log.path + '\n');
    log.write('start');
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const input = JSON.parse(raw);
    const result = await run(input);
    log.write('complete', {
      action: input.action ?? 'transform',
      notices: result.noticeCount ?? 0,
      images: result.imageCount ?? 0,
    });
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    log?.write('failed', { errorType: error.name });
    const code =
      typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
        ? error.code
        : 'ORIGIN_RICH_REJECTED';
    process.stdout.write(JSON.stringify({ error: 'Origin rich operation rejected', code }));
    process.exitCode = 1;
  } finally {
    if (log) {
      closeSync(log.descriptor);
      process.stderr.write('LOG ' + log.path + '\n');
    }
  }
}
await main();
