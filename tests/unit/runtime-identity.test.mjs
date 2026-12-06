import { runtimeDeploymentId } from '../../packages/server/runtime.mjs';
import { test, expect } from 'bun:test';
import { fixture } from './helpers.mjs';
test('public runtime identity names the deployment and origin without exposing credentials or database values', async () => {
  const secret = 'private-runtime-secret-marker';
  const f = await fixture({
    APP_URL: 'https://tasks.glide.vc',
    VERCEL_DEPLOYMENT_ID: 'dpl_ReviewedRuntime',
    CRON_SECRET: secret,
    DATABASE_URL: 'private-database-marker',
  });
  try {
    const r = await f.request('GET', '/api/health', undefined, { anonymous: true });
    expect(r.status).toBe(200);
    expect(r.data.deployment_id).toBe('dpl_ReviewedRuntime');
    expect(r.data.app_origin).toBe('https://tasks.glide.vc');
    expect(JSON.stringify(r.data)).not.toContain(secret);
    expect(JSON.stringify(r.data)).not.toContain('private-database-marker');
  } finally {
    await f.close();
  }
});

test.each([
  [{ TASKS_DEPLOYMENT_ID: 'dpl_Own', VERCEL_DEPLOYMENT_ID: '' }, 200, 'dpl_Own'],
  [{ TASKS_DEPLOYMENT_ID: 'dpl_Own', VERCEL_DEPLOYMENT_ID: 'dpl_Other' }, 200, null],
])('health obeys the same deployment fence rules: %j', async (env, status, id) => {
  const f = await fixture(env);
  try {
    const r = await f.request('GET', '/api/health', undefined, { anonymous: true });
    expect(r.status).toBe(status);
    if (id) expect(r.data.deployment_id).toBe(id);
    else {
      expect(r.data.deployment_id).toBe(null);
      expect(r.data.deployment_conflict).toBe(true);
      expect(() => runtimeDeploymentId(env)).toThrow('Conflicting deployment identity');
    }
  } finally {
    await f.close();
  }
});
