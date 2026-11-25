import { test, expect } from 'bun:test';
import type { Catalog } from '@tickets/contracts';
import {
  assigneeOptions,
  canonicalPersonValue,
  identityConflicts,
  peopleDirectory,
  personOptions,
  selectedPerson,
} from '../../src/shared/lib/people';
const catalog = () =>
  ({
    people: [{ id: 'member', name: 'Person', email: 'person@example.test' }],
    source_people: [
      {
        id: 'source',
        name: 'Alias',
        email: 'person@example.test',
        provider: 'linear',
        source_id: 'one',
      },
    ],
  }) as Catalog;
test('one catalog creates a shared directory, aliases and option references rather than rebuilding per row', () => {
  const c = catalog(),
    directory = peopleDirectory(c),
    options = personOptions(c);
  for (let i = 0; i < 100; i++) {
    expect(peopleDirectory(c)).toBe(directory);
    expect(personOptions(c)).toBe(options);
    expect(selectedPerson(c, 'source')).toBe(directory[0]);
    expect(selectedPerson(c, 'member')).toBe(directory[0]);
  }
});
test('new catalog identity refreshes names without leaking another workspace projection', () => {
  const first = catalog(),
    second = catalog();
  second.people[0].name = 'Updated';
  expect(peopleDirectory(first)).not.toBe(peopleDirectory(second));
  expect(selectedPerson(second, 'member')?.name).toBe('Updated');
  expect(selectedPerson(first, 'member')?.name).toBe('Person');
});
const profile = (id: string, name: string, email: string | null, provider: string, extra = {}) => ({
  id,
  name,
  email,
  provider,
  source_id: id,
  avatar_url: null,
  ...extra,
});
test('every legacy ID resolves to one picker entry while review conflicts and bots stay labeled', () => {
  const c = {
    people: [
      { id: 'ultra', name: 'Ultra', email: 'ultra@example.test', role: 'owner' },
      { id: 'danny', name: 'Danny', email: 'danny@example.test', role: 'member' },
    ],
    source_people: [
      profile('ultra-imported', 'Ultra L', 'ULTRA@example.test', 'linear'),
      profile('ultra-slack', 'Ultra S', 'private@example.test', 'slack'),
      profile('ci-bot', 'CI', 'ultra@example.test', 'slack', { bot: true }),
      profile('danny-imported-1', 'Danny', 'danny@example.test', 'linear'),
      profile('danny-imported-2', 'Danny', 'danny@example.test', 'linear'),
    ],
    identity_bindings: [
      { member_id: 'ultra', source_person_id: 'ultra-slack', via: 'slack_user_map' },
    ],
  } as Catalog;
  const options = personOptions(c);
  expect(options.map((option) => [option.value, option.label, option.description])).toEqual([
    ['ci-bot', 'CI', 'Bot'],
    ['danny', 'Danny', 'Member · Needs review'],
    ['danny-imported-1', 'Danny', 'Imported · Needs review'],
    ['danny-imported-2', 'Danny', 'Imported · Needs review'],
    ['ultra', 'Ultra S', undefined],
  ]);
  for (const id of ['ultra', 'ultra-imported', 'ultra-slack'])
    expect(canonicalPersonValue(c, id)).toBe('ultra');
  for (const id of ['danny', 'danny-imported-1', 'danny-imported-2'])
    expect(canonicalPersonValue(c, id)).toBe(id);
  expect(identityConflicts(c)).toMatchObject([
    { kind: 'same_provider_email', email: 'danny@example.test', providers: ['linear'] },
  ]);
  expect(identityConflicts(c)).toBe(identityConflicts(c));
});
test('assignee suggestions describe a person by email unless a bot or review label must show, and search every name and the email', () => {
  const c = {
    people: [
      { id: 'ultra', name: 'Ultra', email: 'ultra@example.test', role: 'owner' },
      { id: 'danny', name: 'Danny', email: 'danny@example.test', role: 'member' },
    ],
    source_people: [
      profile('ultra-imported', 'Ultra L', 'ULTRA@example.test', 'linear'),
      profile('ultra-slack', 'Ultra S', 'private@example.test', 'slack'),
      profile('ci-bot', 'CI', 'ci@example.test', 'slack', { bot: true }),
      profile('danny-imported', 'Danny', 'danny@example.test', 'linear'),
      profile('danny-imported-2', 'Danny', 'danny@example.test', 'linear'),
      profile('robin', 'Robin', null, 'slack'),
    ],
    identity_bindings: [
      { member_id: 'ultra', source_person_id: 'ultra-slack', via: 'slack_user_map' },
    ],
  } as Catalog;
  const directory = peopleDirectory(c);
  const [unassigned, ...people] = assigneeOptions(directory, false);
  expect(unassigned).toEqual({ value: 'none', label: 'Unassigned' });
  expect(
    people.map((option) => [
      option.value,
      option.label,
      option.description,
      [...(option.keywords ?? [])].sort(),
    ]),
  ).toEqual([
    ['ci-bot', 'CI', 'Bot', ['CI', 'ci@example.test']],
    ['danny', 'Danny', 'Member · Needs review', ['Danny', 'danny@example.test']],
    ['danny-imported', 'Danny', 'Imported · Needs review', ['Danny', 'danny@example.test']],
    ['danny-imported-2', 'Danny', 'Imported · Needs review', ['Danny', 'danny@example.test']],
    ['robin', 'Robin', undefined, ['Robin']],
    [
      'ultra',
      'Ultra S',
      'ultra@example.test',
      ['Ultra', 'Ultra L', 'Ultra S', 'ultra@example.test'],
    ],
  ]);
  // A viewer reads the same suggestions, each one disabled.
  const readonly = assigneeOptions(directory, true);
  expect(readonly.map(({ disabled, ...option }) => option)).toEqual([unassigned, ...people]);
  expect(readonly.every((option) => option.disabled)).toBe(true);
  // The plain person options of other pickers (filters, lead, owner) show no email.
  expect(personOptions(c).find((option) => option.value === 'ultra')?.description).toBeUndefined();
  // A Slack profile's email is searchable in no picker, only the account's and the imported profile's are.
  const searchable = (option: { keywords?: readonly string[] } | undefined) => option?.keywords;
  expect(searchable(personOptions(c).find((option) => option.value === 'ultra'))).not.toContain(
    'private@example.test',
  );
});
test('picker search matches every alias name and email of a person, not only the shown name', () => {
  const c = {
    people: [{ id: 'ultra', name: 'Ultra', email: 'ultra@example.test', role: 'owner' }],
    source_people: [
      {
        id: 'ultra-imported',
        name: 'Ultra L',
        email: 'ULTRA@example.test',
        provider: 'linear',
        source_id: 'l',
      },
      {
        id: 'ultra-slack',
        name: 'Ultra S',
        email: null,
        provider: 'slack',
        source_id: 'T1:U1',
        avatar_url: null,
      },
      { id: 'lin', name: 'Lin', email: 'lin@example.test', provider: 'linear', source_id: 'm' },
    ],
    identity_bindings: [
      { member_id: 'ultra', source_person_id: 'ultra-slack', via: 'slack_user_map' },
    ],
  } as Catalog;
  const option = (value: string) => personOptions(c).find((o) => o.value === value);
  expect(option('ultra')?.label).toBe('Ultra S');
  expect(new Set(option('ultra')?.keywords)).toEqual(
    new Set(['Ultra', 'Ultra L', 'ultra@example.test']),
  );
  expect(option('lin')?.keywords).toEqual(['lin@example.test']);
});
