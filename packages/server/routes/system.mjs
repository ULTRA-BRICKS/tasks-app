import { deploymentIdentity } from '../modules/linear-live/runtime.mjs';
import { MIGRATION_NOTICE_LINK_FORMAT } from '../modules/linear-live/migration-notice.mjs';
import { json } from '../http.mjs';
import { PRODUCT_NAME, PRODUCT_VERSION } from '../../config/product.mjs';
import { inspectReadiness } from '../readiness.mjs';
import { readFile } from 'node:fs/promises';

async function readiness({ db }) {
  const state = await inspectReadiness(db);
  return json(state, state.status === 'ready' ? 200 : 503);
}
async function health({ env, production, origin }) {
  const deployment = deploymentIdentity(env);
  return json({
    status: 'ok',
    service: PRODUCT_NAME,
    version: PRODUCT_VERSION,
    linear_notice_link_format: MIGRATION_NOTICE_LINK_FORMAT,
    deployment_id: deployment.conflict ? null : deployment.id,
    deployment_conflict: deployment.conflict,
    app_origin: origin,
    linear_legacy_app_origin: env.LINEAR_LEGACY_APP_ORIGIN || null,
    linear_credentials_present: Boolean(
      env.LINEAR_API_TOKEN && env.LINEAR_WEBHOOK_SECRET && env.LINEAR_SYNC_WORKSPACE_ID,
    ),
    ...(env.DEV_INSTANCE_ID && !production ? { instance: env.DEV_INSTANCE_ID } : {}),
  });
}
async function openapiDocument() {
  return new Response(await readFile(new URL('../../../docs/openapi.json', import.meta.url)), {
    headers: { 'content-type': 'application/json' },
  });
}

export const systemRoutes = [
  { method: 'GET', path: '/api/ready', handle: readiness },
  { method: 'GET', path: '/api/health', handle: health },
  { method: 'GET', path: '/api/openapi.json', handle: openapiDocument },
];
