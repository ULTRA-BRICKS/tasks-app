import { assert } from '../../core/errors.mjs';

export function deploymentIdentity(env) {
  const own = env.TASKS_DEPLOYMENT_ID || null;
  const vercel = env.VERCEL_DEPLOYMENT_ID || null;
  return { id: own ?? vercel, conflict: Boolean(own && vercel && own !== vercel) };
}
export function syncDeploymentId(env) {
  const identity = deploymentIdentity(env);
  assert(!identity.conflict, 503, 'SYNC_RUNTIME_CONFLICT', 'Conflicting deployment identity');
  return identity.id;
}
export function linearQueueDriver(env) {
  const driver = env.LINEAR_QUEUE_DRIVER || 'vercel';
  assert(
    ['postgres', 'vercel'].includes(driver),
    503,
    'SYNC_RUNTIME_INVALID',
    'Unknown Linear queue driver',
  );
  return driver;
}
