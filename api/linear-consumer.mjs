import { handleCallback } from '@vercel/queue';
import { createDatabase } from '../packages/db/index.mjs';
import { processLinearMessage } from '../packages/server/modules/linear-live/dispatch.mjs';
import {
  trackSlackTransactions,
  withSlackRequest,
} from '../packages/server/modules/integrations/slack-wake.mjs';
import { dispatchSlackNotifications } from '../packages/server/modules/integrations/slack-delivery.mjs';
import { uuid } from '../packages/imports/linear-source.mjs';
// Publish only jobs committed during this callback, including when later work fails.
export async function processLinearWithSlackWake(db, env, message, options = {}) {
  const tracked = trackSlackTransactions(db);
  return withSlackRequest(async (scope, nested) => {
    try {
      return await processLinearMessage(tracked, env, message, options);
    } finally {
      if (!nested && scope.jobs.size) {
        // A failed wake must not fail a finished Linear job or mask its error; the daily recovery
        // cron publishes the still-pending Slack rows.
        await dispatchSlackNotifications(tracked, env, {
          send: options.slackQueueSend,
          clock: options.clock,
          deadline: options.slackDeadline ?? options.deadline,
          jobIds: [...scope.jobs],
        }).catch(() => {
          console.error({ code: 'SLACK_QUEUE_UNAVAILABLE' });
        });
      }
    }
  });
}
let database;
export default {
  fetch: handleCallback(
    async (message) => {
      if (!uuid(message?.jobId) || !uuid(message?.generation))
        throw Error('Invalid queue identity');
      database ??= await createDatabase({ url: process.env.DATABASE_URL, production: true });
      const started = Date.now();
      await processLinearWithSlackWake(database, process.env, message, {
        deadline: started + 45000,
        slackDeadline: started + 55000,
      });
    },
    {
      visibilityTimeoutSeconds: 90,
      retry: (_error, metadata) => ({
        afterSeconds: Math.min(300, Math.max(15, 2 ** Math.min(metadata.deliveryCount, 6) * 5)),
      }),
    },
  ),
};
