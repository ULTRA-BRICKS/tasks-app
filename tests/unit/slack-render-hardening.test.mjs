// Slack rendering runs inside the delivery transaction while workspace locks are held, on text
// members and Linear authors control (descriptions up to 100,000 and comments up to 50,000
// characters). It must stay linear-time, must not glue list bullets onto code spans, and must not
// show a placeholder key for a task that Linear has not numbered yet.
import { test, expect } from 'bun:test';
import {
  renderSlackNotification,
  slackMarkdown,
} from '../../packages/server/modules/integrations/slack-notifications.mjs';

const LIMIT_MS = 1000;
const size = 100000;
const adversarial = {
  'unclosed brackets': '['.repeat(size),
  'blank lines': '\n'.repeat(size),
  'spaces and newlines': ' \n'.repeat(size / 2),
  'open link destinations': '[a]('.repeat(size / 4),
  'image openers': '!['.repeat(size / 2),
};
for (const [name, text] of Object.entries(adversarial))
  test(`slackMarkdown stays linear on ${name}`, () => {
    const started = performance.now();
    slackMarkdown(text);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  });

test('bullets are rewritten only at real line starts, never after a code span', () => {
  expect(slackMarkdown('- `--force` - skip checks')).toBe('• `--force` - skip checks');
  expect(slackMarkdown('`a` + `b`')).toBe('`a` + `b`');
  expect(slackMarkdown('```\ncode\n```\n- item')).toBe('```\ncode\n```\n• item');
  expect(slackMarkdown('Intro\n\n- a\n  * b\n+ c')).toBe('Intro\n\n• a\n• b\n• c');
});

test('links and images keep their text and destination', () => {
  expect(
    slackMarkdown('See [run 42](https://example.test/ci/42) and ![shot](https://x.test/a.png)'),
  ).toBe('See run 42 (https://example.test/ci/42) and shot (https://x.test/a.png)');
});

const payload = (key) =>
  JSON.stringify({
    format: 'tasks-slack-v1',
    issue_id: '0f3a0000-0000-4000-8000-000000000001',
    key,
    title: 'Created in Tasks',
    actor: 'Owner',
    team: { id: 't1', name: 'Team' },
    status: { name: 'Todo', category: 'unstarted' },
    labels: [],
    fields: [],
    occurred_at: '2026-11-06T12:00:00.000Z',
  });
const env = { APP_URL: 'https://tasks.glide.vc' };
const rendered = (event, key) =>
  JSON.stringify(renderSlackNotification({ event, payload: payload(key) }, env));

for (const event of ['created', 'updated', 'status', 'commented', 'confirmation'])
  test(`a ${event} message never shows the placeholder key of a task Linear has not numbered`, () => {
    const text = rendered(event, 'PENDING-0f3a0000-0000-4000-8000-000000000001');
    expect(text).not.toContain('PENDING');
    expect(text).toContain('Created in Tasks');
    expect(text).toContain('https://tasks.glide.vc/tasks/0f3a0000-0000-4000-8000-000000000001');
  });

for (const event of ['created', 'updated', 'status', 'commented', 'confirmation'])
  test(`a ${event} message still shows a real key`, () => {
    expect(rendered(event, 'UB-113')).toContain('https://tasks.glide.vc/tasks/UB-113');
  });
