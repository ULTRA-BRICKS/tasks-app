import { expect, test } from 'bun:test';

for (const scope of ['linear', 'all', ''])
  test(
    'worker refuses retired scope configuration before startup: ' + JSON.stringify(scope),
    () => {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          new URL('../../scripts/worker-production.mjs', import.meta.url).pathname,
        ],
        env: { TASKS_WORKER_SCOPE: scope },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 5000,
      });
      expect(child.exitCode).not.toBe(0);
      expect(new TextDecoder().decode(child.stderr)).toContain('TASKS_WORKER_SCOPE is retired');
      expect(new TextDecoder().decode(child.stdout)).not.toContain('tasks-worker-started');
    },
  );
