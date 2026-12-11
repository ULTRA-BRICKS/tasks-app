import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PlanConflictComparison,
  planningConflictRows,
} from '../../src/pages/planning-document/conflict-comparison';

const personLabel = (id: string) => (id === 'known-person' ? 'Alex Rivera' : undefined);
const project = {
  name: 'Unchanged title',
  description: 'Local description',
  start_date: null,
  target_date: '2026-12-15',
  status: 'planned',
  health: 'on_track',
  lead_id: null,
};
test('property-only project conflicts compare every field the full draft can replace', () => {
  const server = {
    ...project,
    description: 'Remote description',
    start_date: '2026-12-01',
    target_date: '2026-12-20',
    status: 'in_progress',
    health: 'at_risk',
    lead_id: 'known-person',
    team_ids: ['not-writable'],
    version: 12,
  };
  const rows = planningConflictRows('projects', project, server, personLabel);
  expect(rows.map((row) => row.label)).toEqual([
    'Description',
    'Start date',
    'Target date',
    'Status',
    'Health',
    'Lead',
  ]);
  expect(rows.map((row) => [row.local, row.server])).toEqual([
    ['Local description', 'Remote description'],
    ['Not set', '2026-12-01'],
    ['2026-12-15', '2026-12-20'],
    ['planned', 'in progress'],
    ['on track', 'at risk'],
    ['Unassigned', 'Alex Rivera'],
  ]);
  const html = renderToStaticMarkup(
    <PlanConflictComparison
      kind="projects"
      local={project}
      server={server}
      personLabel={personLabel}
    />,
  );
  expect(html).toContain('aria-label="Health difference"');
  expect(html.match(/<dt>Your draft<\/dt>/g)).toHaveLength(6);
  expect(html.match(/<dt>On server<\/dt>/g)).toHaveLength(6);
  expect(html).not.toContain('Unchanged title');
  expect(html).not.toContain('not-writable');
  expect(html).not.toContain('known-person');
});
test('cycle comparisons include only writable name and date values', () => {
  const local = {
    name: 'Sprint',
    start_date: '2026-12-01',
    end_date: '2026-12-14',
    health: 'on_track',
  };
  const server = { ...local, name: 'December sprint', end_date: '2026-12-21', health: 'at_risk' };
  expect(planningConflictRows('cycles', local, server, personLabel)).toEqual([
    { key: 'name', label: 'Name', local: 'Sprint', server: 'December sprint' },
    { key: 'end_date', label: 'End date', local: '2026-12-14', server: '2026-12-21' },
  ]);
});
test('missing and empty values are explicit and unknown people never reveal raw identifiers', () => {
  const local = { ...project, description: '', lead_id: 'private-person-id' };
  const server = { ...project, description: undefined, lead_id: null };
  const rows = planningConflictRows('projects', local, server, personLabel);
  expect(rows).toEqual([
    { key: 'description', label: 'Description', local: 'Not set', server: 'Unavailable' },
    { key: 'lead_id', label: 'Lead', local: 'Person unavailable', server: 'Unassigned' },
  ]);
  const html = renderToStaticMarkup(
    <PlanConflictComparison
      kind="projects"
      local={local}
      server={server}
      personLabel={personLabel}
    />,
  );
  expect(html).not.toContain('private-person-id');
  expect(html).toContain('Person unavailable');
});
test('descriptions remain complete escaped text and identical drafts have a truthful empty state', () => {
  const description =
    '<img src=x onerror=alert(1)>\nhttps://example.test/' + 'long-segment'.repeat(60);
  const html = renderToStaticMarkup(
    <PlanConflictComparison
      kind="projects"
      local={{ ...project, description }}
      server={project}
      personLabel={personLabel}
    />,
  );
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).not.toContain('<img');
  expect(html).toContain('long-segment'.repeat(60));
  expect(
    renderToStaticMarkup(
      <PlanConflictComparison
        kind="projects"
        local={project}
        server={project}
        personLabel={personLabel}
      />,
    ),
  ).toContain('Your draft matches these server fields.');
});
