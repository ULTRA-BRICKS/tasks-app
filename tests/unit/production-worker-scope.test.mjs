import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const worker = root + 'scripts/worker-production.mjs';

async function runWorkerProcess(scope, entry = worker) {
  const code = `
    import { mock } from 'bun:test';
    const mark = (name) => console.log('queue:' + name);
    const overrides = [
      [${JSON.stringify(root + 'packages/db/index.mjs')}, {
        createDatabase: async () => {
          console.log('database:opened');
          return { close: async () => {} };
        },
      }],
      [${JSON.stringify(root + 'packages/server/readiness.mjs')}, {
        inspectReadiness: async () => ({ status: 'ready' }),
      }],
      [${JSON.stringify(root + 'packages/server/modules/linear-live/postgres-worker.mjs')}, {
        scheduleDailyReconciliation: async () => mark('linear-schedule'),
        runPostgresLinearTick: async () => {
          mark('linear-tick');
          return { processed: 1, failed: 0 };
        },
      }],
      [${JSON.stringify(root + 'packages/server/modules/integrations/service.mjs')}, {
        runWorker: async () => mark('integrations'),
      }],
      [${JSON.stringify(root + 'packages/server/modules/email/service.mjs')}, {
        deliverAccountEmails: async () => mark('email'),
      }],
      ['node:timers/promises', {
        setTimeout: async () => { process.emit('SIGTERM'); },
      }],
    ];
    for (const [path, replacement] of overrides) {
      const original = await import(path);
      mock.module(path, () => ({ ...original, ...replacement }));
    }
    await import(${JSON.stringify(entry)});
  `;
  const child = Bun.spawn([process.execPath, '-e', code], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '',
      APP_URL: 'https://tasks.example.test',
      DATABASE_URL: 'postgresql://unused/test',
      AUTH_SECRET: 'synthetic-worker-scope-secret-only-0000',
      TASKS_DEPLOYMENT_ID: 'worker-scope-test',
      LINEAR_SYNC_WORKSPACE_ID: 'bd982a94-e4ee-44af-8256-68eec3eb8a59',
      ...(scope === undefined ? {} : { TASKS_WORKER_SCOPE: scope }),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return {
    exitCode,
    stdout,
    stderr,
    queues: stdout.split('\n').filter((line) => line.startsWith('queue:')),
  };
}

test('Linear-only production worker never invokes integration or email delivery', async () => {
  const result = await runWorkerProcess('linear');
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('{"event":"tasks-worker-started","scope":"linear"}');
  expect(result.queues).toEqual(['queue:linear-schedule', 'queue:linear-tick']);
});

test('default production worker retains all existing queue families', async () => {
  const result = await runWorkerProcess();
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('{"event":"tasks-worker-started","scope":"all"}');
  expect(result.queues).toEqual([
    'queue:linear-schedule',
    'queue:linear-tick',
    'queue:integrations',
    'queue:email',
  ]);
});

test('unknown production worker scope fails before opening the database', async () => {
  const result = await runWorkerProcess('linearr');
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain('TASKS_WORKER_SCOPE');
  expect(result.stdout).not.toContain('database:opened');
  expect(result.queues).toEqual([]);
});

test('legacy batch worker rejects Linear-only scope before opening a database', async () => {
  const result = await runWorkerProcess('linear', root + 'scripts/worker.mjs');
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain('Batch worker');
  expect(result.stdout).not.toContain('database:opened');
  expect(result.queues).toEqual([]);
});

test('web production configuration does not validate worker-only scope', async () => {
  const { productionEnvironment } = await import('../../packages/server/production-runtime.mjs');
  expect(() =>
    productionEnvironment({
      APP_URL: 'https://tasks.example.test',
      DATABASE_URL: 'postgresql://unused/test',
      AUTH_SECRET: 'synthetic-worker-scope-secret-only-0000',
      TASKS_DEPLOYMENT_ID: 'scope-regression',
      TASKS_WORKER_SCOPE: 'worker-only-typo',
    }),
  ).not.toThrow();
});
