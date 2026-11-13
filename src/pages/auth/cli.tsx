import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { Check } from 'lucide-react';
import { AuthShell } from './shell';
import { forgetCliApproval, parseCliApproval, type CliApproval } from './cli-request';
import { useMe } from '@/entities/workspace';
import { Button, ErrorState, Input } from '@/shared/ui';
import { api, errorMessage } from '@/shared/api/client';

/** Consent page for `tasks-app auth login`; the signed-in session (not a link) authorizes. */
export function CliApprovalPage() {
  const location = useLocation(),
    request = parseCliApproval(location.pathname, location.search),
    me = useMe();
  // Shown, so any approval page remembered for a Slack round trip is spent.
  useEffect(() => {
    forgetCliApproval(sessionStorage);
  }, []);
  return (
    <AuthShell
      title="Sign in tasks-app CLI"
      description={me.data ? `Signed in as ${me.data.email}` : undefined}
    >
      {request.kind === 'invalid' && <ErrorState message={request.reason} />}
      {request.kind === 'loopback' && <LoopbackApproval request={request} />}
      {request.kind === 'device' && <DeviceApproval />}
    </AuthShell>
  );
}

function LoopbackApproval({ request }: { request: Extract<CliApproval, { kind: 'loopback' }> }) {
  const [done, setDone] = useState(false);
  const decide = useMutation({
    mutationFn: (approved: boolean) =>
      api<{ redirect: string }>('/auth/cli/authorize', {
        method: 'POST',
        json: {
          redirect_uri: request.redirectUri,
          state: request.state,
          code_challenge: request.codeChallenge,
          code_challenge_method: 'S256',
          name: request.name,
          approved,
        },
      }),
    onSuccess: ({ redirect }) => {
      setDone(true);
      window.location.assign(redirect);
    },
  });
  return (
    <>
      <p>
        A program named <strong>{request.name}</strong> on this computer (port {request.port}) is
        asking to sign in as you.
      </p>
      <p>
        Confirmation code: <strong>{request.confirmation}</strong>. It must match the code your
        terminal printed.
      </p>
      <p>
        Your CLI will receive your own read and write access (viewers: read only), never admin.
        After it confirms the credential was saved, access remains valid until you revoke it. Until
        that confirmation, the credential expires after 90 days. You can revoke it under Settings →
        API &amp; CLI.
      </p>
      <p>
        Approve only if you just ran <code>tasks-app auth login</code>.
      </p>
      {decide.error && <ErrorState message={errorMessage(decide.error)} />}
      {done ? (
        <output>Returning to your terminal…</output>
      ) : (
        <div className="stack-form">
          <Button variant="default" disabled={decide.isPending} onClick={() => decide.mutate(true)}>
            <Check size={16} aria-hidden="true" /> Authorize
          </Button>
          <Button disabled={decide.isPending} onClick={() => decide.mutate(false)}>
            Cancel
          </Button>
        </div>
      )}
    </>
  );
}

function DeviceApproval() {
  const [code, setCode] = useState(''),
    [confirming, setConfirming] = useState(false),
    me = useMe();
  const approve = useMutation({
    mutationFn: () =>
      api<{ ok: true }>('/auth/cli/device/approve', { method: 'POST', json: { user_code: code } }),
  });
  if (approve.isSuccess)
    return <output>Approved. Return to your terminal; it will finish signing in.</output>;
  // Typing a code is not consent: someone else may have sent this page with their own code.
  if (confirming)
    return (
      <>
        <p>
          Code <strong>{code.trim()}</strong> will give the program that showed it your own read and
          write access (viewers: read only), never admin, as <strong>{me.data?.email}</strong>.
          After the CLI confirms the credential was saved, access remains valid until revoked. Until
          that confirmation, the credential expires after 30 days.
        </p>
        <p>
          Approve only if you started this sign-in yourself by running{' '}
          <code>tasks-app auth login</code> and read this code in your own terminal. If anyone else
          asked you to enter a code, cancel: they are trying to get access to your workspace.
        </p>
        {approve.error && <ErrorState message={errorMessage(approve.error)} />}
        <div className="stack-form">
          <Button variant="default" disabled={approve.isPending} onClick={() => approve.mutate()}>
            <Check size={16} aria-hidden="true" /> Approve
          </Button>
          <Button disabled={approve.isPending} onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </div>
      </>
    );
  return (
    <form
      className="stack-form"
      onSubmit={(event) => {
        event.preventDefault();
        setConfirming(true);
      }}
    >
      <label>
        Code shown in your terminal
        <Input
          data-autofocus
          name="user_code"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={16}
          value={code}
          onChange={(event) => setCode(event.target.value.toUpperCase())}
          required
        />
      </label>
      <p>
        Approve only if you started this sign-in yourself from your own terminal. Someone who asks
        you to type a code here is trying to get access to your workspace.
      </p>
      <Button variant="default" type="submit" disabled={code.trim() === ''}>
        Continue
      </Button>
    </form>
  );
}
