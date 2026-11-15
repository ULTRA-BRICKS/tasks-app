/** Native server-operator origin repair. Uses the established membership-checked
 * PostgreSQL maintenance contract; it never issues tokens or weakens HTTP auth.
 */
import { readFile, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createDatabase } from '../packages/db/index.mjs';
import { AppError } from '../packages/server/core/errors.mjs';
import { uuid } from '../packages/imports/linear-source.mjs';
import { originMaintenance } from '../packages/server/modules/linear-origin/service.mjs';

function argumentsFor(args, env) {
  const values = new Map(),
    allowed = new Set(['--postgres-env', '--workspace', '--actor', '--input', '--apply-plan']);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i],
      value = args[i + 1];
    if (!allowed.has(flag) || !value || value.startsWith('--') || values.has(flag))
      throw Error('Provide distinct named origin-maintenance arguments');
    values.set(flag, value);
  }
  const variable = values.get('--postgres-env'),
    workspace = values.get('--workspace'),
    actor = values.get('--actor'),
    inputFile = values.get('--input'),
    plan = values.get('--apply-plan');
  if (
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable ?? '') ||
    !uuid(workspace) ||
    !uuid(actor) ||
    !isAbsolute(inputFile ?? '') ||
    (plan && !/^[a-f0-9]{64}$/.test(plan))
  )
    throw Error(
      'Usage: bun scripts/maintain-linear-origin.mjs --postgres-env VARIABLE --workspace UUID --actor UUID --input /absolute/request.json [--apply-plan HASH]',
    );
  const url = env[variable];
  try {
    if (!['postgres:', 'postgresql:'].includes(new URL(url).protocol)) throw Error();
  } catch {
    throw Error('Named PostgreSQL environment variable must contain a database URL');
  }
  return { workspace, actor, inputFile, plan, url };
}
async function loadInput(path, readInput) {
  const data = await readInput(path);
  if (Buffer.byteLength(data) > 1024 * 1024)
    throw Error('Origin-maintenance request exceeds one megabyte');
  const input = JSON.parse(data);
  if (Object.hasOwn(input, 'plan_hash'))
    throw Error('Apply requires the explicit --apply-plan argument');
  return input;
}
export async function runOriginMaintenance(
  args,
  {
    env = process.env,
    openDatabase = createDatabase,
    readInput = (path) => readFile(path, 'utf8'),
  } = {},
) {
  const options = argumentsFor(args, env),
    input = await loadInput(options.inputFile, readInput);
  if (options.plan) input.plan_hash = options.plan;
  let db;
  try {
    db = await openDatabase({ url: options.url, production: true });
    return await db.transaction(
      async (tx) => {
        if (options.plan && tx.dialect === 'postgres')
          await tx.exec('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        const member = await tx.one(
          'SELECT u.id,u.email,u.name,m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? AND m.user_id=?',
          [options.workspace, options.actor],
        );
        if (!member)
          throw new AppError(
            403,
            'FORBIDDEN',
            'Operator actor has no membership in the selected workspace',
          );
        return originMaintenance(
          tx,
          {
            ...member,
            workspace_id: options.workspace,
            scopes: ['read', 'write', 'admin'],
            auth_type: 'server-operator',
          },
          input,
          env,
        );
      },
      { readOnly: !options.plan },
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Database driver messages can contain connection credentials or query data.
    throw Error(
      'Origin maintenance has no confirmed result; inspect access and reconcile the recorded plan before retrying',
    );
  } finally {
    await db?.close();
  }
}
async function main() {
  const path =
    '/tmp/tasks-origin-maintenance-' +
    new Date().toISOString().replace(/[:.]/g, '-') +
    '-' +
    process.pid +
    '.log';
  const log = await open(path, 'wx', 0o600);
  process.stderr.write('Log: ' + path + '\n');
  try {
    await log.write(JSON.stringify({ at: new Date().toISOString(), stage: 'start' }) + '\n');
    const result = await runOriginMaintenance(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    await log.write(
      JSON.stringify({
        at: new Date().toISOString(),
        stage: 'complete',
        planHash: result.plan_hash,
        applied: result.applied,
        recordsChecked: result.recordsChecked,
        recordsChanged: result.recordsChanged,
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

export { argumentsFor as originOperatorArguments, loadInput as loadOriginOperatorInput };
