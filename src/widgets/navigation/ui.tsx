import { draftPersistence } from '@/shared/lib/draft-persistence';
import { clearBrowserSession } from '@/entities/workspace';
import { TeamNavigationRow } from '@/features/team-management';
import { copyActions } from '@/shared/lib/copy-formats';
import { useMobileChrome } from '@/shared/lib/mobile-chrome';
import { useEffect, useState, type RefObject } from 'react';
import { NavLink, useNavigate, useLocation } from 'react-router-dom';
import {
  Inbox,
  FileText,
  Flag,
  Layers,
  Plus,
  Search,
  FolderKanban,
  CalendarRange,
  SlidersHorizontal,
  Settings,
  UserRound,
  Archive,
  PanelLeftClose,
  LogOut,
  Ellipsis,
  type LucideIcon,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCatalog,
  useMe,
  useViews,
  useNotifications,
  moduleEnabled,
  PersonChip,
} from '@/entities/workspace';
import { usePreferences } from '@/features/preferences';
import { Button, Modal, ContextRow, ErrorState } from '@/shared/ui';
import { api, errorMessage } from '@/shared/api/client';
export function Navigation({
  onCreate,
  onSearch,
  mainRef,
}: {
  onCreate: () => void;
  onSearch: () => void;
  /** Workspace content whose page header the mobile chrome measures. */
  mainRef: RefObject<HTMLElement | null>;
}) {
  const chrome = useMobileChrome(mainRef);
  const { data: catalog } = useCatalog(),
    { data: me } = useMe();
  const prefs = usePreferences(),
    navigate = useNavigate();
  const location = useLocation();
  const documentRoute = /^\/(tasks|issues|projects|cycles|documents|initiatives)\/[^/]+/.test(
    location.pathname,
  );
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)');
    const changed = () => setMobile(query.matches);
    query.addEventListener('change', changed);
    return () => query.removeEventListener('change', changed);
  }, []);
  const content = <Sidebar onCreate={onCreate} onSearch={onSearch} />;
  return mobile ? (
    <>
      <div
        className="mobile-navigation-bar"
        data-collapsed={chrome.collapsed}
        data-keyboard={chrome.keyboard}
        inert={chrome.keyboard}
      >
        <nav className="mobile-dock" aria-label="Mobile navigation">
          <NavLink to="/tasks" aria-label="Tasks" className={navClass}>
            <Layers size={21} />
            <span>Tasks</span>
          </NavLink>
          <NavLink to="/my-tasks" className={navClass}>
            <UserRound size={21} />
            <span>My tasks</span>
          </NavLink>
          {moduleEnabled(catalog, 'planning') && (
            <NavLink to="/projects" className={navClass}>
              <FolderKanban size={21} />
              <span>Projects</span>
            </NavLink>
          )}
          <button
            type="button"
            className="nav-item"
            aria-label="More navigation"
            aria-expanded={prefs.sidebarOpen}
            onClick={() => prefs.setSidebarOpen(true)}
          >
            <Ellipsis size={21} />
            <span>More</span>
          </button>
        </nav>
        {!documentRoute && me?.role !== 'viewer' && (
          <button
            type="button"
            className="mobile-create"
            aria-label={
              location.pathname === '/projects'
                ? 'Create new project'
                : location.pathname === '/cycles'
                  ? 'Create new cycle'
                  : 'Create new task'
            }
            onClick={() =>
              location.pathname === '/projects' || location.pathname === '/cycles'
                ? navigate(location.pathname + '/new')
                : onCreate()
            }
          >
            <Plus size={25} />
          </button>
        )}
      </div>
      <Modal
        open={prefs.sidebarOpen}
        onOpenChange={prefs.setSidebarOpen}
        title="Navigation"
        className="mobile-nav-dialog"
      >
        {content}
      </Modal>
    </>
  ) : (
    content
  );
}

