// Browser sign-in for the tasks-app CLI (`tasks-app auth login --url <origin>`).
//
// Two grants, both ending in an origin-bound, revocable personal API token minted by issueToken():
//  - loopback (RFC 8252): the CLI listens on 127.0.0.1, sends the browser to /cli/authorize with
//    state + S256 PKCE, and receives a one-time code on http://127.0.0.1:<port>/callback;
//  - device code (RFC 8628 shape) for machines without a usable browser. The device_code is signed
//    and expiring; a short-lived registered request proves that the typed user_code is still active.
//
// Login proofs expire quickly. A finite pending CLI credential becomes valid until revoked only
// after the authenticated CLI confirms durable storage; reset and membership checks still apply.
//
// One-time approval proofs live in mcp_oauth_codes (hash, user, workspace, payload, expiry).
// Their keys are HMACs under the server secret, so no client-chosen string (for example one sent to
// the MCP token endpoint, which hashes whatever code it is given) can hash onto a CLI row. Codes are
// consumed with a conditional DELETE. Tokens are minted only at exchange time, after PKCE or the
// device proof.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { AppError, assert, requirePermission } from '../../core/errors.mjs';
import { constantEqual, now } from '../../core/crypto.mjs';
import { issueToken, sessionScopes } from './service.mjs';
import { sealGlideApproval } from './glide-session.mjs';
import { deliverCredential } from './cli-credential-delivery.mjs';

const CODE_SECONDS = 300;
const DEVICE_SECONDS = 600;
const DEVICE_INTERVAL_SECONDS = 5;
// Without vowels or look-alikes so a code read aloud or typed cannot spell words or be misread.
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_LENGTH = 10;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const expires = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();
const codeHash = (signingKey, kind, value) =>
  createHmac('sha256', signingKey).update(`cli-auth-row:${kind}:${value}`).digest('hex');

/** Accepts only http://127.0.0.1:<unprivileged port>/callback, byte for byte. */
function parseLoopbackRedirect(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  const port = Number(url?.port);
  assert(
    url &&
      url.href === value &&
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      Number.isInteger(port) &&
      port >= 1024 &&
      port <= 65535 &&
      url.pathname === '/callback' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password,
    400,
    'invalid_request',
    'The CLI callback must be exactly http://127.0.0.1:<port>/callback',
  );
  return url;
}

const ALPHABET_SIZE = USER_CODE_ALPHABET.length;
/**
 * Last letter of a code, by Luhn mod N. Unlike a plain weighted sum it catches every single-letter
 * typo for any alphabet size (doubling is a bijection on 0..N-1) and most swaps of neighbours.
 */
