import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNativeRevisionHost } from '../../src/shared/lib/knowledge-recovery/native-host';
import { Runtime } from '@ultrabricks/state-lib';
import {
  createKnowledgeRecovery,
  ownsKnowledge,
} from '../../src/shared/lib/knowledge-recovery/owner';
import type { DraftStorage } from '@ultrabricks/state-toolkit-async/draft-persistence';
const owner = { id: 'alice', workspace_id: 'workspace' };
const key = 'input-draft:workspace:alice:knowledge%3Adocuments%3Anew';
const value = JSON.stringify({
  title: 'Legacy draft',
  body: 'Kept body',
  version: 0,
  revision: 'r1',
  project_ids: [],
});
for (const native of [false, true]) {
  function fixture() {
    const local = new Map<string, string>(),
      session = new Map<string, string>();
    let fail = false,
      id = 0;
    const port = (map: Map<string, string>): DraftStorage => ({
      get length() {
        return map.size;
      },
      key: (i) => [...map.keys()][i] ?? null,
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        if (fail && map === local) throw new DOMException('quota', 'QuotaExceededError');
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    });
    const runtime = native ? createNativeRevisionHost() : new Runtime();
    const ports = {
      local: () => port(local),
      session: () => port(session),
      now: () => 1,
      uuid: () => `uuid-${++id}`,
      path: () => '/documents/new',
      subscribe: () => () => {},
    };
    const api = createKnowledgeRecovery(runtime, owner, ports);
    return {
      api,
      reopen: (path = '/documents/new') =>
        createKnowledgeRecovery(runtime, owner, { ...ports, path: () => path }),
      runtime,
      local,
      session,
      fail: (v: boolean) => {
        fail = v;
      },
    };
  }
  void test('legacy raw session migration keeps original until durable success and establishes exact capture', () => {
    const f = fixture();
    f.session.set(key, value);
    assert.equal(f.api.getItem(key), value);
    f.fail(true);
    f.api.migrateLegacy();
    assert.equal(f.session.get(key), value);
    f.fail(false);
    f.api.retry(key);
    f.api.migrateLegacy();
    assert.equal(f.api.getItem(key), value);
    assert.equal(f.api.capture(key)?.value, value);
    assert.equal(f.session.has(key), false);
    const capture = f.api.capture(key);
    assert.ok(capture);
    f.api.setItem(key, JSON.stringify({ ...JSON.parse(value), body: 'B' }));
    f.api.setItem(key, value);
    f.api.acknowledge(capture);
    assert.equal(f.api.getItem(key), value);
    f.api.dispose();
    f.runtime.dispose();
  });
  void test('legacy concurrent envelopes both migrate; future and sensitive records remain untouched', () => {
    const f = fixture();
    for (const writer of ['a', 'b']) {
      const item = {
        key,
        writer,
        value: JSON.stringify({ ...JSON.parse(value), body: writer }),
        updatedAt: 1,
        path: '/documents/new',
        clock: { [writer]: 1 },
        valueVersion: writer,
      };
      f.local.set(
        'tickets-recovery-v1:' + encodeURIComponent(key) + ':' + writer,
        JSON.stringify(item),
      );
    }
    f.api.migrateLegacy();
    assert.deepEqual(
      f.api
        .list(owner)
        .map((copy) => JSON.parse(copy.value ?? 'null').body)
        .sort((a: string, b: string) => a.localeCompare(b)),
      ['a', 'b'],
    );
    const future = JSON.stringify({ schema: 99, key, value });
    f.session.set(key, future);
    f.api.migrateLegacy();
    assert.equal(f.session.get(key), future);
    assert.throws(
      () => f.api.setItem(key, JSON.stringify({ ...JSON.parse(value), password: 'never persist' })),
      TypeError,
    );
    assert.equal(ownsKnowledge(key, { ...owner, id: 'bob' }), false);
    assert.throws(() => f.api.getItem(key.replace('alice', 'bob')), TypeError);
    f.api.dispose();
    f.runtime.dispose();
  });

  void test('failed legacy cleanup cannot resurrect an exactly acknowledged raw draft on reopen', () => {
    const f = fixture();
    f.session.set(key, value);
    const remove = f.session.delete.bind(f.session);
    f.session.delete = (name) => {
      if (name === key) throw new DOMException('cleanup denied', 'SecurityError');
      return remove(name);
    };
    assert.throws(() => f.api.migrateLegacy(), DOMException);
    const sent = f.api.capture(key);
    assert.ok(sent);
    f.api.acknowledge(sent);
    const receipts = [...f.local.values()]
      .map((raw) => JSON.parse(raw))
      .filter((item) => item.value === null);
    assert.ok(receipts.every((receipt) => !JSON.stringify(receipt).includes('Kept body')));
    f.api.dispose();
    const next = f.reopen('/documents');
    assert.equal(next.getItem(key), null);
    assert.throws(() => next.migrateLegacy(), DOMException);
    assert.equal(next.getItem(key), null);
    assert.equal(next.list(owner).length, 0);
    assert.equal(f.session.get(key), value);
    next.dispose();
    f.runtime.dispose();
  });
  void test('legacy durable cleanup failure preserves revision identity across fresh import slots', () => {
    const f = fixture();
    const name = 'tickets-recovery-v1:' + encodeURIComponent(key) + ':old-tab';
    f.local.set(
      name,
      JSON.stringify({
        key,
        writer: 'old-tab',
        value,
        updatedAt: 9,
        path: '/documents/new',
        clock: { 'old-tab': 2 },
      }),
    );
    const remove = f.local.delete.bind(f.local);
    f.local.delete = (nameToDelete) => {
      if (nameToDelete === name) throw new DOMException('cleanup denied', 'SecurityError');
      return remove(nameToDelete);
    };
    assert.throws(() => f.api.migrateLegacy(), DOMException);
    const sent = f.api.capture(key);
    assert.ok(sent);
    f.api.acknowledge(sent);
    f.api.dispose();
    const reopened = f.reopen();
    assert.throws(() => reopened.migrateLegacy(), DOMException);
    assert.equal(reopened.getItem(key), null);
    assert.equal(reopened.list(owner).length, 0);
    assert.equal(f.local.has(name), true, 'failed cleanup must retain original bytes');
    reopened.dispose();
    f.runtime.dispose();
  });
  void test('a later legacy clock with identical text is not cleared by an older receipt', () => {
    const f = fixture();
    const name = 'tickets-recovery-v1:' + encodeURIComponent(key) + ':old-tab';
    const legacy = (tick: number) =>
      JSON.stringify({
        key,
        writer: 'old-tab',
        value,
        updatedAt: tick,
        path: '/documents/new',
        clock: { 'old-tab': tick },
      });
    f.local.set(name, legacy(1));
    f.api.migrateLegacy();
    const sent = f.api.capture(key);
    assert.ok(sent);
    f.api.acknowledge(sent);
    f.api.dispose();
    f.local.set(name, legacy(2));
    const reopened = f.reopen();
    reopened.migrateLegacy();
    const next = reopened.capture(key);
    assert.equal(next?.value, value);
    assert.notEqual(next?.valueVersion, sent.valueVersion);
    assert.equal(reopened.list(owner).length, 1);
    reopened.dispose();
    f.runtime.dispose();
  });
}
void test('legacy migration rejects notification reentry before reading any storage port', () => {
  const host = createNativeRevisionHost();
  let reads = 0;
  const revision = host.signal(0);
  const storage = {
    length: 0,
    key: () => null,
    getItem: () => {
      reads++;
      return null;
    },
    setItem: () => {},
    removeItem: () => {},
  };
  const recovery = createKnowledgeRecovery(host, owner, {
    local: () => storage,
    session: () => storage,
    now: () => 1,
    uuid: () => crypto.randomUUID(),
    path: () => '/documents',
    subscribe: () => () => {},
  });
  revision.subscribe(() => {
    const before = reads;
    assert.throws(() => recovery.migrateLegacy());
    assert.equal(reads, before);
  });
  revision.set(1);
});
