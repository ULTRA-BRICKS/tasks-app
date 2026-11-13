// The route table must preserve the characterized route contracts. The golden matrix
// (tests/unit/fixtures/http-route-matrix.golden.json) includes the pre-decomposition baseline and
// later route additions; see http-route-matrix.mjs for provenance and the probes compared.
import { test, expect } from 'bun:test';
import golden from './fixtures/http-route-matrix.golden.json';
import { fixture } from './helpers.mjs';
import { runMatrix } from './http-route-matrix.mjs';
import { createApp } from '../../packages/server/app.mjs';

test('every route answers authentication, CSRF, method and validation probes as before', async () => {
  const f = await fixture();
  try {
    const app = createApp({
      db: f.db,
      env: f.env,
      storage: f.storage,
      logger: { error: () => {} },
    });
    const actual = await runMatrix(app, f.env, f.session);
    expect(Object.keys(actual)).toEqual(Object.keys(golden));
    const changed = Object.keys(golden).filter(
      (key) => JSON.stringify(actual[key]) !== JSON.stringify(golden[key]),
    );
    expect(changed.map((key) => [key, golden[key], actual[key]])).toEqual([]);
  } finally {
    await f.close();
  }
});

test('an unmatched method on a method-agnostic route is a not-found envelope, not a crash', async () => {
  const f = await fixture();
  try {
    const response = await f.request('DELETE', '/api/v1/issues/abc');
    expect(response.status).toBe(404);
    expect(response.data.error.code).toBe('NOT_FOUND');
    expect(response.headers.get('x-request-id')).toBeTruthy();
    expect(response.headers.get('cache-control')).toBe('no-store');
    const team = await f.request('PUT', '/api/v1/teams/abc', {});
    expect(team.status).toBe(405);
    expect(team.data.error.code).toBe('METHOD_NOT_ALLOWED');
  } finally {
    await f.close();
  }
});
