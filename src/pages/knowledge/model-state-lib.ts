/** Knowledge binds one shared editable owner to field projections on the borrowed
 * Runtime. The domain writer owns receipts; creation freezes its persisted POST
 * attempt before dispatch, independently of UI publication authority. */
import { useEffect, useState, useRef, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { selectExternalStore } from '@ultrabricks/state-lib';
import { api } from '@/shared/api/client';
import { useKnowledgeRecovery, type Choice } from '@/shared/lib/knowledge-recovery';
import { useUiRuntime, useExternalValue, useLocalState } from '@/shared/lib/state';
import { createKnowledgeEditor } from './editor';
import { writeKnowledge } from './writer';
import { restore, type Kind, type Knowledge } from './domain';
export function useKnowledgeDraft(kind: Kind, key: string, row?: Knowledge) {
  const persistence = useKnowledgeRecovery(),
    runtime = useUiRuntime();
  const client = useQueryClient(),
    navigate = useNavigate();
  const [archiving, setArchiving] = useLocalState(false),
    [archiveError, setArchiveError] = useLocalState(''),
    [receiptWarning, setReceiptWarning] = useLocalState(false);
  const lifetime = useRef({ active: true, archiving: false });
  const storageFailed = useCallback(() => {
    setReceiptWarning(true);
  }, [setReceiptWarning]);
  const [held] = useState(() => {
    const controller = createKnowledgeEditor({
      kind,
      initial: row,
      ...(runtime ? { runtime } : {}),
      restore: () => (persistence.getItem(key) === null ? null : restore(persistence, key, row)),
      persist: (draft, dirty) => {
        if (dirty) persistence.setItem(key, JSON.stringify(draft));
        else persistence.removeItem(key);
      },
      save: async (sent) => {
        const result = await writeKnowledge({
          kind,
          rowId: row?.id,
          sent,
          key,
          recovery: persistence,
          client,
          storageFailed,
        });
        return result;
      },
    });
    const feedback = selectExternalStore(
      controller,
      ({ draft, ...status }) => ({
        ...status,
        draft: {
          project_id: draft.value.project_id,
          initiative_id: draft.value.initiative_id,
          status: draft.value.status,
          owner_id: draft.value.owner_id,
          project_ids: draft.value.project_ids,
          target_date: draft.value.target_date,
          version: draft.value.version,
          attempt: draft.value.attempt,
        },
        hasTitle: Boolean(draft.value.title.trim()),
      }),
      (a, b) =>
        a.dirty === b.dirty &&
        a.busy === b.busy &&
        a.error === b.error &&
        a.conflict === b.conflict &&
        a.storageError === b.storageError &&
        a.draft.project_id === b.draft.project_id &&
        a.draft.initiative_id === b.draft.initiative_id &&
        a.draft.status === b.draft.status &&
        a.draft.owner_id === b.draft.owner_id &&
        a.draft.project_ids === b.draft.project_ids &&
        a.draft.target_date === b.draft.target_date &&
        a.draft.version === b.draft.version &&
        a.draft.attempt === b.draft.attempt &&
        a.hasTitle === b.hasTitle,
    );
    return {
      controller,
      feedback,
      text: {
        fields: {
          title: selectExternalStore(controller, (s) => s.draft.value.title),
          description: selectExternalStore(controller, (s) => s.draft.value.body),
        },
      },
    };
  });
  const { controller } = held;
  const snapshot = useExternalValue(held.feedback);
  const rowId = row?.id;
  const save = useCallback(async () => {
    if (lifetime.current.archiving) return null;
    const result = await controller.save();
    if (result && lifetime.current.active) {
      setArchiveError('');
      if (!rowId) void navigate('/' + kind + '/' + result.id, { replace: true });
    }
    return result;
  }, [controller, navigate, kind, rowId, setArchiveError]);
  useEffect(() => {
    const owner = lifetime.current;
    owner.active = true;
    controller.activate();
    return () => {
      owner.active = false;
      controller.deactivate();
    };
  }, [controller]);
  useEffect(() => {
    if (row) controller.observe(row);
  }, [controller, row]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (controller.getSnapshot().dirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [controller]);
  async function archive(archived: boolean) {
    const current = controller.getSnapshot();
    if (!row || current.busy || current.dirty || lifetime.current.archiving) return;
    if (
      archived &&
      !window.confirm(
        'Archive this ' +
          (kind === 'documents' ? 'document' : 'initiative') +
          '? It can be restored later.',
      )
    )
      return;
    lifetime.current.archiving = true;
    setArchiving(true);
    try {
      await api('/v1/' + kind + '/' + row.id, {
        method: 'PATCH',
        json: { archived, version: current.draft.value.version },
      });
      void client.invalidateQueries({ queryKey: [kind] });
      if (lifetime.current.active) void navigate('/' + kind);
    } catch (failure) {
      if (lifetime.current.active)
        setArchiveError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      lifetime.current.archiving = false;
      if (lifetime.current.active) setArchiving(false);
    }
  }
  return {
    ...snapshot,
    busy: snapshot.busy || archiving,
    storageError: snapshot.storageError || receiptWarning,
    error: snapshot.error || archiveError,
    archiving,
    archive,
    text: held.text,
    retryStorage: () => {
      persistence.retry(key);
      controller.retryStorage();
      setReceiptWarning(persistence.warnings().length > 0);
    },
    recover: (choice: Choice) => {
      if (lifetime.current.archiving || (!row && controller.getSnapshot().draft.value.attempt))
        return;
      choice.restore();
      controller.change(restore(persistence, key, row));
    },
    change: controller.change,
    save,
    beginEdit: controller.beginEdit,
    endEdit: controller.endEdit,
    retryConflict: () => {
      void controller.resolveConflict();
    },
    useServer: () => {
      if (window.confirm('Replace your local changes with the shown server version?'))
        controller.discard();
    },
  };
}
export function useKnowledgeCreate(kind: Kind, key: string) {
  return useKnowledgeDraft(kind, key);
}
