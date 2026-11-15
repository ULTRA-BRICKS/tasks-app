/** Restores proven original private attachments through the normal server-operator model. */
import { readFile, stat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createDatabase } from '../packages/db/index.mjs';
import { AppError } from '../packages/server/core/errors.mjs';
import { createStorage, MAX_UPLOAD } from '../packages/server/modules/attachments/service.mjs';
import { restoreOriginAssets } from '../packages/server/modules/linear-origin/assets.mjs';
import { originOperatorArguments, loadOriginOperatorInput } from './maintain-linear-origin.mjs';

async function originalFile(path) {
  if (!isAbsolute(path ?? '')) throw Error('Recovered files require absolute paths');
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_UPLOAD)
    throw Error('Recovered file is not a bounded regular file');
  return readFile(path);
}
export async function runOriginAssetRestoration(
  args,
  {
    env = process.env,
    openDatabase = createDatabase,
    readInput = (path) => readFile(path, 'utf8'),
    loadFile = originalFile,
    storageFactory = createStorage,
  } = {},
) {
  const options = originOperatorArguments(args, env);
  const envelope = await loadOriginOperatorInput(options.inputFile, readInput);
  const { local_files: paths, ...input } = envelope;
  if (
    !paths ||
    !input.files ||
    Object.keys(paths).length !== input.files.length ||
    input.files.some((file) => !isAbsolute(paths[file.id] ?? ''))
  )
    throw Error('Provide one absolute recovered file path for each manifest asset UUID');
  if (options.plan) input.plan_hash = options.plan;
  let db;
  try {
    db = await openDatabase({ url: options.url, production: true });
    const member = await db.transaction(
      (tx) =>
        tx.one(
          'SELECT u.id,u.email,u.name,m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? AND m.user_id=?',
          [options.workspace, options.actor],
        ),
      { readOnly: true },
    );
    if (!member)
      throw new AppError(
        403,
        'FORBIDDEN',
        'Operator actor has no membership in the selected workspace',
      );
    return await restoreOriginAssets({
      db,
      storage: storageFactory(env),
      env,
      input,
      actor: {
        ...member,
        workspace_id: options.workspace,
        scopes: ['read', 'write', 'admin'],
        auth_type: 'server-operator',
      },
      loadBytes: (id) => loadFile(paths[id]),
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw Error(
      'Asset restoration has no confirmed result; preserve the plan and inspect its receipt before retrying',
    );
  } finally {
    await db?.close();
  }
}
async function main() {
  const path =
    '/tmp/tasks-origin-assets-' +
    new Date().toISOString().replace(/[:.]/g, '-') +
    '-' +
    process.pid +
    '.log';
  const log = await open(path, 'wx', 0o600);
  process.stderr.write('Log: ' + path + '\n');
  try {
    await log.write(JSON.stringify({ at: new Date().toISOString(), stage: 'start' }) + '\n');
    const result = await runOriginAssetRestoration(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    await log.write(
      JSON.stringify({
        at: new Date().toISOString(),
        stage: 'complete',
        planHash: result.plan_hash,
        applied: result.applied,
        files: result.files.length,
      }) + '\n',
    );
  } catch (error) {
    await log.write(
      JSON.stringify({
        at: new Date().toISOString(),
        stage: 'failed',
        code: error.code ?? 'OPERATOR_ERROR',
      }) + '\n',
    );
    process.stderr.write(
      (error instanceof AppError ? error.code + ': ' + error.message : error.message) + '\n',
    );
    process.exitCode = 1;
  } finally {
    await log.close();
    process.stderr.write('Log: ' + path + '\n');
  }
}
if (import.meta.main) await main();
