import { PanelLeft } from 'lucide-react';
import { Link, Navigate, useLocation, useParams } from 'react-router-dom';
import { useSourceTaskReference } from '@/entities/issue';
import { useMe } from '@/entities/workspace';
import { usePreferences } from '@/features/preferences';
import { ApiError, errorMessage } from '@/shared/api/client';
import { sourceTaskReference } from '@/shared/lib/task-reference';
import { Button, ErrorState, Loading } from '@/shared/ui';

export function SourceTaskLinkPage() {
  const { organizationId = '', sourceId = '' } = useParams();
  const reference = sourceTaskReference(organizationId, sourceId);
  const location = useLocation();
  const me = useMe();
  const prefs = usePreferences();
  const result = useSourceTaskReference(reference, me.data?.workspace_id);
  // A cached error or mapping must wait for this visit's fresh lookup to finish.
  if (reference && (!result.isFetchedAfterMount || result.isFetching || result.isPending))
    return <Loading label="Opening task" />;
  const unknown = !reference || (result.error instanceof ApiError && result.error.status === 404);
  if (unknown || result.error)
    return (
      <>
        <header className="page-toolbar" data-page-header>
          <Button
            className="mobile-only"
            size="icon"
            variant="ghost"
            aria-label="Open navigation"
            onClick={() => prefs.setSidebarOpen(true)}
          >
            <PanelLeft size={17} />
          </Button>
          <div className="page-heading">
            <h1>Task link</h1>
          </div>
        </header>
        {unknown ? (
          <section className="empty-state">
            <h2>Task not found</h2>
            <p>This source task is not available in this workspace.</p>
            <Link className="button button-secondary" to="/tasks">
              Back to tasks
            </Link>
          </section>
        ) : (
          <ErrorState message={errorMessage(result.error)} retry={() => void result.refetch()} />
        )}
      </>
    );
  if (!result.isSuccess) return <Loading label="Opening task" />;
  return <Navigate to={result.data.path + location.search + location.hash} replace />;
}
