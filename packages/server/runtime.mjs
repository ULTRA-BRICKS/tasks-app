import { assert } from './core/errors.mjs';

export function deploymentIdentity(env) {
  const own = env.TASKS_DEPLOYMENT_ID || null;
  const vercel = env.VERCEL_DEPLOYMENT_ID || null;
  return { id: own ?? vercel, conflict: Boolean(own && vercel && own !== vercel) };
}
export function runtimeDeploymentId(env) {
  const identity = deploymentIdentity(env);
  assert(!identity.conflict, 503, 'RUNTIME_CONFLICT', 'Conflicting deployment identity');
  return identity.id;
}
export function queueDriver(env) {
  const driver = env.TASKS_QUEUE_DRIVER || 'vercel';
  assert(['postgres', 'vercel'].includes(driver), 503, 'RUNTIME_INVALID', 'Unknown queue driver');
  return driver;
}