function checkLetter(body) {
  let sum = 0,
    factor = 2;
  for (let i = body.length - 1; i >= 0; i--) {
    const addend = factor * USER_CODE_ALPHABET.indexOf(body[i]);
    factor = factor === 2 ? 1 : 2;
    sum += Math.floor(addend / ALPHABET_SIZE) + (addend % ALPHABET_SIZE);
  }
  return USER_CODE_ALPHABET[(ALPHABET_SIZE - (sum % ALPHABET_SIZE)) % ALPHABET_SIZE];
}
/** 9 random letters by rejection sampling (no letter likelier than another) plus a check letter. */
function userCode(signingKey, nonce) {
  const unbiased = 256 - (256 % ALPHABET_SIZE);
  const bodyLength = USER_CODE_LENGTH - 1;
  let code = '';
  for (let counter = 0; code.length < bodyLength; counter++)
    for (const byte of createHmac('sha256', signingKey)
      .update(`cli-user-code:${nonce}:${counter}`)
      .digest())
      if (byte < unbiased && code.length < bodyLength)
        code += USER_CODE_ALPHABET[byte % ALPHABET_SIZE];
  return code + checkLetter(code);
}
export const formatUserCode = (code) => `${code.slice(0, 5)}-${code.slice(5)}`;
export function normalizeUserCode(value) {
  const code = String(value ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '');
  const shaped = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`).test(code);
  // A typo is refused here, not shown as "Approved" while the terminal waits: the check letter
  // rejects every single-letter substitution (see checkLetter).
  return shaped && checkLetter(code.slice(0, -1)) === code.at(-1) ? code : null;
}

/** Make a signed device proof; the HTTP endpoint registers it before showing its user code. */
export function startDevice({ signingKey, origin, expires_in = DEVICE_SECONDS }) {
  const nonce = randomBytes(16).toString('base64url'),
    payload = Buffer.from(JSON.stringify({ exp: Date.now() + expires_in * 1000, nonce })).toString(
      'base64url',
    ),
    mac = createHmac('sha256', signingKey).update(`cli-device:${payload}`).digest('base64url'),
    user = formatUserCode(userCode(signingKey, nonce)),
    verification = new URL('/cli/device', origin);
  return {
    device_code: `dc.${payload}.${mac}`,
    user_code: user,
    verification_uri: verification.href,
    origin,
    expires_in,
    interval: DEVICE_INTERVAL_SECONDS,
  };
}

/**
 * Register the actual approval window so the browser cannot approve a dead, stateless code.
 * No limiter: the endpoint is anonymous, so one shared bucket would let anyone lock every user out
 * of device sign-in. Each row expires with its code and expired rows are swept here.
 */
export async function startDeviceRequest(tx, options) {
  const device = startDevice(options);
  const code = normalizeUserCode(device.user_code);
  const deadline = new Date(
    openDeviceCode(options.signingKey, device.device_code, { allowExpired: true }).exp,
  ).toISOString();
  await tx.exec('DELETE FROM cli_device_requests WHERE expires_at<=?', [now()]);
  await tx.exec('DELETE FROM cli_credential_deliveries WHERE expires_at<=?', [now()]);
  await tx.exec('INSERT INTO cli_device_requests(hash,expires_at) VALUES(?,?)', [
    codeHash(options.signingKey, 'device', code),
    deadline,
  ]);
  return device;
}

function openDeviceCode(signingKey, value, { allowExpired = false } = {}) {
  const [prefix, payload, mac, ...rest] = String(value ?? '').split('.');
  assert(
    prefix === 'dc' &&
      rest.length === 0 &&
      BASE64URL.test(payload ?? '') &&
      BASE64URL.test(mac ?? '') &&
      constantEqual(
        createHmac('sha256', signingKey).update(`cli-device:${payload}`).digest('base64url'),
        mac,
      ),
    400,
    'invalid_grant',
    'The device code is invalid',
  );
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url'));
  } catch {
    data = null;
  }
  assert(
    typeof data?.nonce === 'string' && Number.isFinite(data.exp),
    400,
    'invalid_grant',
    'The device code is invalid',
  );
  assert(
    allowExpired || data.exp > Date.now(),
    400,
    'expired_token',
    'The device code expired; run login again',
  );
  return data;
}

// State, challenge, method and client name are validated once, by the CliAuthorize schema (422).
// Only the callback URL needs more than a pattern: it must round-trip byte for byte.
const validateRequest = (input) => parseLoopbackRedirect(input.redirect_uri);
/** Builds the loopback redirect the browser follows; a denial carries only the state. */
export async function approveLoopback(
  tx,
  actor,
  input,
  { origin, signingKey, nativeSessionToken },
) {
  requirePermission(actor, 'read');
  const redirect = validateRequest(input);
  redirect.searchParams.set('state', input.state);
  redirect.searchParams.set('iss', origin);
  if (input.approved !== true) {
    redirect.searchParams.set('error', 'access_denied');
    return redirect.href;
  }
  const code = randomBytes(32).toString('base64url');
  const hash = codeHash(signingKey, 'loopback', code);
  const glideProof = nativeSessionToken
    ? sealGlideApproval(nativeSessionToken, signingKey, {
        hash,
        userId: actor.id,
        workspaceId: actor.workspace_id,
        tokenHash: actor.token_hash,
      })
    : undefined;
  await tx.exec('DELETE FROM mcp_oauth_codes WHERE expires_at<?', [now()]);
  await tx.exec(
    'INSERT INTO mcp_oauth_codes(hash,user_id,workspace_id,payload,expires_at) VALUES(?,?,?,?,?)',
    [
      hash,
      actor.id,
      actor.workspace_id,
      JSON.stringify({
        kind: 'cli-loopback',
        redirect_uri: input.redirect_uri,
        code_challenge: input.code_challenge,
        name: input.name ?? 'tasks-app CLI',
        session: actor.token_hash,
        ...(glideProof ? { glide_session: glideProof } : {}),
      }),
      expires(CODE_SECONDS),
    ],
  );
  redirect.searchParams.set('code', code);
  return redirect.href;
}
export async function approveDevice(tx, actor, input, { signingKey, nativeSessionToken }) {
  requirePermission(actor, 'read');
  const code = normalizeUserCode(input.user_code);
  assert(code, 400, 'invalid_request', 'Enter the code exactly as the terminal shows it');
  await tx.exec('DELETE FROM mcp_oauth_codes WHERE expires_at<?', [now()]);
  const hash = codeHash(signingKey, 'device', code);
  const glideProof = nativeSessionToken
    ? sealGlideApproval(nativeSessionToken, signingKey, {
        hash,
        userId: actor.id,
        workspaceId: actor.workspace_id,
        tokenHash: actor.token_hash,
      })
    : undefined;
  await tx.lock('cli-auth:' + hash);
  assert(
    !(await tx.one('SELECT hash FROM mcp_oauth_codes WHERE hash IN (?,?)', [
      hash,
      codeHash(signingKey, 'device-used', code),
    ])),
    409,
    'already_approved',
    'This code was already approved',
  );
  const pending = await tx.one(
    'SELECT expires_at FROM cli_device_requests WHERE hash=? AND expires_at>?',
    [hash, now()],
  );
  assert(
    pending,
    400,
    'expired_token',
    'This sign-in code expired or is not active. Run login again in the terminal.',
  );
  await tx.exec(
    'INSERT INTO mcp_oauth_codes(hash,user_id,workspace_id,payload,expires_at) VALUES(?,?,?,?,?)',
    [
      hash,
      actor.id,
      actor.workspace_id,
      JSON.stringify({
        kind: 'cli-device',
        name: 'tasks-app CLI (device code)',
        session: actor.token_hash,
        ...(glideProof ? { glide_session: glideProof } : {}),
      }),
      pending.expires_at,
    ],
  );
  return { ok: true };
}

async function mint(tx, row, grant, origin, sharedSession, sharedMode) {
  assert(
    !sharedMode || grant.glide_session,
    400,
    'invalid_grant',
    'Approve this sign-in again with the current Glide account.',
  );
  assert(
    !grant.glide_session || sharedMode,
    400,
    'invalid_grant',
    'The sign-in authority changed. Start sign-in again.',
  );
  // A device poll may race approval after its preparation read. Preserve polling; rollback
  // restores the unconsumed row and the next poll validates the newly visible native proof.
  assert(
    !grant.glide_session || sharedSession,
    400,
    grant.kind === 'cli-device' ? 'authorization_pending' : 'invalid_grant',
    'Waiting to validate the browser approval',
  );
  // The same per-user lock login and password reset take: a reset that deletes this
  // user's sessions and tokens cannot interleave with a mint that would outlive it.
  await tx.lock('identity:user:' + row.user_id);
  const member = await tx.one('SELECT role FROM memberships WHERE workspace_id=? AND user_id=?', [
    row.workspace_id,
    row.user_id,
  ]);
  assert(member, 400, 'invalid_grant', 'Membership no longer exists');
  // An approval is only as good as the browser session that gave it: logout, expiry and password
  // reset delete that session, and a code approved earlier must not outlive them.
  assert(
    grant.glide_session
      ? sharedSession?.approvalHash === row.hash &&
          sharedSession.tokenHash === grant.session &&
          sharedSession.userId === row.user_id &&
          sharedSession.workspaceId === row.workspace_id
      : await tx.one('SELECT hash FROM sessions WHERE hash=? AND user_id=? AND expires_at>?', [
          grant.session,
          row.user_id,
          now(),
        ]),
    400,
    'invalid_grant',
    'The browser session that approved this sign-in has ended',
  );
  // The CLI never receives admin: workspace administration stays in the signed-in web session.
  const scopes = sessionScopes(member.role).filter((s) => s !== 'admin');
  const actor = { id: row.user_id, workspace_id: row.workspace_id, role: member.role, scopes };
  const token = await issueToken(tx, actor, {
    name: `CLI ${grant.name}`.slice(0, 100),
    scopes,
    days: grant.kind === 'cli-device' ? 30 : 90,
    cli_pending: true,
  });
  const profile = await tx.one(
    'SELECT u.name AS user_name,u.email,w.name AS workspace_name,w.slug FROM users u,workspaces w WHERE u.id=? AND w.id=?',
    [row.user_id, row.workspace_id],
  );
  return {
    token_type: 'Bearer',
    token: token.token,
    id: token.id,
    scopes: token.scopes,
    expires_at: token.expires_at,
    delivery_pending: true,
    origin,
    user: { name: profile.user_name, email: profile.email },
    workspace: { name: profile.workspace_name, slug: profile.slug },
  };
}
async function consume(tx, hash, kind) {
  const row = await tx.one('SELECT * FROM mcp_oauth_codes WHERE hash=? AND expires_at>?', [
    hash,
    now(),
  ]);
  const grant = row && JSON.parse(row.payload);
  if (!row || grant.kind !== kind) return null;
  const taken = await tx.exec('DELETE FROM mcp_oauth_codes WHERE hash=?', [hash]);
  return taken.changes === 1 ? { row, grant } : null;
}
async function exchangeLoopback(tx, input, { signingKey, origin, sharedSession, sharedMode }) {
  assert(
    typeof input.code === 'string',
    400,
    'invalid_grant',
    'The code is invalid, expired or already used',
  );
  const hash = codeHash(signingKey, 'loopback', input.code);
  await tx.lock('cli-auth:' + hash);
  const found = await consume(tx, hash, 'cli-loopback');
  assert(found, 400, 'invalid_grant', 'The code is invalid, expired or already used');
  assert(
    found.grant.redirect_uri === input.redirect_uri,
    400,
    'invalid_grant',
    'The redirect URI does not match the authorization',
  );
  assert(
    typeof input.code_verifier === 'string' &&
      constantEqual(
        createHash('sha256').update(input.code_verifier).digest('base64url'),
        found.grant.code_challenge,
      ),
    400,
    'invalid_grant',
    'PKCE verification failed',
  );
  return mint(tx, found.row, found.grant, origin, sharedSession, sharedMode);
}
async function exchangeDevice(tx, input, { signingKey, origin, sharedSession, sharedMode }) {
  const device = openDeviceCode(signingKey, input.device_code),
    code = userCode(signingKey, device.nonce),
    hash = codeHash(signingKey, 'device', code),
    spent = codeHash(signingKey, 'device-used', code);
  await tx.lock('cli-auth:' + hash);
  assert(
    !(await tx.one('SELECT hash FROM mcp_oauth_codes WHERE hash=?', [spent])),
    400,
    'invalid_grant',
    'This device code was already used',
  );
  const found = await consume(tx, hash, 'cli-device');
  if (!found)
    throw new AppError(400, 'authorization_pending', 'Waiting for approval in the browser');
  const minted = await mint(tx, found.row, found.grant, origin, sharedSession, sharedMode);
  // Spent until the code itself expires, so neither a poll nor a second approval can mint again.
  await tx.exec(
    'INSERT INTO mcp_oauth_codes(hash,user_id,workspace_id,payload,expires_at) VALUES(?,?,?,?,?)',
    [
      spent,
      found.row.user_id,
      found.row.workspace_id,
      JSON.stringify({ kind: 'cli-device-used' }),
      new Date(device.exp).toISOString(),
    ],
  );
  return minted;
}
/** The token endpoint. Every failure is an AppError, which rolls back, so a failed attempt consumes nothing. */
export function exchange(tx, input, options) {
  assert(
    ['authorization_code', 'device_code'].includes(input.grant_type),
    400,
    'unsupported_grant_type',
    'Unsupported grant type',
  );
  return deliverCredential(tx, input, options, () => {
    if (options.validationError) throw options.validationError;
    return input.grant_type === 'authorization_code'
      ? exchangeLoopback(tx, input, options)
      : exchangeDevice(tx, input, options);
  });
}

/** Read the approval only after the caller proves its PKCE/device possession. Network validation
 * happens outside this read transaction; mint still consumes the exact grant and checks its hash. */
export async function pendingGlideApproval(tx, input, { signingKey }) {
  let hash, kind;
  if (input.grant_type === 'authorization_code') {
    if (typeof input.code !== 'string') return undefined;
    hash = codeHash(signingKey, 'loopback', input.code);
    kind = 'cli-loopback';
  } else if (input.grant_type === 'device_code') {
    const device = openDeviceCode(signingKey, input.device_code, { allowExpired: true });
    if (device.exp <= Date.now()) return undefined;
    hash = codeHash(signingKey, 'device', userCode(signingKey, device.nonce));
    kind = 'cli-device';
  } else return undefined;
  const row = await tx.one('SELECT * FROM mcp_oauth_codes WHERE hash=? AND expires_at>?', [
    hash,
    now(),
  ]);
  if (!row) return undefined;
  const grant = JSON.parse(row.payload);
  if (grant.kind !== kind) return undefined;
  if (
    kind === 'cli-loopback' &&
    (grant.redirect_uri !== input.redirect_uri ||
      typeof input.code_verifier !== 'string' ||
      !constantEqual(
        createHash('sha256').update(input.code_verifier).digest('base64url'),
        grant.code_challenge,
      ))
  )
    return undefined;
  return grant.glide_session
    ? {
        ciphertext: grant.glide_session,
        hash,
        userId: row.user_id,
        workspaceId: row.workspace_id,
        tokenHash: grant.session,
      }
    : undefined;
}
