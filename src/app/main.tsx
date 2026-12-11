import { SourceTaskLinkPage } from '@/pages/source-task-link';
import { ImportedFilesProvider } from '@/shared/ui';
import { KnowledgeListPage, KnowledgePage } from '@/pages/knowledge';
import { PlanningDocumentPage } from '@/pages/planning-document';
import { WorkspaceKeyboard } from '@/features/keyboard';
import { NewIssuePage } from '@/pages/issue-new';
import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useMe, useCatalog } from '@/entities/workspace';
import { usePreferences } from '@/features/preferences';
import { CreateIssue } from '@/features/issue-create';
import { CommandMenu } from '@/features/command-menu';
import { Navigation } from '@/widgets/navigation';
import { IssuesPage, TaskDetailRoute, LegacyTaskRoute } from '@/pages/issues';
import { PreCanonicalCodePage } from '@/pages/task-code-history';
import { PlanningPage } from '@/pages/planning';
import { InboxPage } from '@/pages/inbox';
import { SettingsPage } from '@/pages/settings';
import {
  LoginPage,
  DraftSignInRecovery,
  GlideAccessDeniedPage,
  InvitePage,
  ForgotPasswordPage,
  ResetPasswordPage,
  CliApprovalPage,
} from '@/pages/auth';
import { Button, ErrorState, Loading } from '@/shared/ui';
import { ApiError, errorMessage } from '@/shared/api/client';
import { draftPersistence } from '@/shared/lib/draft-persistence';
import './styles.css';
import './session-recovery.css';
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15000,
      refetchOnWindowFocus: true,
      retry: (count, error) =>
        error instanceof ApiError && error.status < 500 ? false : count < 1,
    },
    mutations: { retry: false },
  },
});
class Boundary extends React.Component<
  {
    children: ReactNode;
  },
  {
    error: Error | null;
  }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    return this.state.error ? (
      <main className="fatal-error">
        <h1>This view could not be rendered.</h1>
        <p>No writes were retried automatically.</p>
        <button onClick={() => location.reload()}>Reload application</button>
      </main>
    ) : (
      this.props.children
    );
  }
}
function SessionRecovery({ error, retry }: { error: unknown; retry: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const memoryOnly = draftPersistence.hasMemoryOnly();
  const reload = error instanceof ApiError && error.code === 'ACCOUNT_RELOAD_REQUIRED';
  const handoff = error instanceof ApiError && error.code === 'GLIDE_HANDOFF_REQUIRED';
  useEffect(() => {
    const current = dialog.current;
    if (!current) return;
    current.showModal();
    return () => current.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="session-recovery-shield"
      onCancel={(event) => event.preventDefault()}
      aria-labelledby="session-recovery-title"
    >
      <div>
        <h2 id="session-recovery-title">
          {reload
            ? 'Review the changed Glide account'
            : handoff
              ? 'Finish shared Glide sign-in'
              : 'Could not confirm your Glide session'}
        </h2>
        <p>Your open work is kept. Continue when you are ready.</p>
        <p role="alert">{errorMessage(error)}</p>
        {memoryOnly ? (
          <DraftSignInRecovery onCheck={retry} />
        ) : (
          <Button onClick={reload ? () => window.location.reload() : retry}>
            {reload ? 'Reload to continue' : handoff ? 'Continue shared sign-in' : 'Retry'}
          </Button>
        )}
      </div>
    </dialog>
  );
}

function useWorkspaceGate(me: ReturnType<typeof useMe>) {
  const [previousGate, setPreviousGate] = useState<ApiError | null>(null);
  const denied =
    me.error instanceof ApiError &&
    (me.error.status === 401 ||
      me.error.code === 'ACCOUNT_RESTORE_REQUIRED' ||
      (me.error.status === 403 && me.error.code === 'GLIDE_NOT_A_MEMBER'));
  if (denied && previousGate !== me.error) setPreviousGate(me.error as ApiError);
  else if (me.data && !me.error && previousGate) setPreviousGate(null);
  // React Query resets an error-only query to pending during refetch. Keep the current
  // sign-in/denial component mounted so focus reads cannot discard MFA or account review state.
  const transient = Boolean(
    me.error &&
    !(
      me.error instanceof ApiError &&
      me.error.status > 0 &&
      me.error.status < 500 &&
      !['GLIDE_HANDOFF_REQUIRED', 'ACCOUNT_RELOAD_REQUIRED'].includes(me.error.code)
    ),
  );
  const gate = denied ? (me.error as ApiError) : me.isPending || transient ? previousGate : null;
  return { gate, transient };
}
function WorkspaceAuthGate({
  gate,
  transient,
  error,
  retry,
}: {
  gate: ApiError;
  transient: boolean;
  error: unknown;
  retry: () => void;
}) {
  return (
    <>
      <div inert={transient}>
        {gate.status === 401 || gate.code === 'ACCOUNT_RESTORE_REQUIRED' ? (
          <LoginPage sessionError={gate} />
        ) : (
          <GlideAccessDeniedPage
            logoutProof={gate.details?.glide_logout_proof}
            account={gate.details?.glide_account}
          />
        )}
      </div>
      {transient && <SessionRecovery error={error} retry={retry} />}
    </>
  );
}
function Workspace() {
  const me = useMe();
  const { gate, transient } = useWorkspaceGate(me);
  if (me.isPending && !gate)
    return (
      <div className="app-loading">
        <Loading label="Opening workspace" />
      </div>
    );
  if (gate)
    return (
      <WorkspaceAuthGate
        gate={gate}
        transient={transient}
        error={me.error}
        retry={() => void me.refetch()}
      />
    );
  if (me.error && !me.data)
    return (
      <div className="app-loading">
        <ErrorState message={errorMessage(me.error)} retry={() => void me.refetch()} />
      </div>
    );
  if (!me.data) return null;
  const blocked = Boolean(me.error);
  return (
    <>
      <div inert={blocked} aria-hidden={blocked || undefined}>
        <AuthenticatedWorkspace key={me.data.id + ':' + me.data.workspace_id} blocked={blocked} />
      </div>
      {blocked && <SessionRecovery error={me.error} retry={() => void me.refetch()} />}
    </>
  );
}
function AuthenticatedWorkspace({ blocked }: { blocked: boolean }) {
  const { data: catalog } = useCatalog();
  const prefs = usePreferences(),
    navigate = useNavigate(),
    { pathname } = useLocation(),
    [createOpen, setCreateOpen] = useState(false),
    [searchOpen, setSearchOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
    document.documentElement.dataset.density = prefs.density ?? 'auto';
  }, [prefs.theme, prefs.density]);
  if (['/cli/authorize', '/cli/device'].includes(pathname)) return <CliApprovalPage />;
  return (
    <ImportedFilesProvider files={catalog?.imported_files ?? []}>
      <div className="app-shell">
        <a href="#main-content" className="skip-link">
          Skip to content
        </a>
        <Navigation
          mainRef={mainRef}
          onCreate={() => setCreateOpen(true)}
          onSearch={() => setSearchOpen(true)}
        />
        <main ref={mainRef} id="main-content" className="workspace-main">
          <Routes>
            <Route path="/" element={<Navigate to="/tasks" replace />} />
            <Route path="/login" element={<Navigate to="/tasks" replace />} />
            <Route path="/tasks" element={<IssuesPage />} />
            <Route path="/tasks/new" element={<NewIssuePage />} />
            <Route path="/tasks/pre-canonical/:code/:slug?" element={<PreCanonicalCodePage />} />
            <Route
              path="/tasks/source/linear/:organizationId/:sourceId"
              element={<SourceTaskLinkPage />}
            />
            <Route path="/tasks/:issueId/:slug?" element={<TaskDetailRoute />} />
            <Route path="/issues/*" element={<LegacyTaskRoute />} />
            <Route path="/my-issues" element={<LegacyTaskRoute />} />
            <Route path="/my-tasks" element={<IssuesPage />} />
            <Route path="/epics" element={<IssuesPage />} />
            <Route path="/archive" element={<IssuesPage />} />
            <Route path="/projects" element={<PlanningPage kind="projects" />} />
            <Route path="/documents" element={<KnowledgeListPage kind="documents" />} />
            <Route path="/documents/:id" element={<KnowledgePage kind="documents" />} />
            <Route path="/initiatives" element={<KnowledgeListPage kind="initiatives" />} />
            <Route path="/initiatives/:id" element={<KnowledgePage kind="initiatives" />} />
            <Route path="/cycles" element={<PlanningPage kind="cycles" />} />
            <Route path="/projects/:id" element={<PlanningDocumentPage kind="projects" />} />
            <Route path="/cycles/:id" element={<PlanningDocumentPage kind="cycles" />} />
            <Route path="/inbox" element={<InboxPage />} />
            <Route path="/settings" element={<SettingsPage />} />

            <Route
              path="*"
              element={
                <div className="empty-state">
                  <h1>Page not found</h1>
                  <button className="button button-secondary" onClick={() => navigate('/tasks')}>
                    Back to tasks
                  </button>
                </div>
              }
            />
          </Routes>
        </main>
        {createOpen && <CreateIssue open={createOpen} onOpenChange={setCreateOpen} />}
        {!blocked && <WorkspaceKeyboard onSearch={() => setSearchOpen(true)} />}
        <CommandMenu
          open={searchOpen}
          onOpenChange={setSearchOpen}
          onCreate={() => setCreateOpen(true)}
        />
      </div>
    </ImportedFilesProvider>
  );
}
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Boundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Routes>
            <Route path="/invite" element={<InvitePage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="*" element={<Workspace />} />
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </Boundary>
  </React.StrictMode>,
);
