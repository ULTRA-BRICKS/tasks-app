import { json } from '../http.mjs';
import { PRODUCT_NAME, PRODUCT_VERSION } from '../../config/product.mjs';
import { inspectReadiness } from '../readiness.mjs';
import { readFile } from 'node:fs/promises';

async function readiness({ db }) {
  const state = await inspectReadiness(db);
  return json(state, state.status === 'ready' ? 200 : 503);
}
async function health({ env, production }) {
  return json({
    status: 'ok',
    service: PRODUCT_NAME,
    version: PRODUCT_VERSION,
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
