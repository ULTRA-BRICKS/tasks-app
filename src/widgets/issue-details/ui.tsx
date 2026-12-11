import { draftPersistence, type RecoveryDraft } from '@/shared/lib/draft-persistence';
import { invalidateTaskDetails } from '@/shared/lib/task-query-aliases';
import { copyActions } from '@/shared/lib/copy-formats';
import { ImportedSourceLink } from '@/shared/ui';
import { IssueProperties } from '@/features/issue-properties';
import { useState, useRef } from 'react';
import { useTaskUnavailable, assertTaskAvailable } from '@/shared/lib/task-availability';
import { useQueryClient, useMutation } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  X,
  Link2,
  Copy,
  Check,
  Plus,
  Paperclip,
  Archive,
  Bell,
  BellOff,
  ExternalLink,
  ChevronLeft,
  Layers,
} from 'lucide-react';
import type { IssueDetail, IssuePatch, Issue, Catalog } from '@tickets/contracts';
import { useIssue, StatusIcon, priorities } from '@/entities/issue';
import { useCatalog, useMe, moduleEnabled, PersonChip } from '@/entities/workspace';
import { useIssueUpdate, useIssueWriteBusy, useInlineDocument } from '@/features/issue-edit';
import { CreateIssue } from '@/features/issue-create';
import {
  Button,
  ActionMenu,
  Input,
  Textarea,
  Picker,
  Markdown,
  DocumentText,
  ErrorState,
  Loading,
  Modal,
  useDescriptionEditorReady,
  TaskImageAssetsProvider,
} from '@/shared/ui';
import { api, errorMessage, ApiError } from '@/shared/api/client';
import { formatDate } from '@/shared/lib/date';
import { ActivityFeed } from './activity-feed';
function taskReadMessage(error: unknown) {
  return error instanceof ApiError && error.status === 404
    ? 'Task unavailable. Your local draft is kept; editing is paused until the task can be confirmed.'
    : 'Could not refresh this task. Showing the last confirmed version; your draft is kept. ' +
        errorMessage(error);
}
function pausedTaskMessage(error: unknown) {
  return error != null && !(error instanceof ApiError && error.status === 404)
    ? 'Could not refresh this task; editing is still paused. Your local draft is kept. ' +
        errorMessage(error)
    : 'Task unavailable. Your local draft is kept; editing is paused until the task can be confirmed.';
}
function TaskReadFeedback({
  error,
  unavailable,
  checking,
  retry,
}: {
  error: unknown;
  unavailable: boolean;
  checking: boolean;
  retry: () => void;
}) {
  if (error == null && !unavailable) return null;
  return (
    <ErrorState
      message={
        checking
          ? unavailable
            ? 'Checking task… Your local draft is kept; editing remains paused.'
            : 'Checking task… Your local draft is kept.'
          : unavailable
            ? pausedTaskMessage(error)
            : taskReadMessage(error)
      }
      retry={checking ? undefined : retry}
    />
  );
}
export function IssueDetails({ id, onClose }: { id: string; onClose: () => void }) {
  const query = useIssue(id);
  const lookupUnavailable = useTaskUnavailable(id);
  const canonicalUnavailable = useTaskUnavailable(query.data?.id ?? id);
  const unavailable = lookupUnavailable || canonicalUnavailable;
  // The properties and activity sit below the description: reveal the task with its editor.
  const editorReady = useDescriptionEditorReady();
  return (
    <section className="issue-detail-panel" aria-label="Task details">
      {query.isPending || (query.data && !editorReady) ? (
        <Loading label="Loading task" />
      ) : query.error && !query.data ? (
        <>
          <Button variant="ghost" onClick={onClose}>
            <ChevronLeft size={15} />
            Back to tasks
          </Button>
          <ErrorState message={errorMessage(query.error)} retry={() => void query.refetch()} />
        </>
      ) : query.data ? (
        <>
          <TaskReadFeedback
            error={query.error}
            unavailable={unavailable}
            checking={query.isFetching}
            retry={() => void query.refetch()}
          />
          <Editor
            key={query.data.id}
            issue={query.data}
            lookupId={id}
            onClose={onClose}
            unavailable={unavailable}
          />
        </>
      ) : null}
    </section>
  );
}
type TaskActionInput =
  | { kind: 'relation'; target: string; relationType: string }
  | { kind: 'subscription' | 'export' }
  | { kind: 'unlink'; data: string };
