/** The same application recovery factory runs against both supported revision hosts. */
import { test, expect } from 'bun:test';
import { Runtime } from '@ultrabricks/state-lib';
import { createNativeRevisionHost } from '../../src/shared/lib/knowledge-recovery/native-host';
import { createKnowledgeRecovery } from '../../src/shared/lib/knowledge-recovery/owner';
import type {
  DraftStorage,
  DraftStorageEvent,
} from '@ultrabricks/state-toolkit-async/draft-persistence';
const owner = { id: 'alice', workspace_id: 'workspace' };
const key = 'input-draft:workspace:alice:knowledge%3Adocuments%3Anew';
const value = (title: string, revision = title) =>
  JSON.stringify({ title, body: 'Body', version: 0, revision, project_ids: [] });
for (const native of [false, true]) {
  const label = native ? 'native numeric' : 'borrowed Runtime';
  function fixture() {
    const local = new Map<string, string>(),
      session = new Map<string, string>();
    let localFail = false,
      sessionFail = false,
      writes = 0,
      id = 0;
    let receive: ((event: DraftStorageEvent) => void) | undefined;
    const port = (map: Map<string, string>): DraftStorage => ({
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
      getItem: (name) => map.get(name) ?? null,
      setItem: (name, raw) => {
        if (map === local ? localFail : sessionFail)
          throw new DOMException('quota', 'QuotaExceededError');
        writes++;
        map.set(name, raw);
      },
      removeItem: (name) => {
        map.delete(name);
      },
    });
    const host = native ? createNativeRevisionHost() : new Runtime();
    const ports = {
      local: () => port(local),
      session: () => port(session),
      subscribe: (listener: (event: DraftStorageEvent) => void) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      now: () => 1,
      uuid: () => `id-${++id}`,
      path: () => '/documents/new',
    };
    const api = createKnowledgeRecovery(host, owner, ports);
    return {
      api,
      host,
      local,
      session,
      ports,
      failLocal: (fail: boolean) => {
        localFail = fail;
      },
      failSession: (fail: boolean) => {
        sessionFail = fail;
      },
      writes: () => writes,
      event: (event: DraftStorageEvent) => receive?.(event),
    };
  }
  test(`${label}: cold hydration has no writes`, () => {
    const f = fixture();
    expect(f.api.getItem(key)).toBe(null);
    expect(f.writes()).toBe(0);
  });
  test(`${label}: raw draft persists and reload restores it`, () => {
    const f = fixture();
    f.api.setItem(key, value('Retained'));
    const reopened = createKnowledgeRecovery(f.host, owner, f.ports);
    expect(reopened.getItem(key)).toBe(value('Retained'));
  });
  test(`${label}: exact receipt suppresses submitted copy`, () => {
    const f = fixture();
    f.api.setItem(key, value('Submitted'));
    const copy = f.api.capture(key);
    if (!copy) throw Error('Missing sent copy');
    f.api.acknowledge(copy);
    expect(f.api.list(owner)).toHaveLength(0);
    expect(f.api.getItem(key)).toBe(null);
  });
  test(`${label}: late receipt preserves newer same-value revision`, () => {
    const f = fixture();
    f.api.setItem(key, value('Same', 'one'));
    const copy = f.api.capture(key);
    if (!copy) throw Error('Missing sent copy');
    f.api.setItem(key, value('Other', 'two'));
    f.api.setItem(key, value('Same', 'three'));
    f.api.acknowledge(copy);
    expect(f.api.getItem(key)).toBe(value('Same', 'three'));
    expect(f.api.list(owner)).toHaveLength(1);
  });
  test(`${label}: local quota retains session copy and retry clears warnings`, () => {
    const f = fixture();
    f.failLocal(true);
    f.api.setItem(key, value('Quota'));
    expect(f.api.getItem(key)).toBe(value('Quota'));
    expect(f.api.warnings(owner).length).toBeGreaterThan(0);
    f.failLocal(false);
    f.api.retry(key);
    expect(f.api.warnings(owner)).toHaveLength(0);
  });
  test(`${label}: both unavailable stores keep current memory`, () => {
    const f = fixture();
    f.failLocal(true);
    f.failSession(true);
    f.api.setItem(key, value('Memory'));
    expect(f.api.getItem(key)).toBe(value('Memory'));
    expect(f.api.warnings(owner).some((w) => w.status === 'memory-only')).toBe(true);
  });
  test(`${label}: future schema is never overwritten`, () => {
    const f = fixture();
    f.api.setItem(key, value('Known'));
    const [name, raw] = [...f.local.entries()][0]!;
    const future = JSON.stringify({ ...JSON.parse(raw), schema: 999 });
    f.local.set(name, future);
    f.api.connect();
    f.event({ key: name, newValue: future });
    f.api.setItem(key, value('Current'));
    expect(f.local.get(name)).toBe(future);
    expect(f.api.warnings(owner).some((w) => w.status === 'unknown-format')).toBe(true);
  });
  test(`${label}: malformed durable copy remains unchanged`, () => {
    const f = fixture();
    f.local.set('tickets-knowledge:draft-v1:' + encodeURIComponent(key) + ':broken', 'not-json');
    f.api.getItem(key);
    expect([...f.local.values()]).toEqual(['not-json']);
  });
  test(`${label}: foreign account key is rejected`, () => {
    const f = fixture();
    expect(() => f.api.setItem(key.replace(':alice:', ':bob:'), value('Foreign'))).toThrow();
    expect(f.local.size).toBe(0);
  });
  test(`${label}: independent owners never share in-memory input`, () => {
    const first = fixture(),
      second = fixture();
    first.api.setItem(key, value('Private'));
    expect(second.api.getItem(key)).toBe(null);
  });
  test(`${label}: remote event does not echo a write`, () => {
    const f = fixture();
    f.api.connect();
    const peer = createKnowledgeRecovery(f.host, owner, {
      ...f.ports,
      session: () => ({
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      }),
    });
    peer.setItem(key, value('Remote'));
    const before = f.writes();
    for (const [name, raw] of f.local) f.event({ key: name, newValue: raw });
    expect(f.api.list(owner).some((copy) => copy.value === value('Remote'))).toBe(true);
    expect(f.writes()).toBe(before);
  });
  test(`${label}: current draft is not replaced by incoming copy`, () => {
    const f = fixture();
    f.api.connect();
    f.api.setItem(key, value('Current'));
    const peer = createKnowledgeRecovery(f.host, owner, {
      ...f.ports,
      session: () => ({
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      }),
    });
    peer.setItem(key, value('Other'));
    for (const [name, raw] of f.local) f.event({ key: name, newValue: raw });
    expect(f.api.getItem(key)).toBe(value('Current'));
    expect(f.api.list(owner).length).toBeGreaterThanOrEqual(2);
  });
  test(`${label}: legacy migration waits for durable storage before removal`, () => {
    const f = fixture();
    f.session.set(key, value('Legacy'));
    f.failLocal(true);
    f.api.migrateLegacy();
    expect(f.session.get(key)).toBe(value('Legacy'));
    f.failLocal(false);
    f.api.retry(key);
    f.api.migrateLegacy();
    expect(f.session.has(key)).toBe(false);
    expect(f.api.getItem(key)).toBe(value('Legacy'));
  });
  test(`${label}: recovery import rejects a foreign owner`, () => {
    const f = fixture();
    f.api.setItem(key, value('Owned'));
    const copy = f.api.capture(key);
    if (!copy) throw Error('Missing copy');
    expect(() => f.api.restore(copy, { id: 'bob', workspace_id: 'workspace' })).toThrow();
    expect(f.api.getItem(key)).toBe(value('Owned'));
  });
  test(`${label}: disconnect owns listener cleanup and disposed ack is inert`, () => {
    const f = fixture();
    const stop = f.api.connect();
    f.api.setItem(key, value('Written'));
    const copy = f.api.capture(key);
    if (!copy) throw Error('Missing copy');
    stop();
    f.api.dispose();
    const before = f.writes();
    f.api.acknowledge(copy);
    expect(f.writes()).toBe(before);
  });
}
