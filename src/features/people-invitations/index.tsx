import './style.css';
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input, Combobox, ErrorState } from '@/shared/ui';
import { api, errorMessage } from '@/shared/api/client';
import { formatDate } from '@/shared/lib/date';
type Invitation = {
  id: string;
  email: string;
  role: string;
  created_at: string;
  expires_at: string;
  status: 'pending' | 'accepted' | 'expired' | 'unavailable';
};
export function PeopleInvitations() {
  const attempt = useRef<{ key: string; input: { email: string; role: string } } | null>(null);
  const client = useQueryClient(),
    busy = useRef(false);
  const [email, setEmail] = useState(''),
    [role, setRole] = useState('member'),
    [notice, setNotice] = useState('');
  const list = useQuery({
    queryKey: ['invitations'],
    queryFn: () => api<Invitation[]>('/v1/invitations'),
    refetchInterval: 30000,
  });
  const options = useQuery({
    queryKey: ['account-options'],
    queryFn: () =>
      api<{ invitations?: boolean; passwordReset: boolean; sharedSignIn: boolean }>(
        '/auth/options',
      ),
  });
  const emailConfigured = invitationsEnabled(options.data);
  const invite = useMutation({
    mutationFn: (input: { email: string; role: string }) => {
      if (
        !attempt.current ||
        attempt.current.input.email !== input.email ||
        attempt.current.input.role !== input.role
      )
        attempt.current = { key: crypto.randomUUID(), input };
      return api<{ email_queued: boolean; email: string }>('/v1/invitations', {
        method: 'POST',
        json: { ...input, delivery: 'email' },
        headers: { 'idempotency-key': attempt.current.key },
      });
    },
    onSuccess: (result, sent) => {
      attempt.current = null;
      setNotice(
        result.email_queued
          ? 'Invitation email queued for ' +
              result.email +
              '. They can accept directly from the email.'
          : 'The invitation exists, but the server could not queue email. Contact your workspace administrator.',
      );
      setEmail((current) => (current.trim() === sent.email ? '' : current));
      void client.invalidateQueries({ queryKey: ['invitations'] });
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  return (
    <section className="people-invitations">
      {options.data?.sharedSignIn ? (
        <>
          <h3>Add a teammate</h3>
          <p>
            Ask a Glide administrator to add the teammate’s existing Glide account to this Tasks
            workspace. Previous invitations remain as history; pending invitation links no longer
            work.
          </p>
          <p>
            <a
              href="https://git.hyperide.ai/ultrabricks/tasks-app/src/branch/release/tasks-0.4/docs/GLIDE-SIGNIN.md#adding-a-glide-member"
              target="_blank"
              rel="noopener noreferrer"
            >
              Glide administrator access setup guide
            </a>
          </p>
        </>
      ) : (
        <form
          className="stack-form settings-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy.current || !emailConfigured) return;
            const data = new FormData(event.currentTarget),
              value = data.get('email');
            if (typeof value !== 'string') return;
            setEmail(value.trim());
            busy.current = true;
            setNotice('');
            invite.mutate({ email: value.trim(), role });
          }}
        >
          <h3>Invite a teammate</h3>
          <p className="muted">
            We send the invitation by email. No manual link forwarding is needed.
          </p>
          <Input
            type="email"
            name="email"
            aria-label="Invite email"
            placeholder="name@company.com"
            autoCapitalize="none"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            maxLength={254}
            required
          />
          <Combobox
            aria-label="Invite role"
            value={role}
            onChange={setRole}
            options={['member', 'viewer', 'admin'].map((value) => ({ value, label: value }))}
          />
          <Button type="submit" disabled={invite.isPending || !emailConfigured}>
            {invite.isPending ? 'Sending invitation…' : 'Send invitation'}
          </Button>
          {emailConfigured === false && (
            <p role="alert">
              Email invitations are unavailable until the workspace sender is configured.
            </p>
          )}
          {options.error && (
            <ErrorState
              message={errorMessage(options.error)}
              retry={() => void options.refetch()}
            />
          )}
          {invite.error && <ErrorState message={errorMessage(invite.error)} />}
          {notice && <output>{notice}</output>}
        </form>
      )}
      <h3>Invitations</h3>
      {list.isPending && <p className="muted">Loading invitations…</p>}
      {list.error && (
        <ErrorState message={errorMessage(list.error)} retry={() => void list.refetch()} />
      )}
      {list.data?.length === 0 && <p className="muted">No invitations yet.</p>}
      <div className="invitation-list">
        {list.data?.map((invitation) => (
          <div className="invitation-row" key={invitation.id}>
            <div>
              <strong>{invitation.email}</strong>
              <small>
                {invitation.role} · Expires {formatDate(invitation.expires_at)}
              </small>
            </div>
            <span className={'invitation-status ' + invitation.status}>
              {invitation.status === 'unavailable'
                ? 'No longer usable'
                : invitation.status === 'pending'
                  ? 'Pending acceptance'
                  : invitation.status === 'accepted'
                    ? 'Accepted'
                    : 'Expired'}
            </span>
          </div>
        ))}
      </div>
      {list.data && list.data.length >= 500 && (
        <p className="muted">Showing the 500 most recent invitations.</p>
      )}
    </section>
  );
}

function invitationsEnabled(options?: {
  invitations?: boolean;
  sharedSignIn: boolean;
  passwordReset: boolean;
}) {
  return options?.invitations ?? (!options?.sharedSignIn && options?.passwordReset);
}
