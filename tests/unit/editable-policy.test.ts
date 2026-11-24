import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotificationError } from '@ultrabricks/state-lib';
import { createDocumentController } from '../../src/features/issue-edit/document-controller';
import type { ServerDocument } from '../../src/shared/lib/draft';

const initial = { title: 'Original', description: 'Body', version: 1 };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

void test('title ABA and description input during save survive normalized acknowledgement', async () => {
  const waiting = deferred<ServerDocument>();
  const store = createDocumentController({ initial, storageKey: 'd', save: () => waiting.promise });
  store.change('title', 'Sent');
  const pending = store.commit();
  store.change('title', 'Other');
  store.change('title', 'Sent');
  store.change('description', '12p');
  store.observe({ ...initial, version: 4 });
  waiting.resolve({ title: 'Normalized', description: 'Body', version: 2 });
  await pending;
  assert.equal(store.getSnapshot().draft.title, 'Sent');
  assert.equal(store.getSnapshot().draft.description, '12p');
  assert.equal(store.getSnapshot().dirty, true);
  store.dispose();
});

void test('current save error retains both fields, retry saves them, discard uses latest source', async () => {
  let fail = true;
  const store = createDocumentController({
    initial,
    storageKey: 'd',
    save: async (draft) => {
      if (fail) throw Error('offline');
      return { ...draft, version: draft.version + 1 };
    },
  });
  store.change('title', 'Local');
  store.change('description', '12p');
  await store.commit();
  assert.equal(store.getSnapshot().error, 'offline');
  assert.equal(store.getSnapshot().draft.description, '12p');
  fail = false;
  await store.retry();
  assert.equal(store.getSnapshot().error, null);
  assert.equal(store.getSnapshot().dirty, false);
  store.change('title', 'Unsent');
  store.discard();
  assert.equal(store.getSnapshot().draft.title, 'Local');
  assert.equal(store.getSnapshot().draft.description, '12p');
  store.dispose();
});

void test('acknowledgement observer error rejects without becoming a save error', async () => {
  const store = createDocumentController({
    initial,
    storageKey: 'd',
    save: async (draft) => ({ ...draft, version: 2 }),
  });
  store.change('title', 'Local');
  const stop = store.subscribe(() => {
    if (!store.getSnapshot().dirty && store.getSnapshot().busy) throw Error('observer');
  });
  await assert.rejects(store.commit(), NotificationError);
  assert.equal(store.getSnapshot().error, null);
  assert.equal(store.getSnapshot().dirty, false);
  assert.equal(store.getSnapshot().busy, false);
  stop();
  store.dispose();
});

void test('100 unmounts keep external writer outcomes independent and never persist late acknowledgements', async () => {
  let writes = 0;
  let outcomes = 0;
  for (let i = 0; i < 100; i++) {
    const waiting = deferred<ServerDocument>();
    const store = createDocumentController({
      initial,
      storageKey: 'd',
      storage: {
        getItem: () => null,
        setItem: () => {
          writes++;
        },
        removeItem: () => {
          writes++;
        },
      },
      save: async () => {
        const value = await waiting.promise;
        outcomes++;
        return value;
      },
    });
    const stop = store.subscribe(() => {});
    store.change('title', 'Unsent');
    const saving = store.commit();
    store.deactivate();
    await Promise.resolve();
    waiting.resolve({ ...initial, title: 'Unsent', version: 2 });
    assert.equal(await saving, null);
    assert.throws(() => store.getSnapshot());
    stop();
    store.dispose();
  }
  assert.equal(writes, 100);
  assert.equal(outcomes, 100);
});
