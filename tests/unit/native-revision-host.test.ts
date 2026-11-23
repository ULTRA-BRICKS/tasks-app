import { test, expect } from 'bun:test';
import { createNativeRevisionHost } from '../../src/shared/lib/knowledge-recovery/native-host';
test('numeric host forbids notification reentry and disposal reentry', () => {
  const host = createNativeRevisionHost();
  const revision = host.signal(0);
  let observed = 0;
  revision.subscribe((next, previous) => {
    observed = next - previous;
    expect(() => host.assertOperationBoundary()).toThrow();
    expect(() => revision.set(3)).toThrow();
    expect(() => host.dispose()).toThrow();
  });
  revision.set(1);
  expect(observed).toBe(1);
  expect(revision.peek()).toBe(1);
  expect(host.inTransaction).toBe(false);
  host.dispose();
  expect(() => host.signal(0)).toThrow();
  expect(() => revision.set(2)).toThrow();
});
test('committed native revision notifies remaining subscribers after one throws; cleanup is repeatable', () => {
  const host = createNativeRevisionHost(),
    revision = host.signal(0);
  let called = 0;
  revision.subscribe(() => {
    throw Error('observer');
  });
  revision.subscribe(() => {
    called++;
  });
  expect(() => revision.set(1)).toThrow('observer');
  expect(called).toBe(1);
  expect(revision.peek()).toBe(1);
  host.dispose();
  expect(() => host.dispose()).not.toThrow();
});
test('protocol cleanup remains usable when its native host has already closed', async () => {
  const { createKnowledgeRecovery } = await import('../../src/shared/lib/knowledge-recovery/owner');
  const host = createNativeRevisionHost();
  let stops = 0;
  const empty = {
    length: 0,
    key: () => null,
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  const recovery = createKnowledgeRecovery(
    host,
    { id: 'alice', workspace_id: 'workspace' },
    {
      local: () => empty,
      session: () => empty,
      now: () => 1,
      uuid: () => crypto.randomUUID(),
      path: () => '/documents',
      subscribe: () => () => {
        stops++;
      },
    },
  );
  recovery.connect();
  host.dispose();
  expect(() => recovery.dispose()).not.toThrow();
  expect(stops).toBe(1);
});
