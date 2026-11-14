#!/usr/bin/env bun
import { runSelectedImport } from './lib/selected-linear-import.mjs';
import { insist, OperatorError } from './lib/selected-import-common.mjs';
import { mkdtemp, chmod, appendFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function parseArgs(args) {
  const names = new Map([
    ['--app-root', 'appRoot'],
    ['--postgres-env', 'postgresEnv'],
    ['--source-file', 'sourceFile'],
    ['--source-sha256', 'sourceSha256'],
    ['--selection-file', 'selectionFile'],
    ['--apply-plan', 'applyPlan'],
  ]);
  const result = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = names.get(args[index]);
    const value = args[index + 1];
    insist(
      name && value && !value.startsWith('--') && !Object.hasOwn(result, name),
      'Provide distinct named arguments and explicit values',
    );
    result[name] = value;
  }
  for (const required of ['appRoot', 'postgresEnv', 'sourceFile', 'sourceSha256', 'selectionFile'])
    insist(result[required], 'Missing required operator argument: ' + required);
  return result;
}

export async function recordCompletion(receipt, log, append = appendFile) {
  try {
    await append(
      log,
      JSON.stringify({ event: 'completed', at: new Date().toISOString(), receipt }) + '\n',
    );
    return receipt;
  } catch {
    return {
      ...receipt,
      warnings: [
        ...(receipt.warnings ?? []),
        {
          code: 'COMPLETION_LOG_UNCONFIRMED',
          message:
            'The confirmed transaction receipt is retained in output; preserve it and inspect logging without replaying the operation',
        },
      ],
    };
  }
}

async function reportFailure(log, error) {
  const message =
    error instanceof OperatorError
      ? error.message
      : 'Selected import was not confirmed; inspect packet paths, published package and service access';
  const record = {
    event: 'failed',
    at: new Date().toISOString(),
    message,
    code: error instanceof OperatorError ? error.code : undefined,
    retryAfterSeconds: error instanceof OperatorError ? error.retryAfterSeconds : undefined,
  };
  try {
    await appendFile(log, JSON.stringify(record) + '\n');
  } catch {
    console.error(
      new Date().toISOString() + ' Failure log could not be extended; retain this output.',
    );
  }
  console.error(new Date().toISOString() + ' ' + message);
  if (record.retryAfterSeconds !== undefined)
    console.error(
      'Retry no earlier than ' + record.retryAfterSeconds + ' seconds from this refusal.',
    );
  if (record.code) console.error('Error code: ' + record.code);
  process.exitCode = 1;
}

async function main() {
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '');
  const directory = await mkdtemp(join(tmpdir(), 'ub132-selected-import-' + stamp + '-'));
  await chmod(directory, 0o700);
  const log = join(directory, 'execution.log');
  await writeFile(log, JSON.stringify({ event: 'started', at: new Date().toISOString() }) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  console.error(new Date().toISOString() + ' Operator log: ' + log);
  let receipt;
  try {
    receipt = await runSelectedImport(parseArgs(process.argv.slice(2)));
  } catch (error) {
    await reportFailure(log, error);
    return;
  }
  const completed = await recordCompletion(receipt, log);
  for (const warning of completed.warnings ?? [])
    console.error(new Date().toISOString() + ' ' + warning.code + ': ' + warning.message);
  console.log(JSON.stringify({ ...completed, log }, null, 2));
}

if (import.meta.main) await main();
