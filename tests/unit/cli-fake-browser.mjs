#!/usr/bin/env bun
// Stands in for the user's browser in CLI login tests (set as $BROWSER). It plays the user: for the
// real app it signs in and approves exactly as the /cli/authorize page does; otherwise it builds the
// callback itself. FAKE_BROWSER_MODE selects the scenario.
const target = new URL(process.argv[2]);
const mode = process.env.FAKE_BROWSER_MODE ?? 'approve';
const query = target.searchParams;
// Never calls back; it ends by itself so a timed-out login test leaves no process behind.
if (mode === 'none') await Bun.sleep(30_000).then(() => process.exit(0));
// A browser that cannot start: the CLI must fall back to the device code on every platform.
if (mode === 'fail') process.exit(1);
// Hostile requests aimed at the CLI's loopback port while it waits.
if (mode.startsWith('hostile')) {
  const port = new URL(query.get('redirect_uri')).port;
  const raw = (path) =>
    new Promise((resolve) => {
      void Bun.connect({
        hostname: '127.0.0.1',
        port: Number(port),
        socket: {
          open(socket) {
            socket.write(
              `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
            );
          },
          data() {},
          close: resolve,
          error: resolve,
        },
      });
    });
  // An unparseable target, and a state whose UTF-16 length matches but whose UTF-8 length does not.
  await raw('//[');
  await raw('/callback?state=%C3%A9' + 'a'.repeat(query.get('state').length - 1));
}
const callback = new URL(query.get('redirect_uri'));
callback.searchParams.set('state', query.get('state'));
async function approveOnRealApp() {
  const base = target.origin;
  const headers = { 'content-type': 'application/json', 'x-tickets-csrf': '1', origin: base };
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'owner@example.test', password: 'a-secure-test-password' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const approved = await fetch(base + '/api/auth/cli/authorize', {
    method: 'POST',
    headers: { ...headers, cookie },
    body: JSON.stringify({
      redirect_uri: query.get('redirect_uri'),
      state: query.get('state'),
      code_challenge: query.get('code_challenge'),
      code_challenge_method: query.get('code_challenge_method'),
      name: query.get('name'),
      approved: !mode.includes('denied'),
    }),
  });
  if (!approved.ok) throw new Error('approval failed ' + approved.status);
  return new URL((await approved.json()).redirect);
}
let url = callback;
if (mode.startsWith('real')) url = await approveOnRealApp();
else {
  url.searchParams.set('iss', mode === 'foreign-iss' ? 'https://evil.example' : target.origin);
  if (mode === 'denied') url.searchParams.set('error', 'access_denied');
  else url.searchParams.set('code', 'A'.repeat(43));
}
if (mode.includes('forged-first')) {
  const forged = new URL(url);
  forged.searchParams.set('state', 'forged-state-value');
  await fetch(forged);
} else if (mode.includes('bad-state')) url.searchParams.set('state', 'forged-state-value');
await fetch(url);
