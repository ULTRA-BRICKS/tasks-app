/** Knowledge transport owns exact recovery receipts independently of UI lifetime.
 * Both editors send immutable drafts; only a validated success acknowledges input. */
import type { QueryClient } from '@tanstack/react-query';
import { api } from '@/shared/api/client';
import type { Recovery } from '@/shared/lib/knowledge-recovery';
import {
  knowledgeInput,
  knowledgeWriteError,
  type Kind,
  type Knowledge,
  type KnowledgeDraft,
} from './domain';
export async function writeKnowledge(options: {
  kind: Kind;
  rowId?: string;
  sent: KnowledgeDraft;
  key: string;
  recovery: Recovery;
  client: QueryClient;
  storageFailed(): void;
}): Promise<Knowledge> {
  const { kind, rowId, sent, key, recovery, client } = options;
  const attempt = sent.attempt;
  const proof = recovery.capture(key);
  try {
    let result: Knowledge;
    if (rowId)
      result = await api<Knowledge>('/v1/' + kind + '/' + rowId, {
        method: 'PATCH',
        json: { ...knowledgeInput(kind, sent), version: sent.version },
      });
    else {
      if (!attempt) throw new Error('Creation requires its retained idempotency attempt.');
      result = await api<Knowledge>('/v1/' + kind, {
        method: 'POST',
        json: attempt.input,
        headers: { 'idempotency-key': attempt.key },
      });
    }
    void client.invalidateQueries({ queryKey: [kind] });
    const invalid = knowledgeWriteError(sent, result, rowId);
    if (invalid) throw new Error(invalid);
    try {
      proof?.acknowledge();
    } catch {
      options.storageFailed();
    }
    return result;
  } finally {
    proof?.release();
  }
}
