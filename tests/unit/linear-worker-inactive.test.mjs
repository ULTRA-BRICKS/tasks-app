// An inactive Linear writer must be observable: the tick names a stable reason code and the
// production worker logs it once per change (plus a bounded reminder), never every two seconds.
import { test, expect } from 'bun:test';
import { configured } from './linear-live-queue.test.mjs';
import { runPostgresLinearTick } from '../../packages/server/modules/linear-live/postgres-worker.mjs';
import { inactiveWriterReporter } from '../../packages/server/modules/linear-live/inactive-report.mjs';

test('an inactive tick names a stable reason for every way the writer can be off', async () => {
  const c = await configured();
  try {
    const env = { ...c.env, LINEAR_QUEUE_DRIVER: 'postgres' };
    const tick = (e) => runPostgresLinearTick(c.f.db, e, { limit: 1 });
    const unconfigured = { ...env, LINEAR_SYNC_WORKSPACE_ID: undefined };
    expect(await tick(unconfigured)).toEqual({
      status: 'inactive',
      reason: 'SYNC_NOT_CONFIGURED',
      processed: 0,
      retrying: 0,
    });
    expect((await tick({ ...env, VERCEL_DEPLOYMENT_ID: 'old-writer' })).reason).toBe(
      'SYNC_DEPLOYMENT_CHANGED',
    );
    await c.f.db.transaction((tx) =>
      tx.exec("UPDATE memberships SET role='member' WHERE workspace_id=? AND user_id=?", [
        c.actor.workspace_id,
        c.actor.id,
      ]),
    );
    expect((await tick(env)).reason).toBe('SYNC_ACTOR_REVOKED');
    await c.f.db.transaction((tx) =>
      tx.exec("UPDATE memberships SET role='owner' WHERE workspace_id=? AND user_id=?", [
        c.actor.workspace_id,
        c.actor.id,
      ]),
    );
    expect((await tick(env)).status).toBe('active');
    await c.f.db.transaction((tx) =>
      tx.exec(
        "UPDATE module_settings SET config=REPLACE(config,'\"enabled\":true','\"enabled\":false') WHERE workspace_id=? AND module='linear'",
        [c.actor.workspace_id],
      ),
    );
    expect((await tick(env)).reason).toBe('SYNC_DISABLED');
  } finally {
    await c.f.close();
  }
});

test('the inactive reporter logs one secret-free line per reason change and a bounded reminder', () => {
  let time = 1_000_000;
  const lines = [];
  const report = inactiveWriterReporter({
    log: (line) => lines.push(JSON.parse(line)),
    clock: () => time,
    intervalMs: 600_000,
  });
  const inactive = (reason) => ({ status: 'inactive', reason, processed: 0, retrying: 0 });
  report(inactive('SYNC_DISABLED'));
  report(inactive('SYNC_DISABLED'));
  time += 2000;
  report(inactive('SYNC_DISABLED'));
  expect(lines).toEqual([{ event: 'linear-worker-inactive', reason: 'SYNC_DISABLED' }]);
  time += 2000;
  report(inactive('SYNC_DEPLOYMENT_CHANGED'));
  expect(lines.map((line) => line.reason)).toEqual(['SYNC_DISABLED', 'SYNC_DEPLOYMENT_CHANGED']);
  time += 599_000;
  report(inactive('SYNC_DEPLOYMENT_CHANGED'));
  expect(lines).toHaveLength(2);
  time += 2000;
  report(inactive('SYNC_DEPLOYMENT_CHANGED'));
  expect(lines).toHaveLength(3);
  // Becoming active clears the memory, so a later outage is reported again immediately.
  report({ status: 'active', processed: 0, retrying: 0, failed: 0 });
  report(inactive('SYNC_DEPLOYMENT_CHANGED'));
  expect(lines).toHaveLength(4);
  // A tick that threw reports nothing: it neither logs nor resets what was already said.
  report(undefined);
  expect(lines).toHaveLength(4);
  report(inactive('SYNC_NOT_CONFIGURED'));
  expect(lines.at(-1)).toEqual({ event: 'linear-worker-inactive', reason: 'SYNC_NOT_CONFIGURED' });
});
