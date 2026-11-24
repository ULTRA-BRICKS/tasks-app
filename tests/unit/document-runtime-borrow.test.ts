import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Runtime, StateError } from '@ultrabricks/state-lib';
import { createDocumentController } from '../../src/features/issue-edit/document-controller';
import type { DocumentDraft } from '../../src/shared/lib/draft';
void test('Tasks document adapter borrows the supplied app Runtime and never disposes it', () => {
  const runtime = new Runtime();
  const other = runtime.signal(0);
  let writes = 0;
  const options = {
    runtime,
    initial: { title: 'Original', description: 'Body', version: 1 },
    storageKey: 'draft',
    storage: {
      getItem: () => null,
      setItem: () => {
        writes++;
      },
      removeItem: () => {},
    },
    save: async (sent: DocumentDraft) => ({ ...sent, version: 2 }),
  };
  const document = createDocumentController(options);
  assert.throws(() => runtime.transaction(() => document.change('title', 'Forbidden')), StateError);
  assert.equal(writes, 0);
  assert.equal(document.getSnapshot().draft.title, 'Original');
  document.change('title', 'Accepted');
  document.dispose();
  other.set(1);
  assert.equal(other.get(), 1);
  runtime.dispose();
});
