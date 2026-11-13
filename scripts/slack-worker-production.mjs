import { setTimeout as sleep } from 'node:timers/promises';
import { createDatabase } from '../packages/db/index.mjs';
import { productionEnvironment } from '../packages/server/production-runtime.mjs';
import { runGithubInboxOnly } from '../packages/server/modules/integrations/service.mjs';
import { runSlackWorkerTick } from '../packages/server/modules/integrations/slack-delivery.mjs';

const env = productionEnvironment(process.env);
const db = await createDatabase({ url: env.DATABASE_URL, production: true });
const abort = new AbortController();
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    stopping = true;
    abort.abort();
  });
// One failing stage must not starve the other.
async function stage(run) {
  try {
    await run();
  } catch (error) {
    const code =
      typeof error.code === 'string' && /^[A-Z_]{1,60}$/.test(error.code)
        ? error.code
        : 'SLACK_WORKER_TICK_FAILED';
    console.error(JSON.stringify({ code }));
  }
}
try {
  while (!stopping) {
    await stage(async () => {
      const result = await runSlackWorkerTick(db, env, { limit: 5, deadline: Date.now() + 15000 });
      if (result.status === 'not_ready') console.error(JSON.stringify({ code: result.code }));
    });
    if (!stopping)
      await stage(() => runGithubInboxOnly(db, env, { limit: 5, deadline: Date.now() + 15000 }));
    if (!stopping) await sleep(2000, undefined, { signal: abort.signal }).catch(() => {});
  }
} finally {
  await db.close();
}
