import { expect, test } from 'bun:test';
import {
  forgetCliApproval,
  parseCliApproval,
  rememberCliApproval,
  takeCliApproval,
} from '../../src/pages/auth/cli-request';

const challenge = 'a'.repeat(43);
const state = 'S'.repeat(32);
const link = (extra: Record<string, string> = {}) =>
  '?' +
  new URLSearchParams({
    redirect_uri: 'http://127.0.0.1:43210/callback',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    name: 'laptop',
    ...extra,
  });

test('a well-formed terminal request is shown with its port and name', () => {
  expect(parseCliApproval('/cli/authorize', link())).toMatchObject({
    kind: 'loopback',
    confirmation: 'aaaaaa',
    port: '43210',
    name: 'laptop',
    state,
  });
});

test('anything that does not return to 127.0.0.1, or lacks state or PKCE, is refused', () => {
  const refused: Record<string, string>[] = [
    { redirect_uri: 'http://localhost:43210/callback' },
    { redirect_uri: 'https://evil.example/callback' },
    { redirect_uri: 'http://127.0.0.1:43210/callback?x=1' },
    { redirect_uri: 'http://127.0.0.1:80/callback' },
    { redirect_uri: 'http://127.0.0.1:01024/callback' },
    { state: 'short' },
    { code_challenge_method: 'plain' },
    { code_challenge: 'x' },
  ];
  for (const extra of refused)
    expect(parseCliApproval('/cli/authorize', link(extra)).kind).toBe('invalid');
  expect(parseCliApproval('/cli/authorize', '').kind).toBe('invalid');
});

test('a hostile client name falls back to the default label', () => {
  expect(parseCliApproval('/cli/authorize', link({ name: '<script>' }))).toMatchObject({
    name: 'tasks-app CLI',
  });
});

test('the device page never takes the code from the link', () => {
  for (const query of ['', '?user_code=BCDFG-HJKLM', '?user_code=junk'])
    expect(parseCliApproval('/cli/device', query)).toEqual({ kind: 'device' });
});

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => void data.delete(key),
    setItem: (key, value) => void data.set(key, value),
  };
}
test('a pending approval page survives a Slack round trip once, and only for /cli/ paths', () => {
  const storage = memoryStorage();
  rememberCliApproval('/cli/authorize', link(), storage);
  expect(takeCliApproval(storage)).toBe('/cli/authorize' + link());
  expect(takeCliApproval(storage)).toBeNull();
  rememberCliApproval('/cli/device', '', storage); // each page below must replace it
  for (const [path, search] of [
    ['/tasks', ''],
    ['/cli/other', ''],
    ['//evil.example', ''],
  ] as const) {
    rememberCliApproval(path, search, storage);
    expect(takeCliApproval(storage)).toBeNull();
  }
  storage.setItem('tasks-cli-approval-return', 'https://evil.example/cli/authorize');
  expect(takeCliApproval(storage)).toBeNull();
});

test('a remembered approval page can be dropped, so a failed Slack sign-in never resumes it', () => {
  const storage = memoryStorage();
  rememberCliApproval('/cli/device', '', storage);
  forgetCliApproval(storage);
  expect(takeCliApproval(storage)).toBeNull();
});
