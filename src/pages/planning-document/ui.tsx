import { personOptions, canonicalPersonValue, selectedPerson } from '@/shared/lib/people';
import { PlanConflictComparison } from './conflict-comparison';
import { mergeVersioned } from '@/shared/lib/versioned';
import { draftPersistence } from '@/shared/lib/draft-persistence';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, Folder, CalendarRange } from 'lucide-react';
import {
  useCatalog,
  useMe,
  useProjects,
  useCycles,
  moduleEnabled,
  PersonChip,
} from '@/entities/workspace';
import { DateProperty } from '@/features/issue-properties';
import {
  Button,
  Combobox,
  DocumentText,
  InlineTitle,
  Loading,
  ErrorState,
  useDescriptionEditorReady,
} from '@/shared/ui';
import {
  api,
  errorMessage,
  ApiError,
  isCreateValidationError,
  assertCreateResult,
  createStorageMessage,
  creationOutcomeMessage,
  initialCreationOutcome,
  resumedCreationOutcome,
  creationFailureOutcome,
  type CreationOutcome,
} from '@/shared/api/client';
interface Plan {
  id: string;
  name: string;
  description?: string;
  version: number;
  team_id?: string;
  team_ids?: string[];
  start_date: string | null;
  target_date?: string | null;
  end_date?: string;
  status?: string;
  health?: string;
  lead_id?: string | null;
  lead_source_id?: string | null;
  archived_at?: string | null;
}
interface Draft {
  name: string;
  description: string;
  team: string;
  start: string;
  end: string;
  status: string;
  health: string;
  lead: string | null;
  version: number;
  attempt?: { key: string; input: Record<string, unknown> };
}
function planLead(server: Plan | undefined) {
  return server?.lead_id ?? server?.lead_source_id ?? null;
}
function planDraft(server: Plan | undefined, team = ''): Draft {
  return {
    name: server?.name ?? '',
    description: server?.description ?? '',
    team: server?.team_id ?? server?.team_ids?.[0] ?? team,
    start: server?.start_date ?? '',
    end: server?.target_date ?? server?.end_date ?? '',
    status: server?.status ?? 'planned',
    health: server?.health ?? 'on_track',
    lead: planLead(server),
    version: server?.version ?? 0,
  };
}
function exactPlanDraftStored(key: string, draft: Draft) {
  try {
    return sessionStorage.getItem(key) === JSON.stringify(draft);
  } catch {
    return false;
  }
}
function storedPlanDraft(key: string) {
  return draftPersistence.getPageOnlyDraft(key) ?? sessionStorage.getItem(key) ?? 'null';
}
function readPlanDraft(key: string, initial: Draft) {
  if (draftPersistence.isPageCleanup(key))
    return { draft: initial, restored: false, cleanup: true };
  try {
    const saved = JSON.parse(storedPlanDraft(key)) as Draft | null;
    if (
      saved &&
      typeof saved.name === 'string' &&
      typeof saved.description === 'string' &&
      Number.isSafeInteger(saved.version)
    )
      return { draft: saved, restored: true, cleanup: false };
  } catch {}
  return { draft: initial, restored: false, cleanup: false };
}
function hasPlanDraftCopy(key: string) {
  if (draftPersistence.getPageOnlyDraft(key) !== undefined) return true;
  try {
    return sessionStorage.getItem(key) !== null;
  } catch {
    return true;
  }
}
function hasPendingPlanEdit(key: string) {
  return !draftPersistence.isPageCleanup(key) && hasPlanDraftCopy(key);
}
const unavailablePlan = 'This item is no longer available. Your local draft is kept.';
function forgetConfirmedPlanDraft(key: string, sent: Draft) {
  return draftPersistence.removeConfirmedPageCopy(key, JSON.stringify(sent)) === 'cleared';
}
function planPayload(
  kind: 'projects' | 'cycles',
  d: Draft,
  creating: boolean,
): Record<string, unknown> {
  return kind === 'projects'
    ? {
        name: d.name.trim(),
        description: d.description,
        ...(creating ? { team_ids: [d.team] } : {}),
        start_date: d.start || null,
        target_date: d.end || null,
        status: d.status,
        health: d.health,
        lead_id: d.lead,
      }
    : {
        name: d.name.trim(),
        ...(creating ? { team_id: d.team } : {}),
        start_date: d.start,
        end_date: d.end,
      };
}
function checkedPlanPayload(kind: 'projects' | 'cycles', draft: Draft, server: Plan) {
  const expected = planPayload(kind, draft, false);
  const values = server as unknown as Record<string, unknown>;
  const strings =
    kind === 'projects'
      ? ['name', 'description', 'status', 'health']
      : ['name', 'start_date', 'end_date'];
  if (
    !Number.isSafeInteger(server.version) ||
    server.version < 1 ||
    strings.some((key) => typeof values[key] !== 'string') ||
    Object.keys(expected).some(
      (key) =>
        !Object.hasOwn(values, key) || (values[key] !== null && typeof values[key] !== 'string'),
    )
  )
    throw new ApiError(
      0,
      'PLAN_READ_UNCONFIRMED',
      'The full saved item could not be confirmed. Your draft is kept.',
    );
  return Object.entries(expected).every(([key, value]) => values[key] === value);
}
function PlanCreationHint({
  draft,
  outcome,
  noun,
}: {
  draft: Draft;
  outcome: CreationOutcome;
  noun: string;
}) {
  const message = draft.attempt
    ? creationOutcomeMessage(outcome)
    : `Private draft. Nothing is published until you create this ${noun}.`;
  return <p className="document-create-hint">{message}</p>;
}
function PlanSaveError({
  error,
  existing,
  conflict,
  busy,
  retry,
  unconfirmed,
  check,
}: {
  error: string | null;
  existing: boolean;
  conflict: boolean;
  busy: boolean;
  retry: () => void;
  unconfirmed: boolean;
  check: () => void;
}) {
  if (!error) return null;
  if (unconfirmed && !conflict)
    return (
      <div>
        <ErrorState message={error} />
        <Button disabled={busy} onClick={check}>
          Check saved changes
        </Button>
      </div>
    );
  return <ErrorState message={error} retry={existing && !conflict && !busy ? retry : undefined} />;
}
function PlanStorageWarning({
  failed,
  confirmed,
  canceled,
  separate,
  check,
  cleanup,
}: {
  failed: boolean;
  confirmed: boolean;
  canceled: boolean;
  separate: boolean;
  check: () => void;
  cleanup: () => void;
}) {
  if (!failed) return null;
  if (canceled)
    return (
      <div>
        <ErrorState message="Your edit was canceled. Browser cleanup is still pending. Keep this page open and retry cleanup." />
        <Button onClick={cleanup}>Retry browser cleanup</Button>
      </div>
    );
  if (separate)
    return (
      <ErrorState message="A separate browser draft is still saved and was not replaced. Keep this page open while you review your current work." />
    );
  if (confirmed)
    return (
      <div>
        <ErrorState message="Your changes are saved. Browser recovery could not be cleared. Keep this page open and check saved changes again." />
        <Button onClick={check}>Check saved changes</Button>
      </div>
    );
  return (
    <ErrorState message="Browser storage is unavailable. Keep this page open until your edits are saved." />
  );
}
function sameDraft(a: Draft, b: Draft) {
  return (
    ['name', 'description', 'team', 'start', 'end', 'status', 'health', 'lead'] as const
  ).every((k) => a[k] === b[k]);
}
/** Router state from a picker's page-first Create: a typed name and where to return. */
interface PlanOrigin {
  name?: string;
  team?: string;
  from?: string;
  fromState?: unknown;
}
function planOrigin(state: unknown): PlanOrigin {
  const origin: PlanOrigin = {};
  if (!state || typeof state !== 'object') return origin;
  // Only same-application paths are followed back; router state is not a trusted URL.
  if ('from' in state && typeof state.from === 'string' && /^\/(?!\/)/.test(state.from)) {
    origin.from = state.from;
    if ('fromState' in state) origin.fromState = state.fromState;
  }
  if ('defaults' in state && state.defaults && typeof state.defaults === 'object') {
    const defaults = state.defaults;
    if ('name' in defaults && typeof defaults.name === 'string')
      origin.name = defaults.name.slice(0, 200);
    if ('team_id' in defaults && typeof defaults.team_id === 'string')
      origin.team = defaults.team_id;
  }
  return origin;
}
export function PlanningDocumentPage({ kind }: { kind: 'projects' | 'cycles' }) {
  const { id } = useParams(),
    location = useLocation(),
    { data: catalog } = useCatalog();
  const enabled = moduleEnabled(catalog, kind === 'projects' ? 'planning' : 'cycles');
  const projects = useProjects(enabled && kind === 'projects'),
    cycles = useCycles(enabled && kind === 'cycles');
  const query = kind === 'projects' ? projects : cycles;
  // A project's properties sit below its description: reveal the page with its editor. Errors
  // have no description to lay out, so they show without waiting for the editor.
  const editorReady = useDescriptionEditorReady();
  if (!enabled) return <ErrorState message="An administrator must enable this module first." />;
  if (id !== 'new' && query.isPending) return <Loading />;
  if (query.error) return <ErrorState message={errorMessage(query.error)} />;
  const existing = query.data?.find((p) => p.id === id) as Plan | undefined;
  if (id !== 'new' && !existing)
    return <ErrorState message="This item was not found in your workspace." />;
  if (kind === 'projects' && !editorReady) return <Loading />;
  return (
    <PlanEditor
      // Each visit to a new draft is its own editor; its defaults select the draft slot.
      key={kind + id + (existing ? '' : location.key)}
      kind={kind}
      existing={existing}
      origin={planOrigin(location.state)}
    />
  );
}
function serverPlan(server: Plan, current: Draft): Draft {
  return { ...planDraft(server, current.team), attempt: undefined };
}
function PlanConflictFeedback({
  conflict,
  kind,
  draft,
  observedVersion,
  available,
  busy,
  checking,
  readonly,
  unconfirmed,
  personLabel,
  onUseServer,
  retry,
  check,
}: {
  conflict: Plan | null;
  kind: 'projects' | 'cycles';
  draft: Draft;
  observedVersion: number;
  available: boolean;
  busy: boolean;
  checking: boolean;
  readonly: boolean;
  unconfirmed: boolean;
  personLabel: (id: string) => string | undefined;
  onUseServer: (server: Plan) => void;
  retry: (server: Plan) => void;
  check: () => void;
}) {
  if (!conflict) return null;
  const outdated = conflict.version < observedVersion;
  const blocked = busy || checking || outdated || !available;
  return (
    <section className="document-feedback plan-conflict" aria-label="Resolve conflict">
      <h3>Review the current server version</h3>
      <p>Your draft is unchanged. Compare it with server version {conflict.version}.</p>
      <PlanConflictComparison
        kind={kind}
        local={planPayload(kind, draft, false)}
        server={planPayload(kind, serverPlan(conflict, draft), false)}
        personLabel={personLabel}
      />
      {blocked && (
        <output>
          {!available
            ? unavailablePlan
            : checking
              ? 'Checking the latest server version before you choose.'
              : 'This comparison is out of date. Check saved changes before choosing.'}
        </output>
      )}
      {(unconfirmed || outdated || !available) && (
        <Button disabled={checking} onClick={check}>
          Check saved changes
        </Button>
      )}
      <div className="plan-conflict-actions">
        <Button disabled={blocked} onClick={() => onUseServer(conflict)}>
          Use server version
        </Button>
        <Button disabled={blocked || readonly} variant="ghost" onClick={() => retry(conflict)}>
          Keep my draft and retry
        </Button>
      </div>
    </section>
  );
}
function planningBack(kind: 'projects' | 'cycles', origin: PlanOrigin) {
  return origin.from
    ? {
        to: origin.from,
        state: origin.fromState,
        label: origin.from.startsWith('/tasks/new')
          ? 'new task'
          : origin.from.startsWith('/tasks/')
            ? 'task'
            : 'previous page',
      }
    : { to: '/' + kind, state: undefined, label: kind };
}
function PlanEditor({
  kind,
  existing,
  origin,
}: {
  kind: 'projects' | 'cycles';
  existing?: Plan;
  origin: PlanOrigin;
}) {
  const { data: catalog } = useCatalog(),
    { data: me } = useMe(),
    navigate = useNavigate(),
    client = useQueryClient();
  const noun = kind === 'projects' ? 'project' : 'cycle',
    readonly = me?.role === 'viewer';
  const prefill = existing ? undefined : origin.name;
  const team = catalog?.teams.some((t) => t.id === origin.team)
    ? origin.team
    : catalog?.teams[0]?.id;
  // A picker's typed name gets its own draft slot, never overwriting an unrelated new draft.
  // The slot follows the router state, not the catalog-resolved team, so it stays stable.
  const storageKey = [
    'plan-draft',
    me?.workspace_id,
    me?.id,
    kind,
    existing?.id ?? 'new',
    ...(prefill === undefined
      ? []
      : [origin.team, prefill].map((part) => encodeURIComponent(part ?? ''))),
  ].join(':');
  const initial = {
    ...planDraft(existing, team ?? ''),
    ...(prefill === undefined ? {} : { name: prefill }),
  };
  const back = planningBack(kind, origin);
  // Storage unavailability is not evidence that a previous draft was restored.
  const [loaded] = useState(() => readPlanDraft(storageKey, initial));
  const restoredCopy = Boolean(existing) && loaded.restored;
  const [draft, setDraft] = useState<Draft>(loaded.draft);
  const base = useRef(initial);
  const current = useRef(draft),
    version = useRef(draft.version),
    mounted = useRef(true),
    verificationNeeded = useRef(restoredCopy),
    checking = useRef(false),
    checkRequested = useRef(false),
    checkedVersion = useRef(draft.version),
    mayHaveSent = useRef(Boolean(draft.attempt)),
    lock = useRef(false),
    queued = useRef<Draft | null>(null),
    availableRef = useRef(!existing?.archived_at),
    unsaved = useRef(!sameDraft(draft, initial)),
    editing = useRef(false),
    latestServer = useRef(existing);
  const [busy, setBusy] = useState(false),
    [checkingServer, setCheckingServer] = useState(false),
    [error, setError] = useState<string | null>(null),
    [unconfirmed, setUnconfirmed] = useState(restoredCopy),
    [cleanupBlocked, setCleanupBlocked] = useState(false),
    [cleanupOnly, setCleanupOnly] = useState(loaded.cleanup),
    [separateCopy, setSeparateCopy] = useState(false),
    [available, setAvailable] = useState(!existing?.archived_at),
    [conflict, setConflict] = useState<Plan | null>(null),
    [storageError, setStorageError] = useState(
      Boolean(draftPersistence.getPageOnlyDraft(storageKey)),
    );
  const [creationOutcome, setCreationOutcome] = useState<CreationOutcome>(() =>
    initialCreationOutcome(Boolean(draft.attempt)),
  );
  const syncClean = useCallback(() => {
    const server = latestServer.current;
    if (
      !server ||
      server.version <= version.current ||
      unsaved.current ||
      editing.current ||
      lock.current ||
      verificationNeeded.current ||
      hasPendingPlanEdit(storageKey)
    )
      return;
    const next = serverPlan(server, current.current);
    base.current = next;
    version.current = server.version;
    current.current = next;
    setDraft(next);
  }, [storageKey]);
  function retryCanceledCleanup() {
    const result = draftPersistence.retryPageCleanup(storageKey);
    const pending = draftPersistence.isPageCleanup(storageKey);
    setCleanupOnly(pending);
    setStorageError(pending || result === 'different-copy');
    setSeparateCopy(result === 'different-copy');
    if (!pending) setError(null);
    syncClean();
  }
  function retireCleanChange(next: Draft, previous: Draft) {
    const alreadyCanceled = draftPersistence.isPageCleanup(storageKey);
    const result = draftPersistence.cancelPageCopy(
      storageKey,
      JSON.stringify(previous),
      JSON.stringify(next),
    );
    if (result === 'different-copy' && !alreadyCanceled) {
      verificationNeeded.current = true;
      setUnconfirmed(true);
      setError(
        'A separate browser draft is still saved. Your current draft and that copy were kept.',
      );
      return;
    }
    current.current = next;
    unsaved.current = false;
    setDraft(next);
    setCleanupBlocked(false);
    setCleanupOnly(draftPersistence.isPageCleanup(storageKey));
    setSeparateCopy(result === 'different-copy');
    setStorageError(result !== 'cleared');
    setError(null);
  }
  function change(patch: Partial<Draft>) {
    const next = { ...current.current, ...patch, version: patch.version ?? version.current };
    if (existing && !lock.current && !verificationNeeded.current && sameDraft(next, base.current)) {
      retireCleanChange(next, current.current);
      return;
    }
    const result = draftPersistence.storePageCopy(
      storageKey,
      JSON.stringify(current.current),
      JSON.stringify(next),
    );
    if (result === 'superseded') {
      verificationNeeded.current = true;
      setUnconfirmed(true);
      setError(
        'A newer page draft is already active. Your existing copies were kept; reopen this item before editing.',
      );
      return;
    }
    setCleanupBlocked(false);
    setCleanupOnly(false);
    setSeparateCopy(result === 'different-copy');
    setStorageError(result !== 'stored');
    unsaved.current = !sameDraft(next, base.current);
    current.current = next;
    setDraft(next);
  }
  function prepareSave(snapshot: Draft) {
    const sent = { ...snapshot };
    if (!sent.name.trim() || (kind === 'cycles' && (!sent.start || !sent.end))) {
      setError('A name and valid cycle dates are required. Your draft is kept.');
      return;
    }
    let input = planPayload(kind, sent, !existing);
    let key: string | undefined;
    if (!existing) {
      if (!sent.attempt) mayHaveSent.current = false;
      const attempt = sent.attempt ?? { key: crypto.randomUUID(), input };
      input = attempt.input;
      key = attempt.key;
      change({ attempt });
    }
    return { sent, input, key };
  }
  function requestSave(input: Record<string, unknown>, key: string | undefined) {
    if (!existing && !exactPlanDraftStored(storageKey, current.current)) {
      const raw = JSON.stringify(current.current);
      draftPersistence.storePageCopy(storageKey, raw, raw);
      setStorageError(true);
      throw new ApiError(0, 'CREATE_STORAGE_UNAVAILABLE', createStorageMessage);
    }
    if (!existing) {
      setError(null);
      mayHaveSent.current = true;
      setCreationOutcome('sending');
    }
    return api<Plan>('/v1/' + kind + (existing ? '/' + existing.id : ''), {
      method: existing ? 'PATCH' : 'POST',
      json: existing ? { ...input, version: version.current } : input,
      ...(key ? { headers: { 'idempotency-key': key } } : {}),
    });
  }
  function acknowledgeSave(result: Plan, sent: Draft) {
    if (!existing) {
      assertCreateResult(result, 'name');
      setCreationOutcome('idle');
      mayHaveSent.current = false;
    }
    if (!latestServer.current || result.version >= latestServer.current.version)
      latestServer.current = result;
    // Never pair a refetched v3 with fields acknowledged by v2. After unlocking,
    // syncClean adopts the complete newer server object; dirty drafts keep v2
    // and must resolve a conflict instead of silently overwriting remote text.
    version.current = Math.max(version.current, result.version);
    const acknowledged = planDraft(result, sent.team);
    const preserved = { ...current.current, version: version.current };
    for (const field of [
      'name',
      'description',
      'team',
      'start',
      'end',
      'status',
      'health',
      'lead',
    ] as const) {
      if (current.current[field] === sent[field])
        Object.assign(preserved, { [field]: acknowledged[field] });
    }
    base.current = acknowledged;
    if (sameDraft(preserved, acknowledged)) adoptCleanDraft(preserved);
    else {
      change(preserved);
      setError(null);
      setConflict(null);
      verificationNeeded.current = false;
      setUnconfirmed(false);
    }
    // Preserve list statistics/team membership and reject older acknowledgements.
    client.setQueryData<Plan[]>([kind], (old) =>
      old
        ? existing
          ? old.map((p) => (p.id === result.id ? mergeVersioned(p, result) : p))
          : [result, ...old.filter((p) => p.id !== result.id)]
        : old,
    );
    void client.invalidateQueries({ queryKey: [kind], refetchType: 'none' });
  }
  function adoptCleanDraft(next: Draft) {
    const previous = current.current;
    const complete = forgetConfirmedPlanDraft(storageKey, previous);
    base.current = next;
    version.current = next.version;
    // Retain exact shadow identity while cleanup is blocked. The next real edit
    // takes version.current; a fresh check can retire this same stored proof.
    current.current = complete ? next : previous;
    unsaved.current = false;
    setDraft(current.current);
    verificationNeeded.current = false;
    setUnconfirmed(false);
    setError(null);
    setConflict(null);
    setStorageError(!complete);
    setCleanupOnly(false);
    setSeparateCopy(false);
    setCleanupBlocked(!complete);
  }
  function setPlanAvailability(value: boolean) {
    availableRef.current = value;
    if (mounted.current) setAvailable(value);
  }
  function observeNativeConflict(server: Plan) {
    if (!latestServer.current || server.version >= latestServer.current.version)
      latestServer.current = server;
    if (server.archived_at) setPlanAvailability(false);
    const projected = kind === 'projects' ? { ...server, lead_id: planLead(server) } : server;
    client.setQueryData<Plan[]>([kind], (old) =>
      old?.map((row) => (row.id === server.id ? mergeVersioned(row, projected) : row)),
    );
  }
  function newestKnownVersion() {
    const cached = client.getQueryData<Plan[]>([kind])?.find((row) => row.id === existing?.id);
    return Math.max(version.current, latestServer.current?.version ?? 0, cached?.version ?? 0);
  }
  function reconcileFreshPlan(server: Plan, matches: boolean) {
    if (server.version < newestKnownVersion() || lock.current) return;
    if (draftPersistence.isPageCleanup(storageKey)) {
      retryCanceledCleanup();
      setConflict(null);
      setUnconfirmed(false);
      return;
    }
    // A matching old base cannot prove a delayed PATCH has finished. Only a
    // newer server version can retire an uncertain/restored copy automatically.
    // Keep the raw draft version here: cleanup retries retain that exact identity.
    const needsConfirmation = verificationNeeded.current || cleanupBlocked;
    if (matches && (!needsConfirmation || server.version > current.current.version)) {
      adoptCleanDraft(serverPlan(server, current.current));
      return;
    }
    if (!needsConfirmation) return;
    setConflict(server);
    setError(
      matches
        ? 'These fields match, but the previous save is still unconfirmed. Choose which copy to keep before sending another change.'
        : 'The current server content differs from this local draft. Review the server version before replacing either copy.',
    );
  }
  async function readSavedChanges() {
    try {
      const rows = await api<Plan[]>('/v1/' + kind);
      const server = rows.find((row) => row.id === existing?.id);
      if (!mounted.current) return;
      if (!server) {
        setPlanAvailability(false);
        verificationNeeded.current = true;
        setUnconfirmed(true);
        setError(unavailablePlan);
        return;
      }
      const matches = checkedPlanPayload(kind, current.current, server);
      // A cached newer version can reject this response; it cannot confirm local work.
      if (server.version < newestKnownVersion()) return;
      setPlanAvailability(true);
      checkedVersion.current = Math.max(checkedVersion.current, server.version);
      if (!latestServer.current || server.version >= latestServer.current.version)
        latestServer.current = server;
      reconcileFreshPlan(server, matches);
      client.setQueryData<Plan[]>([kind], (old) =>
        old?.map((row) => (row.id === server.id ? mergeVersioned(row, server) : row)),
      );
    } catch (failure) {
      if (mounted.current && (verificationNeeded.current || cleanupBlocked))
        setError('Could not check the saved changes. Your draft is kept. ' + errorMessage(failure));
    }
  }
  async function checkSavedChanges() {
    if (!existing) return;
    checkRequested.current = true;
    if (checking.current) return;
    checking.current = true;
    if (mounted.current) setCheckingServer(true);
    try {
      while (checkRequested.current && mounted.current) {
        checkRequested.current = false;
        await readSavedChanges();
      }
    } finally {
      checking.current = false;
      if (mounted.current) setCheckingServer(false);
    }
  }
  const observeServer = useEffectEvent(() => {
    if (existing && (!latestServer.current || existing.version >= latestServer.current.version))
      latestServer.current = existing;
    syncClean();
    if (existing && existing.version > checkedVersion.current && !lock.current)
      void checkSavedChanges();
  });
  useEffect(() => {
    observeServer();
  }, [existing]);
  const resumeSave = useEffectEvent(() => {
    const pending = lock.current;
    setBusy(pending);
    setCheckingServer(checking.current);
    setCreationOutcome((outcome) => resumedCreationOutcome(outcome, pending));
    setUnconfirmed(verificationNeeded.current);
    if (verificationNeeded.current)
      setError(
        'This local draft needs confirmation. It is kept while the current server state is checked.',
      );
    if (existing) void checkSavedChanges();
  });
  useEffect(() => {
    mounted.current = true;
    resumeSave();
    return () => {
      mounted.current = false;
    };
  }, []);
  function finishSave(result: Plan, sent: Draft) {
    if (!mounted.current) {
      if (existing) forgetConfirmedPlanDraft(storageKey, sent);
      void client.invalidateQueries({ queryKey: [kind] });
      return false;
    }
    acknowledgeSave(result, sent);
    if (existing) return true;
    void navigate('/' + kind + '/' + result.id, {
      replace: true,
      // The durable page keeps the way back to the picker that started this draft.
      ...(origin.from ? { state: { from: origin.from, fromState: origin.fromState } } : {}),
    });
    return false;
  }
  function handleSaveFailure(failure: unknown, explicit = false) {
    const server =
      failure instanceof ApiError && failure.status === 409
        ? (failure.details?.current as Plan | undefined)
        : undefined;
    const validConflict =
      server && typeof server.name === 'string' && Number.isSafeInteger(server.version);
    if (validConflict) observeNativeConflict(server);
    if (
      existing &&
      (explicit ||
        validConflict ||
        !(failure instanceof ApiError) ||
        failure.status < 400 ||
        failure.status >= 500)
    )
      verificationNeeded.current = true;
    queued.current = null;
    if (!mounted.current) return;
    setUnconfirmed(verificationNeeded.current);
    if (!existing) setCreationOutcome(creationFailureOutcome(failure, mayHaveSent.current));
    setError(errorMessage(failure));
    if (validConflict) setConflict(server);
    if (!existing && isCreateValidationError(failure)) change({ attempt: undefined });
  }
  function beginSave(explicit: boolean) {
    if (readonly) return false;
    if (existing && !availableRef.current) {
      void checkSavedChanges();
      return false;
    }
    if (lock.current) {
      queued.current = { ...current.current };
      return false;
    }
    if (existing && !explicit && (verificationNeeded.current || !unsaved.current)) {
      if (verificationNeeded.current) void checkSavedChanges();
      return false;
    }
    lock.current = true;
    setBusy(true);
    return true;
  }
  function takeCommittedSave() {
    const next = queued.current;
    queued.current = null;
    if (!next || !availableRef.current) return null;
    const alreadySaved =
      JSON.stringify(planPayload(kind, next, false)) ===
      JSON.stringify(planPayload(kind, base.current, false));
    return alreadySaved ? null : next;
  }
  async function save(explicit = false) {
    if (!beginSave(explicit)) return;
    let pending: Draft | null = { ...current.current };
    let explicitAttempt = explicit;
    try {
      while (pending) {
        const prepared = prepareSave(pending);
        if (!prepared) break;
        const { sent, input, key } = prepared;
        try {
          const result = await requestSave(input, key);
          if (!finishSave(result, sent)) break;
        } catch (failure) {
          handleSaveFailure(failure, explicitAttempt);
          break;
        }
        explicitAttempt = false;
        pending = takeCommittedSave();
      }
    } finally {
      finishSaveCycle();
    }
  }
  function finishSaveCycle() {
    lock.current = false;
    if (!mounted.current) return;
    setBusy(false);
    syncClean();
    if (verificationNeeded.current) void checkSavedChanges();
  }
  function comparisonCurrent(server: Plan) {
    if (!availableRef.current) {
      setError(unavailablePlan);
      void checkSavedChanges();
      return false;
    }
    if (lock.current || checking.current || server.version < newestKnownVersion()) {
      setError('This comparison is out of date. Check the latest server version before choosing.');
      void checkSavedChanges();
      return false;
    }
    return true;
  }
  function applyServerVersion(server: Plan) {
    if (
      !comparisonCurrent(server) ||
      !window.confirm('Discard these local edits and use the current server version?')
    )
      return;
    const result = draftPersistence.removeConfirmedPageCopy(
      storageKey,
      JSON.stringify(current.current),
    );
    if (result !== 'cleared') {
      setError(
        result === 'different-copy'
          ? 'A separate browser draft is still saved. The server version was not applied, and neither draft was removed.'
          : 'The browser draft could not be discarded. Your draft was kept; restore browser storage and try again.',
      );
      return;
    }
    const next = serverPlan(server, current.current);
    latestServer.current = server;
    base.current = next;
    version.current = server.version;
    current.current = next;
    unsaved.current = false;
    verificationNeeded.current = false;
    setDraft(next);
    setUnconfirmed(false);
    setStorageError(false);
    setCleanupOnly(false);
    setSeparateCopy(false);
    setCleanupBlocked(false);
    setConflict(null);
    setError(null);
  }
  function retryLocalDraft(server: Plan) {
    if (
      readonly ||
      !comparisonCurrent(server) ||
      !window.confirm(
        'Replace the server fields with your local draft? Other newer edits will still cause a conflict.',
      )
    )
      return;
    verificationNeeded.current = false;
    setUnconfirmed(false);
    version.current = server.version;
    latestServer.current = server;
    base.current = planDraft(server, current.current.team);
    unsaved.current = !sameDraft(current.current, base.current);
    // Keep the raw protected copy and its predecessor unchanged. The request's
    // version is separate; explicit intent is consumed by one save invocation.
    setConflict(null);
    setError(null);
    void save(true);
  }
  function property(patch: Partial<Draft>) {
    change(patch);
    if (existing) void save();
  }
  const frozen = readonly || (!existing && (busy || Boolean(draft.attempt)));
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      try {
        if (unsaved.current || current.current.attempt || sessionStorage.getItem(storageKey)) {
          event.preventDefault();
          event.returnValue = 'Keep this page open to preserve unsaved work.';
        }
      } catch {
        if (current.current.name) {
          event.preventDefault();
          event.returnValue = 'Keep this page open to preserve unsaved work.';
        }
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [storageKey]);
  return (
    <section className="issue-detail-panel" aria-label={(existing ? '' : 'New ') + noun}>
      <header className="issue-detail-toolbar" data-page-header>
        <div className="breadcrumb">
          <Button
            variant="ghost"
            size="icon"
            aria-label={'Back to ' + back.label}
            onClick={() => navigate(back.to, { state: back.state })}
          >
            <ChevronLeft size={16} />
          </Button>
          {kind === 'projects' ? <Folder size={15} /> : <CalendarRange size={15} />}
          <span>{existing ? existing.name : 'New ' + noun}</span>
        </div>
        {!existing ? (
          <Button
            variant="default"
            size="sm"
            disabled={
              readonly ||
              busy ||
              !draft.name.trim() ||
              (kind === 'cycles' && (!draft.start || !draft.end))
            }
            onClick={() => void save()}
          >
            {busy ? 'Creating…' : draft.attempt ? 'Retry creation' : 'Create ' + noun}
          </Button>
        ) : (
          <span className="muted">{busy ? 'Saving…' : 'Edit in place'}</span>
        )}
      </header>
      <div className="detail-layout">
        <div className="detail-main">
          {kind === 'projects' ? (
            <DocumentText
              title={draft.name}
              titlePlaceholder="Project name"
              titleMaxLength={200}
              onEditStart={() => {
                editing.current = true;
              }}
              onEditEnd={() => {
                editing.current = false;
                syncClean();
              }}
              description={draft.description}
              onChange={(field, value) =>
                change({ [field === 'title' ? 'name' : 'description']: value })
              }
              onCommit={() => {
                if (existing) void save();
              }}
              readOnly={frozen}
            />
          ) : (
            <InlineTitle
              value={draft.name}
              placeholder="Cycle name"
              maxLength={200}
              onEditStart={() => {
                editing.current = true;
              }}
              onEditEnd={() => {
                editing.current = false;
                syncClean();
              }}
              onChange={(name) => change({ name })}
              onCommit={() => {
                if (existing) void save();
              }}
              readOnly={frozen}
            />
          )}
          <PlanSaveError
            error={error}
            existing={Boolean(existing)}
            conflict={Boolean(conflict)}
            busy={busy || checkingServer}
            retry={() => void save()}
            unconfirmed={unconfirmed}
            check={() => void checkSavedChanges()}
          />
          <PlanConflictFeedback
            conflict={conflict}
            kind={kind}
            draft={draft}
            observedVersion={existing?.version ?? 0}
            available={available}
            busy={busy}
            checking={checkingServer}
            readonly={readonly}
            unconfirmed={unconfirmed}
            personLabel={(id) => selectedPerson(catalog, id)?.name}
            onUseServer={applyServerVersion}
            retry={retryLocalDraft}
            check={() => void checkSavedChanges()}
          />
          <PlanStorageWarning
            failed={storageError}
            confirmed={cleanupBlocked}
            canceled={cleanupOnly}
            separate={separateCopy}
            check={() => void checkSavedChanges()}
            cleanup={retryCanceledCleanup}
          />
          {!existing && <PlanCreationHint draft={draft} outcome={creationOutcome} noun={noun} />}
          {existing && (
            <section className="detail-section">
              <h3>Tasks</h3>
              <Link
                className="button button-ghost"
                to={'/tasks?' + (kind === 'projects' ? 'project_id=' : 'cycle_id=') + existing.id}
              >
                View linked tasks →
              </Link>
            </section>
          )}
        </div>
        <aside className="detail-properties" aria-label={noun + ' properties'}>
          <h3>Properties</h3>
          <div className="compact-property">
            <Folder size={15} />
            <Combobox
              aria-label="Team"
              value={draft.team}
              options={catalog?.teams.map((t) => ({ value: t.id, label: t.name })) ?? []}
              onChange={(team) => property({ team })}
              disabled={frozen || Boolean(existing)}
            />
          </div>
          {kind === 'projects' && (
            <>
              <div className="compact-property">
                <Combobox
                  aria-label="Project status"
                  value={draft.status}
                  options={['planned', 'in_progress', 'paused', 'completed', 'canceled'].map(
                    (value) => ({ value, label: value.replaceAll('_', ' ') }),
                  )}
                  onChange={(status) => property({ status })}
                  disabled={frozen || busy}
                />
              </div>
              <div className="compact-property">
                <Combobox
                  aria-label="Project health"
                  value={draft.health}
                  options={['on_track', 'at_risk', 'off_track'].map((value) => ({
                    value,
                    label: value.replaceAll('_', ' '),
                  }))}
                  onChange={(health) => property({ health })}
                  disabled={frozen || busy}
                />
              </div>
              <div className="compact-property">
                {draft.lead && (
                  // The lead's avatar opens their card; the picker stays the value editor.
                  <span className="property-icon">
                    <PersonChip id={draft.lead} />
                  </span>
                )}
                <Combobox
                  aria-label="Project lead"
                  value={canonicalPersonValue(catalog, draft.lead)}
                  options={[{ value: 'none', label: 'No lead' }, ...personOptions(catalog)]}
                  onChange={(lead) => property({ lead: lead === 'none' ? null : lead })}
                  disabled={frozen || busy}
                />
              </div>
            </>
          )}
          <div className="property-section-title">Dates</div>
          <DateProperty
            label="Start date"
            value={draft.start || null}
            onChange={(value) => property({ start: value ?? '' })}
            disabled={frozen || busy}
          />
          <DateProperty
            label={kind === 'projects' ? 'Target date' : 'End date'}
            value={draft.end || null}
            onChange={(value) => property({ end: value ?? '' })}
            disabled={frozen || busy}
          />
        </aside>
      </div>
    </section>
  );
}