function useTaskAction(issue: IssueDetail, lookupId: string, onRelationCreated: () => void) {
  const client = useQueryClient();
  const pendingRelation = useRef<Extract<TaskActionInput, { kind: 'relation' }> | null>(null);
  const mutation = useMutation({
    mutationFn: async (input: TaskActionInput) => {
      assertTaskAvailable(client, issue.id);
      assertTaskAvailable(client, lookupId);
      if (input.kind === 'subscription')
        return api(`/v1/issues/${issue.id}/subscription`, {
          method: issue.subscribed ? 'DELETE' : 'POST',
        });
      if (input.kind === 'relation') {
        const other = await api<Issue>('/v1/issues/' + encodeURIComponent(input.target));
        assertTaskAvailable(client, issue.id);
        assertTaskAvailable(client, lookupId);
        return api(`/v1/issues/${issue.id}/relations`, {
          method: 'POST',
          json: { target_id: other.id, type: input.relationType },
        });
      }
      if (input.kind === 'unlink') return api('/v1/relations/' + input.data, { method: 'DELETE' });
      if (input.kind === 'export')
        return api(`/v1/issues/${issue.id}/export/github`, { method: 'POST' });
    },
    onSuccess: (_result, variables) => {
      void invalidateTaskDetails(client, issue.id);
      void client.invalidateQueries({ queryKey: ['notifications'] });
      if (variables.kind === 'relation') {
        onRelationCreated();
      }
    },
    onSettled: (_result, _error, variables) => {
      if (pendingRelation.current === variables) pendingRelation.current = null;
    },
  });
  return {
    ...mutation,
    pendingRelation,
    mutate: (input: TaskActionInput) => {
      if (pendingRelation.current) return;
      // Protect dismissal synchronously, before TanStack's pending notification renders.
      if (input.kind === 'relation') pendingRelation.current = input;
      mutation.mutate(input);
    },
  };
}
function TaskHeader({
  catalog,
  issue,
  draft,
  onError,
  onClose,
}: {
  catalog: Catalog | undefined;
  issue: IssueDetail;
  draft: { title: string; description: string };
  onError: (message: string) => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <header className="issue-detail-toolbar" data-page-header>
      <div className="breadcrumb">
        <Layers size={14} />
        <span>{catalog?.teams.find((t) => t.id === issue.team_id)?.name}</span>
        <span className="muted">/</span>
        <span>{issue.key}</span>
      </div>
      <div className="toolbar-actions">
        <ActionMenu
          label="Task actions"
          items={copyActions({
            title: draft.title,
            body: draft.description,
            key: issue.key,
            path: '/tasks/' + issue.id,
            kind: issue.kind === 'epic' ? 'epic' : 'task',
          })}
        />
        <Button
          variant="ghost"
          size="icon"
          aria-label="Copy task link"
          onClick={() => {
            void navigator.clipboard
              .writeText(window.location.origin + '/tasks/' + issue.id)
              .then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              })
              .catch(() =>
                onError('Clipboard is unavailable. Copy the address from your browser.'),
              );
          }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </Button>
        <Button variant="ghost" size="icon" aria-label="Close task" onClick={onClose}>
          <X size={17} />
        </Button>
      </div>
    </header>
  );
}
function blockedPropertyMessage(patch: Omit<IssuePatch, 'version'>, documentSaved: boolean) {
  const priority = priorities.find((item) => item.value === String(patch.priority))?.label;
  const change = priority
    ? `Priority was not changed to ${priority}. Refresh the task, then choose ${priority} again.`
    : 'The selected property was not changed. Refresh the task, then choose the value again.';
  return (documentSaved ? 'Title and description saved. ' : '') + change;
}
function Editor({
  issue,
  lookupId,
  onClose,
  unavailable,
}: {
  issue: IssueDetail;
  lookupId: string;
  onClose: () => void;
  unavailable: boolean;
}) {
  const { data: catalog } = useCatalog(),
    { data: me } = useMe(),
    client = useQueryClient();
  const draftKey = `ticket-draft:${me?.id}:${issue.workspace_id}:${issue.id}`;

  const document = useInlineDocument(issue, draftKey, unavailable, lookupId);
  const draft = document.draft,
    dirty = document.dirty;
  const [relationOpen, setRelationOpen] = useState(false),
    [target, setTarget] = useState(''),
    [relationType, setRelationType] = useState('blocks'),
    [subissue, setSubissue] = useState(false),
    [localError, setLocalError] = useState<string | null>(null);
  const mutation = useIssueUpdate(),
    busy = useIssueWriteBusy(),
    readOnly = unavailable || me?.role === 'viewer';
  const propertyLock = useRef(false);
  const [propertyPending, setPropertyPending] = useState(false);
  const propertiesDisabled = readOnly || busy || propertyPending;
  async function update(patch: Omit<IssuePatch, 'version'>) {
    if (propertiesDisabled || propertyLock.current) return;
    propertyLock.current = true;
    setPropertyPending(true);
    setLocalError(null);
    const documentHadChanges = document.dirty;
    let documentSaved = false;
    try {
      const current = await document.flush();
      if (current) {
        documentSaved = documentHadChanges;
        await mutation.mutateAsync({ issue: current, patch, lookupId });
      }
    } catch (e) {
      setLocalError(
        e instanceof ApiError && e.code === 'TASK_UNAVAILABLE'
          ? blockedPropertyMessage(patch, documentSaved)
          : errorMessage(e),
      );
    } finally {
      propertyLock.current = false;
      setPropertyPending(false);
    }
  }
  function discard() {
    if (!dirty || window.confirm('Discard the local title and description edits?'))
      document.discard();
  }
  const action = useTaskAction(issue, lookupId, () => {
    setRelationOpen(false);
    setTarget('');
  });
  async function attach(file: File) {
    let reservation:
      | {
          id: string;
          upload_url: string;
        }
      | undefined;
    try {
      setLocalError(null);
      if (file.size > 3 * 1024 * 1024)
        throw new Error('The first release accepts files up to 3 MiB.');
      const mime =
        file.type ||
        (/\.md$/i.test(file.name)
          ? 'text/markdown'
          : /\.txt$/i.test(file.name)
            ? 'text/plain'
            : 'application/octet-stream');
      reservation = await api(`/v1/issues/${issue.id}/attachments`, {
        method: 'POST',
        json: { filename: file.name, mime, bytes: file.size },
      });
      await api(reservation!.upload_url.replace(/^\/api/, ''), {
        method: 'PUT',
        body: file,
        headers: { 'content-type': 'application/octet-stream' },
      });
      await invalidateTaskDetails(client, issue.id);
    } catch (e) {
      if (reservation)
        await api(`/v1/attachments/${reservation.id}`, { method: 'DELETE' }).catch(() => {});
      setLocalError(errorMessage(e));
    }
  }
  const [displayedAttachments, setDisplayedAttachments] = useState<string[]>([]);
  const embedded = new Set(displayedAttachments);
  const remainingAttachments = issue.attachments.filter((file) => !embedded.has(file.id));
  return (
    <TaskImageAssetsProvider
      issueId={issue.id}
      attachments={issue.attachments}
      importedImages={issue.imported_images}
      onDisplayedAttachments={setDisplayedAttachments}
    >
      <TaskHeader
        catalog={catalog}
        issue={issue}
        draft={draft}
        onError={setLocalError}
        onClose={onClose}
      />
      <div className="detail-layout">
        <div className="detail-main">
          <DocumentText
            title={draft.title}
            description={draft.description}
            onChange={document.change}
            onCommit={document.commit}
            onEditStart={document.beginEdit}
            onEditEnd={document.endEdit}
            readOnly={readOnly}
          />
          <DocumentFeedback
            document={document}
            issue={issue}
            readOnly={readOnly}
            discard={discard}
          />
          {(localError || mutation.error) && (
            <ErrorState message={localError || errorMessage(mutation.error)} />
          )}
          <SubTasks issue={issue} readOnly={readOnly} onAdd={() => setSubissue(true)} />
          <TaskRelationships
            issue={issue}
            readOnly={readOnly}
            action={action}
            onLink={() => setRelationOpen(true)}
          />
          {moduleEnabled(catalog, 'attachments') && (
            <TaskAttachments files={remainingAttachments} readOnly={readOnly} attach={attach} />
          )}
          {issue.links.length > 0 && (
            <section className="detail-section">
              <h3>External links</h3>
              {issue.links.map((l) => (
                <ImportedSourceLink className="attachment-row" key={l.id} url={l.url}>
                  <ExternalLink size={14} />
                  <span>{l.title}</span>
                </ImportedSourceLink>
              ))}
            </section>
          )}
          <TaskActivity
            issue={issue}
            readOnly={readOnly}
            action={action}
            unavailable={unavailable}
          />
        </div>
        <aside className="detail-properties" aria-label="Task properties">
          <IssueProperties
            value={issue}
            onChange={(patch) => void update(patch)}
            disabled={propertiesDisabled}
          />
          <div className="property-section-title">More</div>
          <Button
            size="sm"
            variant="ghost"
            disabled={propertiesDisabled}
            onClick={() => {
              if (
                window.confirm(
                  issue.archived_at ? 'Restore this task from the archive?' : 'Archive this task?',
                )
              )
                void update({ archived: !issue.archived_at });
            }}
          >
            <Archive size={14} />
            {issue.archived_at ? 'Unarchive task' : 'Archive task'}
          </Button>
          {moduleEnabled(catalog, 'github') && ['owner', 'admin'].includes(me?.role ?? '') && (
            <Button
              size="sm"
              variant="ghost"
              disabled={readOnly || action.isPending}
              onClick={() => {
                if (
                  window.confirm('Queue export of this task to the configured GitHub repository?')
                )
                  action.mutate({ kind: 'export' });
              }}
            >
              <ExternalLink size={14} />
              Export to GitHub
            </Button>
          )}
          <p className="property-footnote">
            Created {formatDate(issue.created_at, true)}
            <br />
            Updated {formatDate(issue.updated_at, true)}
            <br />
            Version {issue.version}
          </p>
        </aside>
      </div>
      <TaskRelationDialog
        open={relationOpen}
        onOpenChange={setRelationOpen}
        readOnly={readOnly}
        unavailable={unavailable}
        target={target}
        onTargetChange={setTarget}
        relationType={relationType}
        onTypeChange={setRelationType}
        action={action}
      />
      {subissue && (
        <CreateIssue
          open={subissue}
          onOpenChange={setSubissue}
          defaults={{ team_id: issue.team_id, parent_id: issue.id, project_id: issue.project_id }}
        />
      )}
    </TaskImageAssetsProvider>
  );
}

