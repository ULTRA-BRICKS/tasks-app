import { test, expect } from 'bun:test';
import type { Cookie } from '@playwright/test';
import { SESSION_DIR_ENV, reusableCookies, savedSession, sessionFile } from '../e2e/session-state';

const baseURL = 'http://127.0.0.1:5173';
const now = Date.UTC(2026, 10, 15);
const cookie = (domain: string, expires = -1): Cookie => ({
  name: 'tickets_session',
  value: 'synthetic',
  domain,
  path: '/',
  expires,
  httpOnly: true,
  secure: false,
  sameSite: 'Lax',
});

test('a saved session keeps only the cookies of the run origin', () => {
  const saved = savedSession(
    { cookies: [cookie('127.0.0.1'), cookie('other.example.test'), cookie('.127.0.0.1')] },
    baseURL + '/issues',
  );
  expect(saved).toEqual({
    origin: baseURL,
    cookies: [cookie('127.0.0.1'), cookie('.127.0.0.1')],
  });
  expect(reusableCookies(saved, baseURL, now)).toEqual(saved.cookies);
});

test('a session saved for another origin, or none at all, is not reused', () => {
  const saved = savedSession({ cookies: [cookie('127.0.0.1')] }, baseURL);
  expect(reusableCookies(undefined, baseURL, now)).toBeNull();
  expect(reusableCookies(saved, 'http://127.0.0.1:5174', now)).toBeNull();
  expect(reusableCookies(saved, 'https://127.0.0.1:5173', now)).toBeNull();
  expect(
    reusableCookies({ origin: baseURL, cookies: [cookie('localhost')] }, baseURL, now),
  ).toBeNull();
});

test('an expired session cookie forces a real sign-in', () => {
  const expired = { origin: baseURL, cookies: [cookie('127.0.0.1', now / 1000 - 1)] };
  expect(reusableCookies(expired, baseURL, now)).toBeNull();
  const live = { origin: baseURL, cookies: [cookie('127.0.0.1', now / 1000 + 60)] };
  expect(reusableCookies(live, baseURL, now)).toEqual(live.cookies);
});

test('the session file lives only in the directory the run global setup created', () => {
  expect(sessionFile({ [SESSION_DIR_ENV]: '/tmp/tasks-e2e-session-x' })).toBe(
    '/tmp/tasks-e2e-session-x/demo-session.json',
  );
  expect(() => sessionFile({})).toThrow(SESSION_DIR_ENV);
});
