/** Native React editor retains its own mutation and publication lifecycle. */
import { useLocalState } from '../../shared/lib/state';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, ApiError, errorMessage } from '@/shared/api/client';
import { writeKnowledge } from './writer';
import { useKnowledgeRecovery, type Choice } from '@/shared/lib/knowledge-recovery';
import {
  fromServer,
  isKnowledge,
  knowledgeInput,
  restore,
  type Kind,
  type Knowledge,
  type KnowledgeDraft,
} from './domain';
export function useKnowledgeDraft(kind: Kind, key: string, row?: Knowledge) {
  const draftPersistence = useKnowledgeRecovery();
  useSyncExternalStore(
    draftPersistence.subscribe,
    draftPersistence.getSnapshot,
    draftPersistence.getSnapshot,
  );
  const [draft, setDraft] = useLocalState(() => restore(draftPersistence, key, row)),
    [dirty, setDirty] = useLocalState(() => draftPersistence.getItem(key) !== null);
  const [archiving, setArchiving] = useLocalState(false);
  const [busy, setBusy] = useLocalState(false),
    [error, setError] = useLocalState(''),
    [storageError, setStorageError] = useLocalState(false),
    [conflict, setConflict] = useLocalState<Knowledge | null>(null);
  const current = useRef(draft),
    mounted = useRef(true),
    locked = useRef(false),
    requested = useRef(false),
    editing = useRef(false),
    dirtyRef = useRef(dirty);
  const client = useQueryClient(),
    navigate = useNavigate();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const change = useCallback(
    (patch: Partial<KnowledgeDraft>) => {
      const next = { ...current.current, ...patch, revision: crypto.randomUUID() };
      current.current = next;
      dirtyRef.current = true;
      setDraft(next);
      setDirty(true);
      try {
        draftPersistence.setItem(key, JSON.stringify(next));
      } catch {
        setStorageError(true);
      }
    },
    [draftPersistence, key, setDraft, setDirty, setStorageError],
  );
  useEffect(() => {
    if (row && !dirtyRef.current && !locked.current && !editing.current) {
      const next = fromServer(row);
      current.current = next;
      setDraft(next);
    }
  }, [row, setDraft]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  async function save() {
    if (row && !dirtyRef.current) return;
    requested.current = true;
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      do {
        requested.current = false;
        if (!current.current.title.trim()) {
          setError('Give this object a title. Your draft is retained.');
          break;
        }
        if (current.current.body.length > (kind === 'documents' ? 500000 : 100000)) {
          setError(
            'This description exceeds the size limit. Your text is retained; shorten it before saving.',
          );
          break;
        }
        let sent = { ...current.current };
        const input = knowledgeInput(kind, sent);
        if (!row && !sent.attempt) {
          change({ attempt: { key: crypto.randomUUID(), input } });
          sent = { ...current.current };
        }
        try {
          const result = await writeKnowledge({
            kind,
            rowId: row?.id,
            sent,
            key,
            recovery: draftPersistence,
            client,
            storageFailed: () => {
              if (mounted.current) setStorageError(true);
            },
          });
          if (!mounted.current) break;
          if (current.current.revision === sent.revision) {
            const next = fromServer(result);
            current.current = next;
            dirtyRef.current = false;
            setDraft(next);
            setDirty(false);
          } else change({ version: result.version });
          setError('');
          setConflict(null);
          if (!row) {
            void navigate('/' + kind + '/' + result.id, { replace: true });
            break;
          }
        } catch (failure) {
          if (!mounted.current) break;
          setError(errorMessage(failure));
          if (
            failure instanceof ApiError &&
            failure.status === 409 &&
            isKnowledge(failure.details?.current)
          )
            setConflict(failure.details.current);
          if (
            !row &&
            failure instanceof ApiError &&
            failure.status >= 400 &&
            failure.status < 500 &&
            ![408, 409, 429].includes(failure.status)
          )
            change({ attempt: undefined });
          break;
        }
      } while (requested.current);
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function archive(archived: boolean) {
    if (!row || locked.current || dirtyRef.current) return;
    if (
      archived &&
      !window.confirm(
        'Archive this ' +
          (kind === 'documents' ? 'document' : 'initiative') +
          '? It can be restored later.',
      )
    )
      return;
    locked.current = true;
    setBusy(true);
    setArchiving(true);
    try {
      await api('/v1/' + kind + '/' + row.id, {
        method: 'PATCH',
        json: { archived, version: current.current.version },
      });
      void client.invalidateQueries({ queryKey: [kind] });
      if (mounted.current) void navigate('/' + kind);
    } catch (failure) {
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      locked.current = false;
      if (mounted.current) {
        setBusy(false);
        setArchiving(false);
      }
    }
  }
  return {
    hasTitle: Boolean(draft.title.trim()),
    text: { title: draft.title, description: draft.body },
    recovery: draftPersistence.choices(key),
    storageWarnings: draftPersistence.warnings(),
    retryStorage: () => {
      draftPersistence.retry(key);
      setStorageError(draftPersistence.warnings().length > 0);
    },
    recover: (choice: Choice) => {
      if (archiving || (!row && current.current.attempt)) return;
      choice.restore();
      const next = restore(draftPersistence, key, row);
      current.current = next;
      dirtyRef.current = true;
      setDraft(next);
      setDirty(true);
    },
    archive,
    archiving,
    draft,
    dirty,
    busy,
    error,
    storageError,
    conflict,
    change,
    save,
    beginEdit: () => {
      editing.current = true;
    },
    endEdit: () => {
      editing.current = false;
    },
    retryConflict: () => {
      if (conflict) {
        change({ version: conflict.version });
        setConflict(null);
        void save();
      }
    },
    useServer: () => {
      if (!conflict || !window.confirm('Replace your local changes with the shown server version?'))
        return;
      const next = fromServer(conflict);
      current.current = next;
      setDraft(next);
      dirtyRef.current = false;
      setDirty(false);
      draftPersistence.removeItem(key);
      setConflict(null);
      setError('');
    },
  };
}

export function useKnowledgeCreate(kind: Kind, key: string) {
  return useKnowledgeDraft(kind, key);
}
