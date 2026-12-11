import { test, expect } from 'bun:test';
import { fixture } from './helpers.mjs';

test('Slack sign-in is retired even when legacy OAuth configuration remains', async () => {
  const f = await fixture({
    SLACK_CLIENT_ID: 'legacy',
    SLACK_CLIENT_SECRET: 'synthetic',
    SLACK_TEAM_ID: 'legacy',
  });
  try {
    const options = await f.request('GET', '/api/auth/options', undefined, { anonymous: true });
    expect(options.data.slackSignIn).toBeUndefined();
    for (const path of ['/api/auth/slack/start', '/api/auth/slack/callback?code=old&state=old']) {
      const response = await f.request('GET', path, undefined, { anonymous: true });
      expect(response.status).toBe(404);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
  } finally {
    await f.close();
  }
});
