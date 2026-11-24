import { test, expect } from 'bun:test';
import { renderToString } from 'react-dom/server';
import {
  KnowledgeRecoveryProvider,
  useKnowledgeRecovery,
} from '../../src/shared/lib/knowledge-recovery/state-lib';
import type { Recovery } from '../../src/shared/lib/knowledge-recovery/types';
test('SSR requests construct isolated Knowledge owners without effect listeners', () => {
  const owners: Recovery[] = [];
  const key = 'input-draft:workspace:alice:knowledge%3Adocuments%3Anew';
  function Probe() {
    const owner = useKnowledgeRecovery();
    owners.push(owner);
    return <span>{owner.getItem(key) ?? 'empty'}</span>;
  }
  const render = () =>
    renderToString(
      <KnowledgeRecoveryProvider owner={{ id: 'alice', workspace_id: 'workspace' }}>
        <Probe />
      </KnowledgeRecoveryProvider>,
    );
  expect(render()).toBe('<span>empty</span>');
  expect(render()).toBe('<span>empty</span>');
  const first = owners[0],
    second = owners[1];
  if (!first || !second) throw Error('Expected two SSR owners');
  expect(first).not.toBe(second);
  first.setItem(
    key,
    JSON.stringify({ title: 'Private request', body: 'Body', version: 0, revision: 'one' }),
  );
  expect(second.getItem(key)).toBe(null);
  expect(render()).toBe('<span>empty</span>');
});
