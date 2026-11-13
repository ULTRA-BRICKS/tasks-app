import { json, rawBody, body } from '../http.mjs';
import { slackActivationStatus } from '../modules/integrations/slack-notifications.mjs';
import { recoverSlackNotifications } from '../modules/integrations/slack-delivery.mjs';
import { deliverAccountEmails } from '../modules/email/service.mjs';
import { assert, requirePermission } from '../core/errors.mjs';
import { id, now, constantEqual } from '../core/crypto.mjs';
import { schemas } from '../../contracts/schemas.mjs';
import { listModules, assertModule } from '../core/modules.mjs';
import {
  slackProfilesConfigured,
  slackProfileSyncStatus,
  syncSlackProfiles,
} from '../modules/integrations/slack-profiles.mjs';
import * as tickets from '../modules/tickets/service.mjs';
import * as integrations from '../modules/integrations/service.mjs';

async function cronSlackNotifications({
  bearer,
  db,
  env,
  slackFetch,
  slackDeliveryClock,
  slackDeliverySleep,
  slackQueueSend,
}) {
  assert(
    env.CRON_SECRET && constantEqual(bearer ?? '', env.CRON_SECRET),
    401,
    'UNAUTHORIZED',
    'Cron authorization required',
  );
  return json(
    await recoverSlackNotifications(db, env, {
      deadline: slackDeliveryClock() + 40000,
      fetcher: slackFetch,
      clock: slackDeliveryClock,
      sleep: slackDeliverySleep,
      send: slackQueueSend,
    }),
  );
}
async function integrationStatus({ run, env }) {
  return json(
    await run(true, async (tx, a) => {
      requirePermission(a, 'admin');
      const configs = await listModules(tx, a.workspace_id);
      return {
        github: {
          configured: Boolean(
            env.INTEGRATIONS_WORKSPACE_ID === a.workspace_id &&
            integrations.configuredGitHubRepositories(env) &&
            integrations.configuredGitHubDeliveryMode(env) &&
            env.GITHUB_WEBHOOK_SECRET,
          ),
          outbound_configured: Boolean(env.GITHUB_TOKEN),
          repository: env.GITHUB_REPOSITORY || null,
          repositories: integrations.configuredGitHubRepositories(env),
          delivery_mode: integrations.configuredGitHubDeliveryMode(env),
          config: configs.find((m) => m.id === 'github')?.config,
        },
        slack: {
          configured: Boolean(
            env.INTEGRATIONS_WORKSPACE_ID === a.workspace_id &&
            env.SLACK_SIGNING_SECRET &&
            env.SLACK_TEAM_ID &&
            env.SLACK_CHANNEL_ID,
          ),
          outbound_configured: Boolean(env.SLACK_BOT_TOKEN),
          profiles_configured: slackProfilesConfigured(env, a.workspace_id),
          notifications: await slackActivationStatus(tx, a.workspace_id, env),
          profile_sync: await slackProfileSyncStatus(tx, a.workspace_id),
          config: configs.find((m) => m.id === 'slack')?.config,
        },
        jobs: await tx.all(
          'SELECT provider,status,COUNT(*) AS count FROM webhook_deliveries WHERE workspace_id=? GROUP BY provider,status',
          [a.workspace_id],
        ),
        outbox: await tx.all(
          "SELECT provider,status,COUNT(*) AS count FROM outbox WHERE workspace_id=? AND status NOT IN ('state','lease') GROUP BY provider,status",
          [a.workspace_id],
        ),
      };
    }),
  );
}
async function syncSlackProfilesRoute({ run, env, slackFetch }) {
  return json(await syncSlackProfiles({ run, env, fetcher: slackFetch }));
}
async function configureIntegration({ request, path, run, env }) {
  const provider = path.split('/').at(-1),
    input = await body(request, provider === 'github' ? schemas.GitHubConfig : schemas.SlackConfig);
  return json(
    await run(false, (tx, a) => integrations.setIntegrationConfig(tx, a, provider, input, env)),
  );
}
async function exportIssueToGithub({ path, run }) {
  return json(
    await run(false, async (tx, a) => {
      requirePermission(a, 'admin');
      await assertModule(tx, a.workspace_id, 'github');
      const issue = await tickets.getIssue(tx, a, path.split('/')[4]);
      const jobId = id();
      await tx.exec(
        "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'github','export',?,'pending',0,?,?)",
        [
          jobId,
          a.workspace_id,
          JSON.stringify({
            issue_id: issue.id,
            key: issue.key,
            title: issue.title,
            description: issue.description,
          }),
          now(),
          now(),
        ],
      );
      return { job_id: jobId };
    }),
    202,
  );
}
async function providerWebhook({ request, path, db, env }) {
  const raw = await rawBody(request),
    provider = path.split('/').at(-1);
  const result = await db.transaction((tx) =>
    integrations.receiveWebhook(tx, provider, request.headers, raw, env),
  );
  return provider === 'slack'
    ? json({
        response_type: 'ephemeral',
        text: 'Request queued. A mapped member and a running worker are required.',
        ...result,
      })
    : json(result, 202);
}
async function cronAccountEmail({ bearer, db, env, mailTransport }) {
  assert(
    env.CRON_SECRET && constantEqual(bearer ?? '', env.CRON_SECRET),
    401,
    'UNAUTHENTICATED',
    'Worker credential required',
  );
  return json(await deliverAccountEmails(db, env, { transport: mailTransport, limit: 3 }));
}
async function runJobs({ bearer, db, env, mailTransport, slackFetch, slackDeliveryClock }) {
  assert(
    env.CRON_SECRET && constantEqual(bearer ?? '', env.CRON_SECRET),
    401,
    'UNAUTHENTICATED',
    'Worker credential required',
  );
  return json({
    ...(await integrations.runWorker(db, env, {
      limit: 5,
      waitForPacing: false,
      slackFetcher: slackFetch,
      clock: slackDeliveryClock,
      // Three account emails can each use their existing eight-second transport timeout.
      deadline: slackDeliveryClock() + 25000,
    })),
    account_email: await deliverAccountEmails(db, env, {
      transport: mailTransport,
      limit: 3,
    }),
  });
}

export const integrationsRoutes = [
  { method: 'GET', path: '/api/internal/slack-notifications', handle: cronSlackNotifications },
  { method: 'GET', path: '/api/v1/integrations', handle: integrationStatus },
  {
    method: 'POST',
    path: '/api/v1/integrations/slack/profiles/sync',
    handle: syncSlackProfilesRoute,
  },
  {
    method: 'PATCH',
    pattern: /^\/api\/v1\/integrations\/(github|slack)$/,
    handle: configureIntegration,
  },
  {
    method: 'POST',
    pattern: /^\/api\/v1\/issues\/[^/]+\/export\/github$/,
    handle: exportIssueToGithub,
  },
  { method: 'POST', pattern: /^\/api\/webhooks\/(github|slack)$/, handle: providerWebhook },
  { method: 'GET', path: '/api/internal/account-email', handle: cronAccountEmail },
  { method: 'POST', path: '/api/internal/jobs', handle: runJobs },
];
