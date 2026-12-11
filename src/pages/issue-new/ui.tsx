import { hasShortcutOverlay } from '@/shared/lib/shortcuts';
import { draftPersistence } from '@/shared/lib/draft-persistence';
import { IssueProperties } from '@/features/issue-properties';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, Layers } from 'lucide-react';
import type { Issue, IssueCreate, Catalog } from '@tickets/contracts';
import { useCatalog, useMe } from '@/entities/workspace';
import { api, errorMessage, isCreateValidationError } from '@/shared/api/client';
import { Button, DocumentText, ErrorState, Loading, useDescriptionEditorReady } from '@/shared/ui';
import { newIssueDraft, createIssueInput, issueDraftKey, type Draft } from './model';

export function NewIssuePage() {
  const location = useLocation();
  // The properties sit below a restored draft's description: open the draft with its editor.
  const editorReady = useDescriptionEditorReady();
  return editorReady ? <IssueDraftPage key={location.key} /> : <Loading />;
}
function readSavedDraft(key: string, incoming: Partial<IssueCreate>) {
  try {
    const saved = JSON.parse(draftPersistence.getItem(key) ?? 'null') as Draft | null;
    if (
      saved &&
      typeof saved.title === 'string' &&
      saved.title.length <= 300 &&
      typeof saved.description === 'string' &&
      saved.description.length <= 100000 &&
      Array.isArray(saved.label_ids)
    )
      return saved;
  } catch {
    /* Use an empty private draft when storage is unavailable. */
  }
  return newIssueDraft(incoming);
}
function creationContext(catalog: Catalog | undefined, draft: Draft) {
  if (draft.attempt)
    return { team: draft.attempt.input.team_id, status: draft.attempt.input.status_id ?? '' };
  const team = draft.team_id || catalog?.teams[0]?.id || '';
  const status =
    draft.status_id ||
    catalog?.statuses.find((s) => s.team_id === team && s.category === 'unstarted')?.id ||
    catalog?.statuses.find((s) => s.team_id === team)?.id ||
    '';
  return { team, status };
}
function creationTeamName(catalog: Catalog | undefined, team: string, submitted: boolean) {
  return (
    catalog?.teams.find((item) => item.id === team)?.name ??
    (submitted ? 'Submitted team unavailable' : 'Workspace')
  );
}
function CreationFeedback({
  storageError,
  storageWarning,
  attempt,
  pending,
  error,
}: {
  storageError: boolean;
  storageWarning?: string;
  attempt: boolean;
  pending: boolean;
  error: unknown;
}) {
  return (
    <>
      {storageError && (
        <ErrorState message="Browser storage is unavailable. Keep this page open to retain your draft. Creation is paused until the retry key can be saved; retry creation when storage is available." />
      )}
      {!storageError && storageWarning && (
        <output className="section-hint">
          {storageWarning}{' '}
          {attempt &&
            'Keep this tab open and retry creation here; closing it can lose the only retry key.'}
        </output>
      )}
      {error != null && <ErrorState message={errorMessage(error)} />}
      {attempt && !pending && !storageError && (
        <p className="section-hint">
          The request may already have succeeded. Retry sends the same request safely; editing is
          paused to prevent duplicate tasks.
        </p>
      )}
    </>
  );
}
function IssueDraftPage() {
  const { data: catalog } = useCatalog(),
    { data: me } = useMe(),
    navigate = useNavigate(),
    location = useLocation();
  const client = useQueryClient();
  const incoming = (location.state?.defaults ?? {}) as Partial<IssueCreate>;
  const key = issueDraftKey(me?.workspace_id ?? '', me?.id ?? '', incoming);
  const [draft, setDraft] = useState<Draft>(() => readSavedDraft(key, incoming));
  useSyncExternalStore(draftPersistence.subscribe, draftPersistence.getSnapshot);
  const storageWarning = draftPersistence.warning(key);
  const [storageError, setStorageError] = useState(false),
    lock = useRef(false),
    current = useRef(draft);
  const readOnly = me?.role === 'viewer';
  const { team, status } = creationContext(catalog, draft);
  const displayed = draft.attempt ? newIssueDraft(draft.attempt.input) : draft;
  function change(patch: Partial<Draft>) {
    const next = { ...current.current, ...patch };
    current.current = next;
    setDraft(next);
    try {
      draftPersistence.setItem(key, JSON.stringify(next));
      setStorageError(false);
      return true;
    } catch {
      setStorageError(true);
      return false;
    }
  }
  const mutation = useMutation({
    mutationFn: ({
      attempt,
      savedDraft,
    }: {
      attempt: NonNullable<Draft['attempt']>;
      savedDraft: string;
    }) => {
      if (!draftPersistence.isStored(key, savedDraft)) {
        setStorageError(true);
        throw new Error(
          'Creation is paused until this exact request can be saved in browser storage. Keep this page open and retry creation when storage is available.',
        );
      }
      return api<Issue>('/v1/issues', {
        method: 'POST',
        json: attempt.input,
        headers: { 'idempotency-key': attempt.key },
      });
    },
    onSuccess: (issue) => {
      try {
        draftPersistence.removeItem(key);
      } catch {}
      void client.invalidateQueries({ queryKey: ['issues'] });
      void client.invalidateQueries({ queryKey: ['projects'] });
      void navigate('/tasks/' + issue.id, {
        replace: true,
        state: { from: location.state?.from ?? '/tasks' },
      });
    },
  });
  const frozen = mutation.isPending || Boolean(draft.attempt);
  async function create() {
    if (lock.current || readOnly || hasShortcutOverlay() || !team || !current.current.title.trim())
      return;
    lock.current = true;
    const d = current.current;
    const attempt = d.attempt ?? {
      key: crypto.randomUUID(),
      input: createIssueInput(d, team, status),
    };
    if (!change({ attempt })) {
      lock.current = false;
      return;
    }
    try {
      await mutation.mutateAsync({ attempt, savedDraft: JSON.stringify(current.current) });
    } catch (e) {
      if (isCreateValidationError(e)) change({ attempt: undefined });
    } finally {
      lock.current = false;
    }
  }
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (!e.defaultPrevented && !e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        void create();
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  });
  return (
    <section className="issue-detail-panel new-issue-page" aria-label="New task">
      <header className="issue-detail-toolbar" data-page-header>
        <div className="breadcrumb">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Back to tasks"
            onClick={() => navigate(location.state?.from ?? '/tasks')}
          >
            <ChevronLeft size={16} />
          </Button>
          <Layers size={14} />
          <span>{creationTeamName(catalog, team, Boolean(draft.attempt))}</span>
          <span className="muted">/</span>
          <span>New {draft.kind}</span>
        </div>
        <div className="toolbar-actions">
          <span className="muted draft-save-status">Private draft</span>
          <Button
            variant="default"
            size="sm"
            disabled={readOnly || mutation.isPending || !draft.title.trim() || !team}
            onClick={() => void create()}
          >
            {mutation.isPending ? 'Creating…' : draft.attempt ? 'Retry creation' : 'Create task'}
          </Button>
        </div>
      </header>
      <div className="detail-layout">
        <div className="detail-main">
          <DocumentText
            title={draft.title}
            description={draft.description}
            onChange={(field, value) => change({ [field]: value })}
            readOnly={readOnly || frozen}
          />
          <CreationFeedback
            storageError={storageError}
            storageWarning={storageWarning}
            attempt={Boolean(draft.attempt)}
            pending={mutation.isPending}
            error={mutation.error}
          />
          <p className="document-create-hint">
            ⌘ / Ctrl Enter to create · Private drafts use this browser’s storage.
          </p>
        </div>
        <aside className="detail-properties" aria-label="Task properties">
          <IssueProperties
            value={{ ...displayed, team_id: team, status_id: status }}
            submitted={Boolean(draft.attempt)}
            disabled={frozen || readOnly}
            onChange={(patch) => change(patch)}
            onTeamChange={(id) =>
              change({
                team_id: id,
                status_id: '',
                project_id: null,
                cycle_id: null,
                milestone_id: null,
              })
            }
          />
        </aside>
      </div>
    </section>
  );
}
