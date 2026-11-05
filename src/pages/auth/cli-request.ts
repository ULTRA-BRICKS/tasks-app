/** What a terminal asks the browser to approve. The server re-validates every field; this only decides what to show. */
export type CliApproval =
  | {
      kind: 'loopback';
      redirectUri: string;
      port: string;
      state: string;
      codeChallenge: string;
      confirmation: string;
      name: string;
    }
  | { kind: 'device' }
  | { kind: 'invalid'; reason: string };

const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback$/;

export function parseCliApproval(pathname: string, search: string): CliApproval {
  const query = new URLSearchParams(search);
  // The code is typed, never taken from the link: a link someone else made must not pre-fill an approval.
  if (pathname === '/cli/device') return { kind: 'device' };
  const redirectUri = query.get('redirect_uri') ?? '',
    match = LOOPBACK.exec(redirectUri),
    state = query.get('state') ?? '',
    codeChallenge = query.get('code_challenge') ?? '';
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535)
    return {
      kind: 'invalid',
      reason: 'This sign-in link does not point back to a program on this computer.',
    };
  if (query.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge))
    return { kind: 'invalid', reason: 'This sign-in link is missing its PKCE challenge.' };
  if (!/^[A-Za-z0-9._~-]{16,256}$/.test(state))
    return { kind: 'invalid', reason: 'This sign-in link is missing its state.' };
  const name = query.get('name') ?? '';
  return {
    kind: 'loopback',
    redirectUri,
    port: match[1],
    state,
    codeChallenge,
    confirmation: codeChallenge.slice(0, 6),
    name: /^[A-Za-z0-9 ._@:-]{1,64}$/.test(name) ? name : 'tasks-app CLI',
  };
}

const RETURN_KEY = 'tasks-cli-approval-return';
const RETURN_PATH = /^\/cli\/(?:authorize|device)(?:\?[^#]*)?$/;
/** Sign-in with Slack leaves the page and comes back to "/"; remember where the terminal sent the user. */
export function rememberCliApproval(pathname: string, search: string, storage: Storage) {
  const target = pathname + search;
  if (RETURN_PATH.test(target)) storage.setItem(RETURN_KEY, target);
  else storage.removeItem(RETURN_KEY);
}
/** Drops a remembered approval page (a failed Slack sign-in, or the page was shown). */
export const forgetCliApproval = (storage: Storage) => storage.removeItem(RETURN_KEY);
/** Returns the remembered approval page once, and only a /cli/ approval path. */
export function takeCliApproval(storage: Storage): string | null {
  const target = storage.getItem(RETURN_KEY);
  storage.removeItem(RETURN_KEY);
  return target && RETURN_PATH.test(target) ? target : null;
}
