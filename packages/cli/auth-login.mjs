// `tasks-app auth login`, and the rule that a stored credential never leaves its origin. They live
// here, not in tickets.mjs, because that file already carries every other command.
import { fstatSync } from 'node:fs';
import { TicketsClient } from '../sdk/index.mjs';
import { browserLogin } from './browser-login.mjs';
import { completeStoredCredentialOrWarn } from './credential-completion.mjs';

const usageError = (message, code) => Object.assign(new Error(message), { status: 422, code });

/** What fd 0 is attached to; /dev/null and terminals are neither a pipe nor a file. */
function stdinKind() {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isSocket() ? 'fifo' : stat.isFile() ? 'file' : 'other';
  } catch {
    return 'other';
  }
}

async function readPipedToken(required) {
  if (process.stdin.isTTY)
    throw new Error('Pipe a personal API token from Settings → API tokens into this command.');
  let token = '';
  for await (const chunk of process.stdin) {
    token += chunk;
    if (token.length > 4096) throw new Error('Token input is too long');
  }
  return required(token.trim(), 'token');
}

// A piped token used to be the only login; never discard one silently and start a browser flow.
function refusePipedInput(device) {
  if (!device && !process.stdin.isTTY && ['fifo', 'file'].includes(stdinKind()))
    throw usageError(
      'Piped input is ignored without --with-token: run auth login --url URL --with-token < token.txt (or add --device, or redirect stdin from /dev/null)',
      'USAGE',
    );
}

function loginSeconds(value) {
  const seconds = value === undefined ? 300 : Number(value);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 900)
    throw usageError('--login-timeout must be an integer from 1 to 900');
  return seconds;
}

async function browserFlow({ o, target, timeout, required, terminal }) {
  refusePipedInput(o.device);
  required(target, '--url');
  const login = await browserLogin({
    url: target,
    timeout,
    waitMs: loginSeconds(o['login-timeout']) * 1000,
    device: o.device,
  });
  console.error(`Signed in as ${terminal(login.user?.email)} (${terminal(login.workspace?.name)})`);
  return {
    token: login.token,
    stored: {
      url: login.origin,
      id: login.id,
      expires_at: login.expires_at,
      ...(login.delivery_pending === true ? { pending_completion: true } : {}),
    },
  };
}

export async function authLogin({ o, url, config, timeout, required, terminal, save, load, lock }) {
  const { token, stored } = o['with-token']
    ? // As before browser sign-in existed: any URL is accepted and the credential binds to its origin.
      { token: await readPipedToken(required), stored: { url: new URL(url).origin } }
    : await browserFlow({
        o,
        target: o.url || process.env.TICKETS_URL || config.url,
        timeout,
        required,
        terminal,
      });
  const client = new TicketsClient({ url: stored.url, token, timeout });
  if (o['with-token']) {
    const profile = await client.request('/api/v1/me');
    if (profile.token_id) stored.id = profile.token_id;
    if (Object.hasOwn(profile, 'token_expires_at')) stored.expires_at = profile.token_expires_at;
    if (profile.delivery_pending === true) stored.pending_completion = true;
  }
  const credential = { ...stored, token };
  try {
    await lock(() => save(credential));
  } catch (error) {
    // Only our newly delivered grant is eligible for cleanup, never an existing pasted token.
    if (!o['with-token'] && stored.pending_completion && stored.id)
      await client.request('/api/v1/tokens/' + stored.id, { method: 'DELETE' }).catch(() => {});
    throw error;
  }
  await completeStoredCredentialOrWarn({ config: credential, save, load, lock, client }, terminal);
  console.log('Authenticated. Credential stored in local 0600 file.');
}

/** A stored credential is bound to the origin it was issued for; never replay it elsewhere. */
export function assertStoredOrigin(url, config) {
  if (process.env.TICKETS_TOKEN || !config.token || !config.url) return;
  const stored = new URL(config.url).origin;
  if (new URL(url).origin !== stored)
    throw Object.assign(
      new Error(`The stored credential belongs to ${stored}; run auth login --url ${url}`),
      { status: 401, code: 'ORIGIN_MISMATCH' },
    );
}
