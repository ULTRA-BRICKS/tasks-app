/** Knowledge existing-edit policy reuses the shared serialized writer owner.
 * Raw fields remain distinct from transport records; revision identity protects
 * newer same-value edits. The writer retains receipt ownership after teardown. */
import { createEditableDocument } from '@ultrabricks/state-toolkit-async/editable-document';
import type { Runtime } from '@ultrabricks/state-lib';
import { ApiError, errorMessage } from '@/shared/api/client';
import {
  fromServer,
  knowledgeInput,
  isKnowledge,
  knowledgeWriteError,
  type Kind,
  type Knowledge,
  type KnowledgeDraft,
} from './domain';

type EditDraft = { value: KnowledgeDraft; savedRevision: string };
const fresh = (source: Knowledge): EditDraft => {
  const draft = fromServer(source);
  return { value: draft, savedRevision: draft.revision };
};
export function createKnowledgeEditor(options: {
  kind: Kind;
  initial?: Knowledge;
  runtime?: Runtime;
  restore?: () => KnowledgeDraft | null;
  persist?: (draft: KnowledgeDraft, dirty: boolean) => void;
  save: (draft: KnowledgeDraft) => Promise<Knowledge>;
}) {
  let active = true,
    definitiveFailure = false;
  const initial = options.initial ?? { id: '', version: 0, updated_at: '', archived_at: null };
  const invalid = (draft: KnowledgeDraft) =>
    !draft.title.trim()
      ? 'Give this object a title. Your draft is retained.'
      : draft.body.length > (options.kind === 'documents' ? 500000 : 100000)
        ? 'This description exceeds the size limit. Your text is retained; shorten it before saving.'
        : null;
  const controller = createEditableDocument<EditDraft, Knowledge, Knowledge, string>({
    ...(options.runtime ? { runtime: options.runtime } : {}),
    initial,
    save: (draft) => options.save(draft.value),
    persistence: {
      restore: (source) => {
        const retained = options.restore?.();
        return retained ? { value: retained, savedRevision: '' } : fresh(source);
      },
      write: (draft, dirty) => options.persist?.(draft.value, dirty),
    },
    policy: {
      fresh,
      dirty: (draft) => draft.value.revision !== draft.savedRevision,
      merge: (latest, incoming) => (incoming.version >= latest.version ? incoming : latest),
      observe: (draft, source, editing) =>
        draft.value.revision !== draft.savedRevision || editing ? draft : fresh(source),
      accept: (current, sent, result, latest) =>
        current.value.revision === sent.value.revision
          ? fresh(latest)
          : { ...current, value: { ...current.value, version: result.version } },
      validate: (draft) => invalid(draft.value),
      validateResult: (sent, result) =>
        knowledgeWriteError(sent.value, result, options.initial?.id),
      failure: (failure, latest) => {
        definitiveFailure =
          !options.initial &&
          failure instanceof ApiError &&
          failure.status >= 400 &&
          failure.status < 500 &&
          ![408, 409, 429].includes(failure.status);
        const current: unknown =
          failure instanceof ApiError && failure.status === 409 ? failure.details?.current : null;
        const incoming = isKnowledge(current) ? current : null;
        const latestSource = incoming && incoming.version >= latest.version ? incoming : latest;
        return {
          latest: latestSource,
          conflict: incoming ? latestSource : null,
          error: errorMessage(failure),
        };
      },
      rebase: (draft, conflict) => ({
        ...draft,
        value: { ...draft.value, version: conflict.version },
      }),
    },
  });
  function apply(patch: Partial<KnowledgeDraft>) {
    controller.change('value', {
      ...controller.getSnapshot().draft.value,
      ...patch,
      revision: crypto.randomUUID(),
    });
  }
  function change(patch: Partial<KnowledgeDraft>) {
    if (!options.initial && controller.getSnapshot().draft.value.attempt) return;
    apply(patch);
  }
  async function save() {
    const draft = controller.getSnapshot().draft.value;
    if (!options.initial && !draft.attempt && !invalid(draft))
      apply({
        attempt: Object.freeze({
          key: crypto.randomUUID(),
          input: Object.freeze(knowledgeInput(options.kind, draft)),
        }),
      });
    const result = await controller.retry();
    if (active && definitiveFailure) {
      definitiveFailure = false;
      apply({ attempt: undefined });
    }
    return result;
  }
  return Object.freeze({
    ...controller,
    change,
    save,
    retryStorage: () => {
      if (controller.getSnapshot().storageError)
        controller.change('value', { ...controller.getSnapshot().draft.value });
    },
    commit: save,
    retry: save,
    flush: save,
    dispose: () => {
      controller.dispose();
      active = false;
    },
    activate: () => {
      controller.activate();
      active = true;
    },
    deactivate: () => {
      controller.deactivate();
      active = false;
    },
  });
}
