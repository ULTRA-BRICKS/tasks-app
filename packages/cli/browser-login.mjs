// `tasks-app auth login --url <origin>` without a pasted token.
//
// Default: OAuth-style loopback (RFC 8252). The CLI listens on 127.0.0.1 on a random port, opens
// <origin>/cli/authorize with a random state and an S256 PKCE challenge, and accepts one callback.
// Fallback (no usable browser, or --device): device code (RFC 8628 shape) printed as URL + code.
// The token is only ever requested from, and accepted for, the origin the user typed: the issuer in
// the callback and the origin in the token response must both equal it.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const LOOPBACK = '127.0.0.1';
const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  connection: 'close',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
};
// Compare bytes, not UTF-16 units: equal-length strings can differ in byte length, and
// timingSafeEqual throws on that.
const sameSecret = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{5}-[BCDFGHJKLMNPQRSTVWXZ]{5}$/;
const fail = (message, code = 'LOGIN_FAILED', status) =>
  Object.assign(new Error(message), { code, ...(status ? { status } : {}) });
const page = (title, body) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:18px system-ui;max-width:32rem;margin:4rem auto;line-height:1.5"><h1>${title}</h1><p>${body}</p>`;

/** The origin a credential is bound to: scheme + host + port, nothing else. */
export function loginOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail('--url must be an origin such as https://tasks.example.com', 'USAGE', 422);
  }
  if (
    url.username ||
    url.password ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash
  )
    throw fail('--url must be an origin without a path, query or credentials', 'USAGE', 422);
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw fail('Use an https:// origin (http:// only for localhost)', 'USAGE', 422);
  return url.origin;
}

export function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}
/** Shown by both the terminal and the consent page so a link someone else made does not match. */
const confirmationCode = (challenge) => challenge.slice(0, 6);
export function clientName(host = hostname()) {
  return host.replace(/[^A-Za-z0-9 ._@:-]/g, '-').slice(0, 64) || 'tasks-app';
}

/** Returns the command that opens `url`, or null when this machine has no usable browser. */
export function browserCommand(url, { env = process.env, platform = process.platform } = {}) {
  if (env.BROWSER) return { command: env.BROWSER, args: [url] };
  if (platform === 'darwin') return { command: 'open', args: [url] };
  if (platform === 'win32')
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  return { command: 'xdg-open', args: [url] };
}
/** True when the opener started and did not fail immediately. A long-running opener counts as success. */
function openBrowser(url, options) {
  const spec = browserCommand(url, options);
  if (!spec) return Promise.resolve(false);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.command, spec.args, { stdio: 'ignore', detached: true });
    } catch {
      resolve(false);
      return;
    }
    const settle = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.unref();
      settle(true);
    }, 1500);
    child.once('error', () => settle(false));
    child.once('exit', (code) => settle(code === 0));
  });
}

