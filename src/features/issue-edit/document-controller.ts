/**
 * Issue document policy for the shared editable owner. Transport and query-cache
 * ownership remain in useIssueUpdate; storage keeps the existing draft envelope.
 */
import { createEditableDocument } from '@ultrabricks/state-toolkit-async/editable-document';
import type { Runtime } from '@ultrabricks/state-lib';
import { mergeVersioned } from '@/shared/lib/versioned';
import {
  freshDraft,
  draftDirty,
  observeDocument,
  acceptDocument,
  advanceDocumentVersion,
  restoreDocument,
  type DocumentDraft,
  type ServerDocument,
} from '@/shared/lib/draft';
import type { StoragePort } from '@/shared/lib/state/storage';

interface Options<T extends ServerDocument> {
  runtime?: Runtime;
  initial: T;
  storageKey: string;
  storage?: StoragePort;
  save: (sent: DocumentDraft, latest: T) => Promise<T>;
  conflictFrom?: (error: unknown) => ServerDocument | undefined;
  describeError?: (error: unknown) => string;
}
export function createDocumentController<T extends ServerDocument>(options: Options<T>) {
  const controller = createEditableDocument<DocumentDraft, T, ServerDocument, string>({
    ...(options.runtime ? { runtime: options.runtime } : {}),
    initial: { ...options.initial },
    save: options.save,
    persistence: {
      restore: (initial) =>
        restoreDocument(options.storage?.getItem(options.storageKey) ?? null, initial),
      write: (draft, dirty) => {
        if (dirty) options.storage?.setItem(options.storageKey, JSON.stringify(draft));
        else options.storage?.removeItem(options.storageKey);
      },
    },
    policy: {
      fresh: freshDraft,
      dirty: draftDirty,
      merge: mergeVersioned,
      observe: (draft, source, editing) =>
        editing ? advanceDocumentVersion(draft, source) : observeDocument(draft, source),
      accept: (current, sent, result, latest, editing, changed) => {
        const accepted = advanceDocumentVersion(acceptDocument(current, sent, result), latest);
        if (changed.has('title')) accepted.title = current.title;
        if (changed.has('description')) accepted.description = current.description;
        return editing ? accepted : observeDocument(accepted, latest);
      },
      validate: (draft) =>
        draft.title.trim() ? null : 'An issue needs a title. Your draft is kept.',
      validateResult: (sent, result) =>
        Number.isSafeInteger(result.version) && result.version > sent.version
          ? null
          : 'The server did not advance the document version. Your draft is kept.',
      failure: (failure, latest) => {
        const incoming = options.conflictFrom?.(failure);
        const next =
          incoming && incoming.version >= latest.version ? { ...latest, ...incoming } : latest;
        return {
          latest: next,
          conflict: incoming
            ? Object.freeze({
                title: next.title,
                description: next.description,
                version: next.version,
              })
            : null,
          error:
            options.describeError?.(failure) ??
            (failure instanceof Error ? failure.message : String(failure)),
        };
      },
      rebase: (draft, conflict) => ({
        ...draft,
        version: conflict.version,
        baseTitle: conflict.title,
        baseDescription: conflict.description,
      }),
    },
  });
  return Object.freeze({
    ...controller,
    change: (field: 'title' | 'description', value: string) => controller.change(field, value),
  });
}
