import { setTimeout as sleep } from 'node:timers/promises';
import { createDatabase } from '../packages/db/index.mjs';
import { productionEnvironment } from '../packages/server/production-runtime.mjs';
import { runWorker } from '../packages/server/modules/integrations/service.mjs';
import { deliverAccountEmails } from '../packages/server/modules/email/service.mjs';
import { inspectReadiness } from '../packages/server/readiness.mjs';

if (process.env.TASKS_WORKER_SCOPE !== undefined)
  throw new Error(
    'TASKS_WORKER_SCOPE is retired; stop the worker and review pending integration jobs and account email before removing it',
  );

const env = productionEnvironment(process.env);
const db = await createDatabase({ url: env.DATABASE_URL, production: true });
const abort = new AbortController();
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    stopping = true;
    abort.abort();
  });
console.log(JSON.stringify({ event: 'tasks-worker-started' }));
try {
  while (!stopping) {
    const stage = async (run) => {
      try {
        return await run();
      } catch (error) {
        const code =
          typeof error.code === 'string' && /^[A-Z_]{1,60}$/.test(error.code)
            ? error.code
            : 'WORKER_TICK_FAILED';
        console.error(JSON.stringify({ code }));
        return undefined;
      }
    };
    const ready = await stage(() => inspectReadiness(db));
    if (ready?.status === 'ready') {
      if (!stopping) await stage(() => runWorker(db, env, { limit: 5, waitForPacing: false }));
      if (!stopping) await stage(() => deliverAccountEmails(db, env, { limit: 5 }));
    } else if (ready) console.error(JSON.stringify({ code: 'DATABASE_NOT_READY' }));
    if (!stopping) await sleep(2000, undefined, { signal: abort.signal }).catch(() => {});
  }
} finally {
  await db.close();
}