type TaskAction = {
  isPending: boolean;
  error: unknown;
  variables?: TaskActionInput;
  pendingRelation: { current: Extract<TaskActionInput, { kind: 'relation' }> | null };
  mutate: (input: TaskActionInput) => void;
};
function taskActionWaitLabel(action?: TaskActionInput) {
  if (action?.kind === 'subscription') return 'Waiting for the subscription change.';
  if (action?.kind === 'export') return 'Waiting for the GitHub export request.';
  if (action?.kind === 'unlink') return 'Waiting for the existing link to be removed.';
  return 'Waiting for another task action to finish.';
}
function TaskRelationDialog({
  open,
  onOpenChange,
  readOnly,
  unavailable,
  target,
  onTargetChange,
  relationType,
  onTypeChange,
  action,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  readOnly: boolean;
  unavailable: boolean;
  target: string;
  onTargetChange: (value: string) => void;
  relationType: string;
  onTypeChange: (value: string) => void;
  action: TaskAction;
}) {
  const submission =
    action.isPending && action.variables?.kind === 'relation' ? action.variables : null;
  const relationship = submission
    ? (
        {
          blocks: 'This task blocks',
          related: 'Related to',
          duplicates: 'This task duplicates',
        } as Record<string, string>
      )[submission.relationType]
    : '';
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Link a task"
      dismissible={() => action.pendingRelation.current === null}
    >
      {submission && (
        <output>
          Linking {submission.target}. Relationship: {relationship}. Wait for the result before
          closing this dialog.
        </output>
      )}
      {action.isPending && !submission && !readOnly && (
        <output>{taskActionWaitLabel(action.variables)} You can close this dialog.</output>
      )}
      {readOnly && !submission && (
        <output>
          {unavailable
            ? 'Linking is paused because this task cannot be confirmed. Your target and relationship direction are kept. Close this dialog and retry the task refresh.'
            : 'You no longer have permission to link tasks. Your target and relationship direction are kept. Ask a workspace administrator to review your access.'}
        </output>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!readOnly && !action.isPending)
            action.mutate({ kind: 'relation', target: target.trim(), relationType });
        }}
        className="stack-form"
      >
        <Picker
          disabled={readOnly || action.isPending}
          aria-label="Relationship type"
          value={relationType}
          onChange={onTypeChange}
          options={[
            { value: 'blocks', label: 'This task blocks' },
            { value: 'related', label: 'Related to' },
            { value: 'duplicates', label: 'This task duplicates' },
          ]}
        />
        <Input
          data-autofocus
          disabled={readOnly || action.isPending}
          aria-label="Target task key"
          placeholder="TKT-42"
          value={target}
          onChange={(e) => onTargetChange(e.target.value)}
          required
        />
        {action.error != null && action.variables?.kind === 'relation' && (
          <ErrorState message={errorMessage(action.error)} />
        )}
        <Button
          variant="default"
          type="submit"
          disabled={readOnly || !target.trim() || action.isPending}
        >
          Link task
        </Button>
      </form>
    </Modal>
  );
}
function DocumentFeedback({
  document,
  issue,
  readOnly,
  discard,
}: {
  document: ReturnType<typeof useInlineDocument>;
  issue: IssueDetail;
  readOnly: boolean;
  discard: () => void;
}) {
  const { draft, dirty } = document;
  return (
    <>
      {dirty && (
        <output className="draft-banner">
          Local draft preserved.
          {draft.version !== issue.version
            ? ' A newer server version exists. Saving will require reconciliation.'
            : ''}
          <Button size="sm" variant="ghost" onClick={discard}>
            Discard draft
          </Button>
        </output>
      )}
      {(document.busy || document.error || document.storageError) && (
        <div className="document-feedback" aria-live="polite">
          {document.busy && <span className="muted">Saving…</span>}
          {document.error && (
            <>
              <ErrorState message={document.error} />
              {!document.conflict && (
                <Button
                  disabled={readOnly || document.busy}
                  variant="ghost"
                  size="sm"
                  onClick={document.retry}
                >
                  Retry save
                </Button>
              )}
            </>
          )}
          {document.storageError && (
            <ErrorState message="Browser storage is unavailable. Keep this page open until your edits are saved." />
          )}
        </div>
      )}
      {document.conflict && (
        <section className="document-feedback" aria-label="Resolve task conflict">
          <h3>A newer server version exists</h3>
          <p>
            Your draft is kept. Server version {document.conflict.version}:{' '}
            <strong>{document.conflict.title}</strong>
          </p>
          <Markdown>{document.conflict.description}</Markdown>
          <Button disabled={document.busy} onClick={discard}>
            Use server version
          </Button>
          <Button
            disabled={readOnly || document.busy}
            variant="ghost"
            onClick={() => {
              if (
                window.confirm(
                  'Replace the server title and description with your local draft? Newer concurrent edits will still cause a conflict.',
                )
              )
                document.resolveConflict();
            }}
          >
            Keep my task draft
          </Button>
        </section>
      )}
    </>
  );
}
function TaskRelationships({
  issue,
  readOnly,
  action,
  onLink,
}: {
  issue: IssueDetail;
  readOnly: boolean;
  action: TaskAction;
  onLink: () => void;
}) {
  return (
    <section className={'detail-section' + (issue.relations.length ? '' : ' empty-detail-section')}>
      <header>
        <h3>
          Relationships <span>{issue.relations.length}</span>
        </h3>
        <Button size="sm" variant="ghost" onClick={onLink} disabled={readOnly}>
          <Link2 size={14} />
          Link task
        </Button>
      </header>
      {issue.relations.map((r) => {
        const outbound = r.source_id === issue.id,
          other = outbound ? r.target_id : r.source_id,
          label =
            r.type === 'blocks'
              ? outbound
                ? 'Blocks'
                : 'Blocked by'
              : r.type === 'duplicates'
                ? outbound
                  ? 'Duplicates'
                  : 'Duplicated by'
                : 'Related to';
        return (
          <div key={r.id} className="relation-row">
            <span className="muted">{label}</span>
            <Link to={'/tasks/' + other}>
              {outbound ? r.target_key : r.source_key} ·{' '}
              {outbound ? r.target_title : r.source_title}
            </Link>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Remove relationship"
              disabled={readOnly || action.isPending}
              onClick={() => action.mutate({ kind: 'unlink', data: r.id })}
            >
              <X size={12} />
            </Button>
          </div>
        );
      })}
    </section>
  );
}
function TaskAttachments({
  files,
  readOnly,
  attach,
}: {
  files: IssueDetail['attachments'];
  readOnly: boolean;
  attach: (file: File) => Promise<void>;
}) {
  const upload = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  return (
    <section className={'detail-section' + (files.length ? '' : ' empty-detail-section')}>
      <header>
        <h3>
          Attachments <span>{files.length}</span>
        </h3>
        <Button
          size="sm"
          variant="ghost"
          disabled={readOnly || uploading}
          onClick={() => upload.current?.click()}
        >
          <Paperclip size={14} />
          {uploading ? 'Uploading…' : 'Attach file'}
        </Button>
      </header>
      <input
        ref={upload}
        type="file"
        hidden
        accept=".png,.jpg,.jpeg,.webp,.pdf,.txt,.md,.zip"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) {
            setUploading(true);
            void attach(file).finally(() => setUploading(false));
          }
          e.currentTarget.value = '';
        }}
      />
      {files.map((a) => (
        <a className="attachment-row" key={a.id} href={`/api/v1/attachments/${a.id}/content`}>
          <Paperclip size={15} />
          <span>{a.filename}</span>
          <span className="muted">{Math.ceil(a.bytes / 1024)} KB</span>
        </a>
      ))}
      {!files.length && (
        <p className="section-hint">
          Private files · PNG, JPEG, WebP, PDF, Markdown, ZIP · up to 3 MiB each
        </p>
      )}
    </section>
  );
}
function useCommentDraft(issue: IssueDetail) {
  const { data: me } = useMe(),
    client = useQueryClient();
  const commentKey = `input-draft:${encodeURIComponent(issue.workspace_id)}:${encodeURIComponent(me?.id || '')}:comment:${encodeURIComponent(issue.id)}`;
  const [comment, setComment] = useState(() => draftPersistence.getItem(commentKey) || '');
  const [commentStorageError, setCommentStorageError] = useState(false);
  function changeComment(value: string) {
    commentRevision.current++;
    setComment(value);
    try {
      if (value) draftPersistence.setItem(commentKey, value);
      else draftPersistence.removeItem(commentKey);
      setCommentStorageError(false);
    } catch {
      setCommentStorageError(true);
    }
  }

  const commentRevision = useRef(0);
  const commentAction = useMutation({
    mutationFn: (input: {
      data: unknown;
      revision: number;
      commentDraft: RecoveryDraft;
      kind: string;
    }) =>
      api(`/v1/issues/${issue.id}/comments`, {
        method: 'POST',
        json: { body: input.data },
        headers: { 'idempotency-key': 'comment:' + input.commentDraft.valueVersion },
      }),
    onSuccess: (_result, input) => {
      void invalidateTaskDetails(client, issue.id);
      void client.invalidateQueries({ queryKey: ['notifications'] });
      if (input.commentDraft) {
        try {
          draftPersistence.acknowledge(input.commentDraft);
        } catch {
          setCommentStorageError(true);
        }
      }
      if (input.revision === commentRevision.current) setComment('');
    },
  });
  function submitComment() {
    if (!comment.trim() || commentAction.isPending) return;
    let saved = draftPersistence.capture(commentKey);
    if (!saved?.valueVersion || saved.value !== comment) {
      changeComment(comment);
      saved = draftPersistence.capture(commentKey);
    }
    if (!saved?.valueVersion) return;
    commentAction.mutate({
      kind: 'comment',
      data: comment,
      revision: commentRevision.current,
      commentDraft: saved,
    });
  }
  return { comment, changeComment, commentStorageError, commentAction, submitComment };
}
function TaskActivity({
  issue,
  readOnly,
  action,
  unavailable,
}: {
  issue: IssueDetail;
  readOnly: boolean;
  action: TaskAction;
  unavailable: boolean;
}) {
  const { comment, changeComment, commentStorageError, commentAction, submitComment } =
    useCommentDraft(issue);
  return (
    <section className="detail-section activity-section">
      <header>
        <h3>Activity</h3>
        <Button
          variant="ghost"
          size="sm"
          disabled={unavailable || action.isPending}
          onClick={() => action.mutate({ kind: 'subscription' })}
        >
          {issue.subscribed ? <BellOff size={14} /> : <Bell size={14} />}{' '}
          {issue.subscribed ? 'Unsubscribe' : 'Subscribe'}
        </Button>
      </header>
      <ActivityFeed activity={issue.activity} />
      {issue.comments.map((c) => (
        <article className="comment" key={c.id} id={'comment-' + c.id}>
          <header>
            <PersonChip
              id={c.author_source_id ?? c.author_id}
              name={c.author_name}
              display="name"
            />
            <time dateTime={c.created_at}>{formatDate(c.created_at)}</time>
          </header>
          <Markdown>{c.body}</Markdown>
        </article>
      ))}
      {!readOnly && (
        <form
          className="comment-form"
          onSubmit={(e) => {
            e.preventDefault();
            submitComment();
          }}
        >
          <Textarea
            aria-label="Comment"
            value={comment}
            onChange={(e) => {
              changeComment(e.target.value);
            }}
            placeholder="Leave a comment…"
            maxLength={50000}
          />
          {commentStorageError && (
            <p role="alert">
              This comment could not be saved locally. Keep this page open and copy the text before
              leaving.
            </p>
          )}
          <div>
            <span className="muted">Markdown supported</span>
            <Button type="submit" size="sm" disabled={!comment.trim() || commentAction.isPending}>
              Comment
            </Button>
          </div>
        </form>
      )}
      {commentAction.error != null && (
        <ErrorState
          message={
            'Comment posting was not confirmed. Your draft is kept; retrying the same draft cannot create a duplicate. ' +
            errorMessage(commentAction.error)
          }
        />
      )}
      {action.error != null && action.variables?.kind !== 'relation' && (
        <ErrorState message={errorMessage(action.error)} />
      )}
    </section>
  );
}

function SubTasks({
  issue,
  readOnly,
  onAdd,
}: {
  issue: IssueDetail;
  readOnly: boolean;
  onAdd: () => void;
}) {
  const { data: catalog } = useCatalog();
  return (
    <section className={'detail-section' + (issue.children.length ? '' : ' empty-detail-section')}>
      <header>
        <h3>
          Sub-tasks <span>{issue.children.length}</span>
        </h3>
        <Button size="sm" variant="ghost" onClick={onAdd} disabled={readOnly}>
          <Plus size={14} />
          Add sub-task
        </Button>
      </header>
      {issue.children.map((child) => (
        <Link to={'/tasks/' + child.id} key={child.id} className="subissue-row">
          <StatusIcon
            category={
              catalog?.statuses.find((s) => s.id === child.status_id)?.category ?? 'unstarted'
            }
          />
          <span className="issue-key">{child.key}</span>
          <span>{child.title}</span>
        </Link>
      ))}
      {!issue.children.length && (
        <p className="section-hint">Break this work into smaller, independently trackable tasks.</p>
      )}
    </section>
  );
}