async function post(fetcher, origin, path, body, timeout) {
  let response, text;
  try {
    response = await fetcher(new URL(path, origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tickets-csrf': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect would carry the one-time proof to another origin.
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    // A reset or timeout while the body streams loses the response just like one before the headers.
    text = await response.text();
  } catch (cause) {
    throw fail(`Cannot reach ${origin}: ${cause.message}`, 'NETWORK');
  }
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw fail(
      `${origin} returned a non-JSON response (HTTP ${response.status})`,
      'BAD_RESPONSE',
      response.status,
    );
  }
  return { ok: response.ok, status: response.status, data };
}
function accepted(origin, data) {
  if (data?.origin !== origin)
    throw fail(
      `Refusing the credential: it was issued for ${JSON.stringify(data?.origin)}, not ${origin}`,
      'ORIGIN_MISMATCH',
    );
  if (typeof data.token !== 'string' || !/^tkt_[A-Za-z0-9_-]+$/.test(data.token))
    throw fail(
      'Refusing the credential: the server sent a token in an unexpected format',
      'BAD_RESPONSE',
    );
  if (
    data.delivery_pending === true &&
    (typeof data.id !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(data.id) ||
      !Number.isFinite(Date.parse(data.expires_at)))
  )
    throw fail('Refusing an incomplete credential delivery response', 'BAD_RESPONSE');
  return data;
}

async function loopbackLogin({
  origin,
  fetcher,
  timeout,
  waitMs,
  say,
  env,
  platform,
  opener,
  delay,
}) {
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(24).toString('base64url');
  const server = createServer();
  const outcome = new Promise((resolve, reject) => {
    const handle = (request, response) => {
      const send = (status, title, body) => {
        response.writeHead(status, PAGE_HEADERS);
        response.end(page(title, body));
      };
      let url;
      try {
        url = new URL(request.url ?? '/', `http://${LOOPBACK}`);
      } catch {
        return send(400, 'Rejected', 'Malformed request.');
      }
      // A page the user did not start (DNS rebinding, stray requests) must not reach the code.
      if (url.pathname !== '/callback' || request.method !== 'GET')
        return send(404, 'Not found', 'This address only completes tasks-app sign-in.');
      if (request.headers.host !== `${LOOPBACK}:${server.address().port}`)
        return send(400, 'Rejected', 'Unexpected host header.');
      // A stray or hostile request to this port must not end the login: wait for the real callback.
      if (!sameSecret(url.searchParams.get('state'), state))
        return send(400, 'Sign-in rejected', 'The state did not match. This request was ignored.');
      if (url.searchParams.get('error')) {
        send(400, 'Sign-in cancelled', 'You can close this tab.');
        return reject(fail('Sign-in was not approved in the browser', 'ACCESS_DENIED', 403));
      }
      if (url.searchParams.get('iss') !== origin) {
        send(400, 'Sign-in rejected', 'The callback came from a different server.');
        return reject(
          fail(
            `The callback was issued by ${JSON.stringify(url.searchParams.get('iss'))}, not ${origin}`,
            'ORIGIN_MISMATCH',
          ),
        );
      }
      const code = url.searchParams.get('code');
      if (!code || code.length > 128) {
        send(400, 'Sign-in rejected', 'The callback carried no code.');
        return reject(fail('The browser callback carried no code', 'BAD_CALLBACK'));
      }
      send(
        200,
        'Approval received',
        'Return to your terminal: it finishes signing in and reports the result there.',
      );
      resolve(code);
    };
    // Nothing a stray request does may end the login; only a verified callback can.
    server.on('request', (request, response) => {
      try {
        handle(request, response);
      } catch {
        if (!response.headersSent) response.writeHead(400, PAGE_HEADERS);
        response.end();
      }
    });
  });
  outcome.catch(() => {});
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, resolve);
  });
  const redirectUri = `http://${LOOPBACK}:${server.address().port}/callback`;
  const authorize = new URL('/cli/authorize', origin);
  authorize.search = new URLSearchParams({
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    name: clientName(),
  }).toString();
  try {
    if (!(await opener(authorize.href, { env, platform }))) return null;
    say(`Opening your browser to sign in to ${origin}`);
    say(
      `The page shows the confirmation code ${confirmationCode(challenge)}; approve only if it matches.`,
    );
    say(`If it does not open, visit:\n  ${authorize.href}`);
    let timer;
    const code = await Promise.race([
      outcome,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              fail(
                `Timed out after ${Math.round(waitMs / 1000)}s waiting for the browser`,
                'LOGIN_TIMEOUT',
              ),
            ),
          waitMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    return await exchangeCode({
      origin,
      fetcher,
      timeout,
      delay,
      body: {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      },
    });
  } finally {
    server.close();
    server.closeIdleConnections?.();
  }
}

const serverError = (response) =>
  fail(
    response.data?.error?.message ?? `HTTP ${response.status}`,
    response.data?.error?.code,
    response.status,
  );

/** The device code is only shown when it belongs to this origin and is well formed. */
function checkedDevice(device, origin) {
  let verification;
  try {
    verification = new URL(device.verification_uri);
  } catch {
    verification = null;
  }
  if (
    device.origin !== origin ||
    verification?.origin !== origin ||
    typeof device.device_code !== 'string' ||
    !USER_CODE.test(device.user_code ?? '') ||
    !(device.expires_in > 0) ||
    !(device.interval > 0)
  )
    throw fail(`Refusing the device code: it is not for ${origin}`, 'ORIGIN_MISMATCH');
  return verification;
}

/** A lost connection or a 5xx may be transient; anything else is final. */
const retryable = (error) => error.code === 'NETWORK' || error.status >= 500;

// The server replays a committed exchange to the identical proof for sixty seconds
// (cli-credential-delivery.mjs); the window starts no earlier than our first request.
const RECOVERY_MS = 60_000;
const RETRY_MS = 1000;
// One hung request must not use up the recovery window: at least one retry has to fit after it.
const EXCHANGE_TIMEOUT_MS = 20_000;
const exchangeTimeout = (timeout) => Math.min(timeout, EXCHANGE_TIMEOUT_MS);