const navClass = ({ isActive }: { isActive: boolean }) => 'nav-item' + (isActive ? ' active' : '');
function CountLink({
  close,
  path,
  title,
  noun,
  count,
  icon: Icon,
  size,
  end,
}: {
  close: () => void;
  path: string;
  title: string;
  noun: string;
  count?: number;
  icon: LucideIcon;
  size: number;
  end?: boolean;
}) {
  return (
    <NavLink
      onClick={close}
      to={path}
      aria-label={title}
      aria-description={count === undefined ? undefined : count + ' ' + noun}
      end={end}
      className={navClass}
    >
      <Icon size={size} />
      <span>{title}</span>
      {count !== undefined && (
        <span className="nav-count" aria-hidden="true">
          {count}
        </span>
      )}
    </NavLink>
  );
}
function Sidebar({ onCreate, onSearch }: { onCreate: () => void; onSearch: () => void }) {
  const { data: catalog } = useCatalog(),
    { data: me } = useMe(),
    prefs = usePreferences();
  function close() {
    prefs.setSidebarOpen(false);
  }
  return (
    <aside
      className={'sidebar' + (prefs.sidebarOpen ? ' is-open' : '')}
      aria-label="Workspace navigation"
    >
      <div className="workspace-switch">
        <span className="workspace-logo">{catalog?.workspace.name.slice(0, 1) ?? 'T'}</span>
        <strong>{catalog?.workspace.name ?? 'Workspace'}</strong>
        <Button
          size="icon"
          variant="ghost"
          className="mobile-only"
          aria-label="Close navigation"
          onClick={close}
        >
          <PanelLeftClose size={16} />
        </Button>
      </div>
      <div className="nav-actions">
        <Button
          variant="ghost"
          onClick={() => {
            close();
            onSearch();
          }}
          className="nav-search"
        >
          <Search size={15} />
          <span>Search</span>
          <kbd>⌘ K</kbd>
        </Button>
        <Button
          size="icon"
          variant="secondary"
          aria-label="Create new task"
          onClick={() => {
            close();
            onCreate();
          }}
          disabled={me?.role === 'viewer'}
        >
          <Plus size={17} />
        </Button>
      </div>
      <NavigationLinks close={close} />
      <div className="sidebar-bottom">
        <NavLink to="/settings" className={navClass} onClick={close}>
          <Settings size={16} />
          <span>Settings</span>
        </NavLink>
        <AccountActions close={close} />
      </div>
    </aside>
  );
}
function AccountActions({ close }: { close: () => void }) {
  const { data: me } = useMe(),
    client = useQueryClient();
  const [signingOut, setSigningOut] = useState(false);
  const [savedDrafts, setSavedDrafts] = useState<{ kinds: string[]; complete: boolean } | null>(
    null,
  );
  const [signOutError, setSignOutError] = useState<unknown>();
  const options = useQuery({
    queryKey: ['account-options'],
    queryFn: () => api<{ sharedSignIn: boolean }>('/auth/options'),
  });
  function requestLogout() {
    if (!me || signingOut) return;
    const inventory = draftPersistence.savedDraftInventory(me);
    if (!inventory.complete || inventory.kinds.length) setSavedDrafts(inventory);
    else void logout();
  }
  async function logout() {
    if (signingOut || !me || !options.data || options.error) return;
    setSavedDrafts(null);
    setSigningOut(true);
    setSignOutError(undefined);
    try {
      await api('/auth/logout', { method: 'POST' });
      const cleanupComplete = await clearBrowserSession(client, me);
      setSigningOut(false);
      if (cleanupComplete && !draftPersistence.hasMemoryOnly()) window.location.assign('/login');
    } catch (error) {
      setSignOutError(error);
      setSigningOut(false);
    }
  }
  return (
    <>
      {options.error && (
        <ErrorState
          message="Could not confirm the sign-out scope."
          retry={() => void options.refetch()}
        />
      )}
      {signOutError !== undefined && (
        <ErrorState
          message={'Could not confirm sign-out. ' + errorMessage(signOutError)}
          retry={requestLogout}
        />
      )}
      <div className="profile-row">
        <PersonChip id={me?.id} name={me?.name} display="name" onViewTasks={close} />
        <Button
          variant="ghost"
          disabled={signingOut || !options.data || Boolean(options.error)}
          title={
            options.data?.sharedSignIn ? 'Sign out of Tasks and Chat in this browser' : 'Sign out'
          }
          aria-label={
            options.data?.sharedSignIn ? 'Sign out of Tasks and Chat in this browser' : 'Sign out'
          }
          onClick={requestLogout}
        >
          <LogOut size={14} />
          {signingOut ? 'Signing out…' : 'Sign out'}
        </Button>
      </div>
      {options.data?.sharedSignIn && (
        <p className="muted">Signs out of Tasks and Chat in this browser.</p>
      )}
      <DraftRemovalConfirmation
        inventory={savedDrafts}
        accountName={me?.name}
        shared={options.data?.sharedSignIn}
        onCancel={() => setSavedDrafts(null)}
        onConfirm={() => void logout()}
      />
    </>
  );
}
function DraftRemovalConfirmation({
  inventory,
  accountName,
  shared,
  onCancel,
  onConfirm,
}: {
  inventory: { kinds: string[]; complete: boolean } | null;
  accountName?: string;
  shared?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open={inventory !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title="Sign out and remove saved drafts?"
    >
      <p>
        {inventory?.kinds.length
          ? `Saved copies of ${inventory.kinds.join(', ')} in this tab and shared local storage will be removed for ${accountName ?? 'this account'}.`
          : 'Signing out tries to remove saved drafts for this account from this tab and shared local storage.'}{' '}
        Other open tabs may retain their own session copies. Work held only in this open page stays
        here.
      </p>
      {inventory && !inventory.complete && (
        <p>
          Some browser storage could not be checked and may contain more saved drafts. Signing out
          also tries to remove those copies.
        </p>
      )}
      {shared && <p>This also signs out of Tasks and Chat in this browser.</p>}
      <div className="form-actions">
        <Button variant="secondary" onClick={() => onCancel()}>
          Cancel
        </Button>
        <Button onClick={onConfirm}>Sign out and remove saved drafts</Button>
      </div>
    </Modal>
  );
}
function NavigationLinks({ close }: { close: () => void }) {
  const { data: catalog } = useCatalog(),
    notifications = useNotifications(moduleEnabled(catalog, 'notifications'));
  const unread = notifications.data?.filter((n) => !n.read_at).length ?? 0;
  return (
    <nav>
      {moduleEnabled(catalog, 'notifications') && (
        <NavLink onClick={close} to="/inbox" className={navClass}>
          <Inbox size={16} />
          <span>Inbox</span>
          {unread > 0 && <span className="nav-count">{unread}</span>}
        </NavLink>
      )}
      <CountLink
        close={close}
        path="/my-tasks"
        title="My tasks"
        noun="my tasks"
        count={catalog?.counts?.mine}
        icon={UserRound}
        size={16}
      />
      <WorkspaceLinks close={close} />
      <div className="nav-section-label">Your teams</div>
      {catalog?.teams.map((team) => (
        <TeamNavigationRow key={team.id} team={team} close={close} />
      ))}
      <SavedViews close={close} />
      <CountLink
        close={close}
        path="/archive"
        title="Archive"
        noun="archive"
        count={catalog?.counts?.archive}
        icon={Archive}
        size={15}
      />
    </nav>
  );
}
function WorkspaceLinks({ close }: { close: () => void }) {
  const { data: catalog } = useCatalog();
  return (
    <>
      <div className="nav-section-label">Workspace</div>
      <CountLink
        close={close}
        path="/tasks"
        title="All tasks"
        noun="all tasks"
        count={catalog?.counts?.issues}
        icon={Layers}
        size={16}
        end
      />
      <CountLink
        close={close}
        path="/epics"
        title="Epics"
        noun="epics"
        count={catalog?.counts?.epics}
        icon={Layers}
        size={16}
      />
      {moduleEnabled(catalog, 'planning') && (
        <CountLink
          close={close}
          path="/projects"
          title="Projects"
          noun="projects"
          count={catalog?.counts?.projects}
          icon={FolderKanban}
          size={16}
        />
      )}
      {moduleEnabled(catalog, 'cycles') && (
        <CountLink
          close={close}
          path="/cycles"
          title="Cycles"
          noun="cycles"
          count={catalog?.counts?.cycles}
          icon={CalendarRange}
          size={16}
        />
      )}
      {moduleEnabled(catalog, 'planning') && (
        <>
          <CountLink
            close={close}
            path="/initiatives"
            title="Initiatives"
            noun="initiatives"
            count={catalog?.counts?.initiatives}
            icon={Flag}
            size={16}
          />
          <CountLink
            close={close}
            path="/documents"
            title="Documents"
            noun="documents"
            count={catalog?.counts?.documents}
            icon={FileText}
            size={16}
          />
        </>
      )}
    </>
  );
}
function SavedViews({ close }: { close: () => void }) {
  const { data: catalog } = useCatalog(),
    { data: me } = useMe(),
    views = useViews(moduleEnabled(catalog, 'views')),
    client = useQueryClient(),
    navigate = useNavigate();
  return (
    <>
      {moduleEnabled(catalog, 'views') && (
        <>
          <div className="nav-section-label">Saved views</div>
          {views.data?.map((view) => {
            const path =
              '/tasks?' +
              new URLSearchParams(
                Object.entries(view.filters).map(([key, value]) => [key, String(value)]),
              );
            const open = () => {
              close();
              void navigate(path);
            };
            return (
              <ContextRow
                className="saved-view-context-row nav-action-row"
                key={view.id}
                label={'Actions for ' + view.name}
                items={[
                  { label: 'Open saved view', onSelect: open },
                  ...copyActions({ id: view.id, title: view.name, path, kind: 'view' }),
                  {
                    label: 'Delete saved view',
                    danger: true,
                    separatorBefore: true,
                    disabled:
                      view.owner_id !== me?.id && !['owner', 'admin'].includes(me?.role ?? ''),
                    onSelect: async () => {
                      if (
                        !window.confirm(
                          'Delete the saved view “' +
                            view.name +
                            '”? Its tasks will not be deleted.',
                        )
                      )
                        return;
                      await api('/v1/views/' + view.id, { method: 'DELETE' });
                      await client.invalidateQueries({ queryKey: ['views'] });
                    },
                  },
                ]}
              >
                <button type="button" className="nav-item" onClick={open}>
                  <SlidersHorizontal size={15} />
                  <span>{view.name}</span>
                </button>
              </ContextRow>
            );
          })}
          {!views.data?.length && <p className="nav-empty">Save a filtered view to pin it here.</p>}
        </>
      )}
    </>
  );
}
