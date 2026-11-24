import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotificationError, StateError } from '@ultrabricks/state-lib';
import { createDocumentController } from '../../src/features/issue-edit/document-controller';
import type { ServerDocument } from '../../src/shared/lib/draft';

const initial = { title: 'Original', description: 'Body', version: 1 };
void test('storage setter cannot reenter publication', () => {
  let disk = '';
  let reenter = false;
  let refusal: unknown;
  const store = createDocumentController({
    initial,
    storageKey: 'd',
    storage: {
      getItem: () => null,
      setItem: (_key, value) => {
        if (reenter) {
          reenter = false;
          try {
            store.change('title', 'Nested');
          } catch (failure) {
            refusal = failure;
          }
        }
        disk = value;
      },
      removeItem: () => {},
    },
    save: async (sent) => ({ ...sent, version: 2 }),
  });
  reenter = true;
  store.change('title', 'Outer');
  assert.ok(refusal instanceof StateError);
  assert.equal(store.getSnapshot().draft.title, 'Outer');
  assert.equal(JSON.parse(disk).title, 'Outer');
  store.change('title', 'Later');
  assert.equal(JSON.parse(disk).title, 'Later');
  store.dispose();
});
void test('subscriber change rejects before persistence and later edits still work', () => {
  let disk = '';
  const store = createDocumentController({
    initial,
    storageKey: 'd',
    storage: {
      getItem: () => null,
      setItem: (_key, value) => {
        disk = value;
      },
      removeItem: () => {},
    },
    save: async (sent) => ({ ...sent, version: 2 }),
  });
  const stop = store.subscribe(() => store.change('title', 'Nested'));
  assert.throws(() => store.change('title', 'Outer'), NotificationError);
  assert.equal(store.getSnapshot().draft.title, 'Outer');
  assert.equal(JSON.parse(disk).title, 'Outer');
  stop();
  store.change('title', 'Later');
  assert.equal(JSON.parse(disk).title, 'Later');
  store.dispose();
});

void test('completion subscriber commit rejects synchronously and valid commit drains newer text', async () => {
  let resolve!: (value: ServerDocument) => void;
  const firstSave = new Promise<ServerDocument>((yes) => {
    resolve = yes;
  });
  const sent: string[] = [];
  const store = createDocumentController({
    initial,
    storageKey: 'd',
    save: async (draft) => {
      sent.push(draft.title);
      return sent.length === 1 ? firstSave : { ...draft, version: 3 };
    },
  });
  store.change('title', 'First');
  const first = store.commit();
  store.change('title', 'Second');
  let refusal: unknown;
  const stop = store.subscribe(() => {
    if (!store.getSnapshot().busy && store.getSnapshot().dirty) {
      try {
        void store.commit();
      } catch (failure) {
        refusal = failure;
      }
    }
  });
  resolve({ ...initial, title: 'First', version: 2 });
  await first;
  assert.ok(refusal instanceof StateError);
  assert.deepEqual(sent, ['First']);
  stop();
  await store.commit();
  assert.deepEqual(sent, ['First', 'Second']);
  assert.equal(store.getSnapshot().dirty, false);
  store.dispose();
});
