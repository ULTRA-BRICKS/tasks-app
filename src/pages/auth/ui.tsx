import { useEphemeralLinkToken } from './password-reset';
import { useEffect, useId, useRef, useState, type MouseEvent, type ComponentProps } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AuthShell } from './shell';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { Button, Input, ErrorState, Loading } from '@/shared/ui';
import { api, errorMessage, ApiError, resumeSharedSignIn } from '@/shared/api/client';
import { clearBrowserSession } from '@/entities/workspace';
import { draftPersistence } from '@/shared/lib/draft-persistence';
import { recheckBrowserSession } from '@/shared/api/client';
type SignInOptions = {
  passwordReset: boolean;
  sharedSignIn: boolean;
  sharedReturnUrl?: string;
  conlocaSignInUrl?: string;
  recoveryUrl?: string;
};
export function DraftSignInRecovery({ onCheck }: { onCheck: () => void }) {
  return (
    <div>
      <p>
        This tab holds unsaved work or recovery history that has not been saved elsewhere. Keep it
        open. Sign in to the same account in a new tab, then return here. If another account is
        already open there, sign out in that tab first; this ends its shared Tasks and Chat session.
      </p>
      <a className="button button-default" href="/login" target="_blank" rel="noopener noreferrer">
        Sign in in another tab
      </a>
      <Button
        onClick={() => {
          if (recheckBrowserSession()) onCheck();
        }}
      >
        Check this tab’s session
      </Button>
    </div>
  );
}
function LoginShell({ children, ...props }: ComponentProps<typeof AuthShell>) {
  const { data: notice } = useQuery<string | null>({
    queryKey: ['browser-signout-notice'],
    queryFn: () => null,
    enabled: false,
  });
  return (
    <AuthShell {...props}>
      {notice && <output className="auth-intro">{notice}</output>}
      {children}
    </AuthShell>
  );
}
export function LoginPage({ sessionError }: { sessionError?: ApiError } = {}) {
  const client = useQueryClient();
  const options = useQuery({
    queryKey: ['account-options'],
    queryFn: () => api<SignInOptions>('/auth/options'),
  });
  if (draftPersistence.hasMemoryOnly())
    return (
      <LoginShell title="Sign in without leaving your open work">
        {sessionError?.code === 'ACCOUNT_RESTORE_REQUIRED' && (
          <p role="alert">{sessionError.message}</p>
        )}
        <DraftSignInRecovery onCheck={() => void client.invalidateQueries({ queryKey: ['me'] })} />
      </LoginShell>
    );
  if (options.isPending)
    return (
      <LoginShell title="Welcome back">
        <Loading label="Loading sign-in options" />
      </LoginShell>
    );
  if (options.error && !options.data)
    return (
      <LoginShell title="Sign-in is unavailable">
        <ErrorState message={errorMessage(options.error)} retry={() => void options.refetch()} />
      </LoginShell>
    );
  return (
    <LoginForm
      options={options.data!}
      sessionError={sessionError}
      optionsError={options.error}
      retryOptions={() => void options.refetch()}
    />
  );
}
function handoffExpired(ready: boolean, error?: ApiError, previous?: ApiError) {
  return ready && error?.status === 401 && error !== previous;
}
function LoginForm({
  options,
  sessionError,
  optionsError,
  retryOptions,
}: {
  options: SignInOptions;
  sessionError?: ApiError;
  optionsError: unknown;
  retryOptions: () => void;
}) {
  const navigate = useNavigate();
  const location = useLocation(),
    passwordId = useId(),
    mfaMessageId = useId();
  const submitting = useRef(false);
  const handoffError = useRef(sessionError);
  const mfaInput = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState(() =>
      typeof location.state?.email === 'string' ? location.state.email.slice(0, 254) : '',
    ),
    [password, setPassword] = useState(''),
    [mfaToken, setMfaToken] = useState(''),
    [mfaRequired, setMfaRequired] = useState(false),
    [handoffReady, setHandoffReady] = useState(false),
    [sessionEnded, setSessionEnded] = useState(false),
    client = useQueryClient();
  const mutation = useMutation({
    mutationFn: (input: { email: string; password: string; mfa_token?: string }) =>
      api<{ sharedReturnUrl?: string }>('/auth/login', { method: 'POST', json: input }),
    onSuccess: (result) => {
      if (result.sharedReturnUrl) {
        handoffError.current = sessionError;
        setHandoffReady(true);
        window.location.assign(
          result.sharedReturnUrl +
            '?' +
            new URLSearchParams({
              app: 'tasks',
              path: location.pathname + location.search + location.hash,
            }).toString(),
        );
        return;
      }
      void client.invalidateQueries({ queryKey: ['me'] });
    },
    onError: (error) => {
      if (
        error instanceof ApiError &&
        ['GLIDE_MFA_REQUIRED', 'GLIDE_MFA_REJECTED'].includes(error.code)
      ) {
        setMfaRequired(true);
        setMfaToken('');
      }
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  const resetLogin = mutation.reset;
  useEffect(() => {
    if (!handoffExpired(handoffReady, sessionError, handoffError.current)) return;
    setHandoffReady(false);
    setSessionEnded(true);
    setPassword('');
    setMfaToken('');
    setMfaRequired(false);
    resetLogin();
  }, [handoffReady, sessionError, resetLogin]);
  useEffect(() => {
    if (mfaRequired && !mutation.isPending) mfaInput.current?.focus();
  }, [mfaRequired, mutation.isPending, mutation.error]);
  if (handoffReady)
    return (
      <LoginShell
        title="Finish shared Glide sign-in"
        description="Your password was accepted. Complete the shared session to open Tasks and Chat."
      >
        <p>
          If the next page did not open, continue here. You do not need to enter your password
          again.
        </p>
        <Button
          variant="default"
          onClick={() => {
            resumeSharedSignIn();
            void client.invalidateQueries({ queryKey: ['me'] });
          }}
        >
          Finish shared Glide sign-in
        </Button>
      </LoginShell>
    );
  return (
    <LoginShell
      title="Welcome back"
      description={
        options.sharedSignIn
          ? 'One Glide account for Tasks and Chat.'
          : 'Sign in to your workspace.'
      }
      footer={
        <>
          <ShieldCheck size={16} aria-hidden="true" />
          <span>
            Invite-only workspace.
            <br />
            Ask your workspace owner for access.
          </span>
        </>
      }
    >
      <LoginStatus
        sessionEnded={sessionEnded}
        optionsError={optionsError}
        retryOptions={retryOptions}
      />
      <ConlocaEntry
        url={options.conlocaSignInUrl}
        pending={mutation.isPending || Boolean(optionsError)}
        path={location.pathname + location.search + location.hash}
      />
      <form
        className="stack-form auth-form"
        onInput={(event) => {
          if (submitting.current) return;
          // Editing one field must adopt silent autofill in its sibling before React renders.
          const data = new FormData(event.currentTarget);
          const address = data.get('email'),
            secret = data.get('password');
          if (
            (typeof address === 'string' && address !== email) ||
            (typeof secret === 'string' && secret !== password)
          ) {
            setMfaRequired(false);
            setMfaToken('');
            mutation.reset();
          }
          if (typeof address === 'string') setEmail(address);
          if (typeof secret === 'string') setPassword(secret);
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (submitting.current || optionsError) return;
          // Browser autofill can update the fields without a React change event.
          const data = new FormData(e.currentTarget);
          const address = data.get('email'),
            secret = data.get('password');
          if (typeof address !== 'string' || typeof secret !== 'string') return;
          const code = data.get('mfa_token');
          const input = {
            email: address.trim(),
            password: secret,
            ...(mfaRequired ? { mfa_token: typeof code === 'string' ? code.trim() : '' } : {}),
          };
          setEmail(input.email);
          setPassword(input.password);
          // Lock synchronously: mutation.isPending changes only on the next render.
          submitting.current = true;
          setSessionEnded(false);
          mutation.mutate(input);
        }}
      >
        <label className="auth-field">
          <span className="auth-field-heading">
            {options.sharedSignIn ? 'Email or username' : 'Email'}
          </span>
          <Input
            data-autofocus
            type={options.sharedSignIn ? 'text' : 'email'}
            name="email"
            disabled={mutation.isPending}
            autoComplete="username"
            maxLength={254}
            value={email}
            onChange={(e) => {
              if (!submitting.current) setEmail(e.target.value);
            }}
            required
          />
        </label>
        <div className="auth-field auth-password-field">
          <div className="auth-field-heading">
            <label htmlFor={passwordId}>Password</label>
            {options.recoveryUrl && (
              <a
                className="auth-recovery-link"
                href={mutation.isPending ? undefined : options.recoveryUrl}
              >
                Forgot Glide password?
              </a>
            )}
            {!options.sharedSignIn && (
              <Link
                className="auth-recovery-link"
                to="/forgot-password"
                state={{ email: email.trim() }}
                onClick={(event: MouseEvent<HTMLAnchorElement>) => {
                  if (submitting.current) {
                    event.preventDefault();
                    return;
                  }
                  if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.altKey ||
                    event.shiftKey
                  )
                    return;
                  const form = event.currentTarget.closest('form');
                  const address = form ? new FormData(form).get('email') : email;
                  event.preventDefault();
                  void navigate('/forgot-password', {
                    state: { email: typeof address === 'string' ? address.trim() : email.trim() },
                  });
                }}
              >
                Forgot password?
              </Link>
            )}
          </div>
          <Input
            id={passwordId}
            disabled={mutation.isPending}
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              if (!submitting.current) setPassword(e.target.value);
            }}
            required
          />
        </div>
        {mfaRequired && (
          <label className="auth-field">
            <span className="auth-field-heading">Authentication code</span>
            <Input
              name="mfa_token"
              disabled={mutation.isPending}
              inputMode="numeric"
              autoComplete="one-time-code"
              value={mfaToken}
              onChange={(event) => setMfaToken(event.target.value)}
              minLength={6}
              maxLength={10}
              pattern="[0-9]{6,10}"
              required
              ref={mfaInput}
              aria-invalid={
                mutation.error instanceof ApiError && mutation.error.code === 'GLIDE_MFA_REJECTED'
              }
              aria-describedby={mutation.error ? mfaMessageId : undefined}
            />
          </label>
        )}
        <LoginError error={mutation.error} messageId={mfaMessageId} />
        <Button
          className="auth-submit"
          variant="default"
          type="submit"
          disabled={mutation.isPending || Boolean(optionsError)}
        >
          {mutation.isPending ? 'Signing in…' : 'Continue'}
          <ArrowRight size={18} aria-hidden="true" />
        </Button>
      </form>
      {import.meta.env.DEV && (
        <p className="dev-hint">
          Local demo after <code>bun run setup -- --demo</code>:<br />
          demo@example.test · local-demo-password
        </p>
      )}
    </LoginShell>
  );
}
function LoginStatus({
  sessionEnded,
  optionsError,
  retryOptions,
}: {
  sessionEnded: boolean;
  optionsError: unknown;
  retryOptions: () => void;
}) {
  return (
    <>
      {sessionEnded && <p role="alert">Your Glide session ended. Sign in again.</p>}
      {optionsError != null && (
        <ErrorState
          message={
            'Could not refresh sign-in options. Your entered details are kept. ' +
            errorMessage(optionsError)
          }
          retry={retryOptions}
        />
      )}
    </>
  );
}
function ConlocaEntry({ url, pending, path }: { url?: string; pending: boolean; path: string }) {
  if (!url) return null;
  return (
    <>
      <a
        className="button button-default auth-submit"
        aria-disabled={pending}
        tabIndex={pending ? -1 : undefined}
        href={
          pending ? undefined : url + '?' + new URLSearchParams({ app: 'tasks', path }).toString()
        }
      >
        Continue with Conloca
      </a>
      <p className="muted">Or use your Glide password.</p>
    </>
  );
}
function LoginError({ error, messageId }: { error: unknown; messageId: string }) {
  if (!error) return null;
  return (
    <div id={messageId}>
      {error instanceof ApiError && error.code === 'GLIDE_MFA_REQUIRED' ? (
        <p className="muted">{error.message}</p>
      ) : (
        <ErrorState message={errorMessage(error)} />
      )}
    </div>
  );
}
export function GlideAccessDeniedPage({
  logoutProof,
  account,
}: {
  logoutProof?: string;
  account?: { id: string; label: string };
}) {
  const [reviewedAccount, setReviewedAccount] = useState(account?.id);
  const changed = account?.id !== reviewedAccount;
  const client = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api('/auth/logout', { method: 'POST', json: { logout_proof: logoutProof } }),
    onSuccess: async () => {
      await clearBrowserSession(client);
      if (draftPersistence.hasMemoryOnly()) return;
      window.location.assign(
        window.location.pathname + window.location.search + window.location.hash,
      );
    },
  });
  return (
    <AuthShell
      title="This Glide account does not have Tasks access"
      description="Ask a workspace owner to add your account, or sign out to use another Glide account."
    >
      <p>
        Current Glide account: <strong>{account?.label || 'Unavailable'}</strong>.
      </p>
      {changed && (
        <p role="alert">The Glide account changed. Review this account before signing out.</p>
      )}
      <p className="muted">Signing out ends this browser’s shared Tasks and Chat session.</p>
      {changed && (
        <Button
          onClick={() => {
            setReviewedAccount(account?.id);
            logout.reset();
          }}
        >
          Review current Glide account
        </Button>
      )}
      {logout.error && <ErrorState message={errorMessage(logout.error)} />}
      <Button
        variant="default"
        disabled={logout.isPending || !logoutProof || !account || changed}
        onClick={() => logout.mutate()}
      >
        {logout.isPending ? 'Signing out…' : `Sign out ${account?.label || 'of Glide'}`}
      </Button>
    </AuthShell>
  );
}
export function InvitePage() {
  const token = useEphemeralLinkToken();
  const options = useQuery({
    queryKey: ['account-options'],
    queryFn: () => api<{ sharedSignIn: boolean }>('/auth/options'),
  });
  if (options.isPending)
    return (
      <AuthShell title="Join your team.">
        <Loading label="Loading invitation options" />
      </AuthShell>
    );
  if (options.error)
    return (
      <AuthShell title="Join your team.">
        <ErrorState message={errorMessage(options.error)} retry={() => void options.refetch()} />
      </AuthShell>
    );
  if (options.data.sharedSignIn)
    return (
      <AuthShell
        title="This password invitation is no longer used"
        description="Tasks uses your shared Glide account."
      >
        <p>
          Tasks uses your Glide account. Ask your workspace owner to add your Glide account to
          Tasks. This link cannot create a separate password account.
        </p>
        <Link className="button button-default auth-submit" to="/login">
          Continue to Glide sign-in
        </Link>
      </AuthShell>
    );
  return <StandaloneInvite token={token} />;
}
function StandaloneInvite({ token }: { token: string }) {
  const [name, setName] = useState(''),
    [password, setPassword] = useState('');
  const mutation = useMutation({
    mutationFn: () =>
      api<{ email: string }>('/auth/accept-invite', {
        method: 'POST',
        json: { token: token, name, password },
      }),
  });
  return (
    <AuthShell title="Join your team." description="Accept your invitation to Tasks.">
      {mutation.isSuccess ? (
        <>
          <p>Your invitation was accepted. Sign in with your email and password.</p>
          <Link
            className="button button-default auth-submit"
            to="/login"
            state={{ email: mutation.data.email }}
          >
            Continue to sign in
          </Link>
        </>
      ) : !token ? (
        <>
          <p>This invitation link is incomplete. Ask your workspace owner for a new invitation.</p>
          <Link className="auth-back-link" to="/login">
            Back to sign in
          </Link>
        </>
      ) : (
        <form
          className="stack-form"
          onSubmit={(e) => {
            e.preventDefault();
            mutation.mutate();
          }}
        >
          <label>
            Your name
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              autoComplete="name"
            />
          </label>
          <label>
            Password
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={12}
              maxLength={256}
              required
              autoComplete="new-password"
            />
          </label>
          <p className="muted">
            Use at least 12 characters. Existing members must use their existing account password.
          </p>
          {mutation.error && <ErrorState message={errorMessage(mutation.error)} />}
          <Button variant="default" type="submit" disabled={mutation.isPending || !token}>
            Accept invitation
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