/** Repeats the identical exchange after a lost response or a 5xx, so it recovers the same grant. */
async function exchangeCode({ origin, fetcher, timeout, delay, body }) {
  const until = Date.now() + RECOVERY_MS;
  while (true) {
    let exchanged;
    try {
      exchanged = await post(
        fetcher,
        origin,
        '/api/auth/cli/token',
        body,
        exchangeTimeout(timeout),
      );
    } catch (error) {
      if (!retryable(error) || Date.now() + RETRY_MS > until) throw error;
      await delay(RETRY_MS);
      continue;
    }
    if (exchanged.ok) return accepted(origin, exchanged.data);
    const error = serverError(exchanged);
    if (!retryable(error) || Date.now() + RETRY_MS > until) throw error;
    await delay(RETRY_MS);
  }
}

const timedOut = (unconfirmed = false) =>
  fail(
    unconfirmed
      ? 'Could not confirm CLI sign-in before the deadline. Browser approval may already be recorded. Run login again.'
      : 'Could not complete CLI sign-in before the deadline. Approval may already be recorded. Run login again.',
    'LOGIN_TIMEOUT',
  );

/** One poll: the token, or `retry` when the server says wait; `lost` when a grant may be unseen. */
async function pollOnce({ origin, fetcher, timeout, device }) {
  let polled;
  try {
    polled = await post(
      fetcher,
      origin,
      '/api/auth/cli/token',
      { grant_type: 'device_code', device_code: device.device_code },
      exchangeTimeout(timeout),
    );
  } catch (error) {
    if (retryable(error)) return { retry: true, lost: true };
    throw error;
  }
  if (polled.ok) return { token: accepted(origin, polled.data) };
  if (polled.status >= 500) return { retry: true, lost: true };
  if (polled.data?.error?.code === 'authorization_pending') return { retry: true };
  // The code's expiry and the login deadline are the same moment; either way the wait ran out.
  if (polled.data?.error?.code === 'expired_token') return { expired: true };
  throw serverError(polled);
}

async function pollDevice({ origin, fetcher, timeout, delay, device, deadline }) {
  const interval = Math.max(1, device.interval) * 1000;
  let unconfirmed = false;
  while (true) {
    const result = await pollOnce({ origin, fetcher, timeout, device });
    if (result.token) return result.token;
    unconfirmed ||= Boolean(result.lost);
    if (result.expired) throw timedOut(unconfirmed);
    if (Date.now() + interval > deadline) {
      if (!result.lost) throw timedOut(unconfirmed);
      // That poll may have committed a grant whose response never arrived; the server still
      // replays it to this device code, so ask once more instead of orphaning it. An expired code
      // is still a timeout; any other refusal (for example a code already used) is the real error.
      const last = await pollOnce({ origin, fetcher, timeout, device });
      if (last.token) return last.token;
      throw timedOut(unconfirmed || Boolean(last.lost));
    }
    await delay(interval);
  }
}

async function deviceLogin({ origin, fetcher, timeout, waitMs, say, delay }) {
  const started = await post(
    fetcher,
    origin,
    '/api/auth/cli/device',
    { expires_in: Math.min(600, Math.max(1, Math.floor(waitMs / 1000))) },
    timeout,
  );
  if (!started.ok) throw serverError(started);
  const device = started.data,
    verification = checkedDevice(device, origin);
  say(`To sign in, open this page on any device:\n  ${verification.href}`);
  say(`and enter the code ${device.user_code}`);
  say('Only approve a code that this terminal shows. Waiting for approval...');
  const deadline = Date.now() + Math.min(waitMs, device.expires_in * 1000);
  return pollDevice({ origin, fetcher, timeout, delay, device, deadline });
}

/**
 * Signs in through the browser and returns the server's token response (already origin-checked).
 * `device: true` skips the browser; otherwise a missing or failing browser falls back to the device code.
 */
export async function browserLogin({
  url,
  timeout = 15000,
  waitMs = 300000,
  device = false,
  fetcher = fetch,
  say = (line) => console.error(line),
  env = process.env,
  platform = process.platform,
  opener = openBrowser,
  delay = (ms) => sleep(ms),
}) {
  const origin = loginOrigin(url);
  if (!device) {
    const result = await loopbackLogin({
      origin,
      fetcher,
      timeout,
      waitMs,
      say,
      env,
      platform,
      opener,
      delay,
    });
    if (result) return result;
    say('No browser could be opened here; using the device code instead.');
  }
  return deviceLogin({ origin, fetcher, timeout, waitMs, say, delay });
}
