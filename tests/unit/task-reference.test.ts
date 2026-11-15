import { test, expect } from 'bun:test';
import {
  preCanonicalCode,
  sourceTaskReference,
  taskReference,
} from '../../src/shared/lib/task-reference';
test('UUIDs and task codes are identities; the slug is decorative', () => {
  const uuid = 'a76cc660-4c08-5628-a499-a7e65dd41638';
  expect(taskReference(uuid)).toBe(uuid);
  expect(taskReference(uuid.toUpperCase())).toBe(uuid);
  for (const input of [
    'UB-42',
    'ub-42',
    'UB-42-old-title',
    'UB-42-старое-название',
    'UB-42-old-99-title',
  ])
    expect(taskReference(input)).toBe('UB-42');
  expect(taskReference('TEAM9-123456')).toBe('TEAM9-123456');
});
test('malformed codes and traversal strings never become another route or API resource', () => {
  for (const input of [
    '',
    'new',
    '../users',
    'UB-0',
    'UB-042',
    'UB-42/../settings',
    '%2e%2e',
    'UB-42?x=y',
    '42',
    'A--42',
    'UB-42-',
    'X'.repeat(3000),
  ])
    expect(taskReference(input)).toBeNull();
});
test('pre-canonical links accept only task codes, never UUIDs or another route', () => {
  for (const input of ['UB-27', 'ub-27', 'UB-27-old-title', 'UB-27-старое-название'])
    expect(preCanonicalCode(input)).toBe('UB-27');
  for (const input of [
    'a76cc660-4c08-5628-a499-a7e65dd41638',
    '',
    'pre-canonical',
    '../users',
    'UB-027',
    'UB-27/../settings',
    'UB-27?x=y',
    'X'.repeat(3000),
  ])
    expect(preCanonicalCode(input)).toBeNull();
});

test('source links normalize two exact UUID identities', () => {
  const organizationId = 'a76cc660-4c08-5628-a499-a7e65dd41638';
  const sourceId = '93118672-e45d-5b08-9b82-81520bebad91';
  expect(sourceTaskReference(organizationId, sourceId)).toEqual({ organizationId, sourceId });
  expect(sourceTaskReference(organizationId.toUpperCase(), sourceId.toUpperCase())).toEqual({
    organizationId,
    sourceId,
  });
  expect(
    sourceTaskReference(
      'aBcDeF01-2345-1AbC-BdEf-0123456789aB',
      'AbCdEf12-3456-8aBc-8DeF-123456789AbC',
    ),
  ).toEqual({
    organizationId: 'abcdef01-2345-1abc-bdef-0123456789ab',
    sourceId: 'abcdef12-3456-8abc-8def-123456789abc',
  });
});
test('source links reject malformed or encoded UUID segments in either identity', () => {
  const uuid = 'a76cc660-4c08-5628-a499-a7e65dd41638';
  for (const invalid of [
    '',
    'UB-42',
    '../users',
    uuid + '-slug',
    uuid + '/other',
    uuid + '?x=y',
    uuid + '#activity',
    '%61' + uuid.slice(1),
    uuid + '%2f..',
    ' ' + uuid,
    uuid + '\n',
    uuid + '\r',
    uuid + '\0',
    uuid.replace('-', ''),
    'g' + uuid.slice(1),
    'X'.repeat(3000),
  ]) {
    expect(sourceTaskReference(invalid, uuid)).toBeNull();
    expect(sourceTaskReference(uuid, invalid)).toBeNull();
  }
});

test('source links reject UUID versions outside the import API contract in either identity', () => {
  const valid = 'a76cc660-4c08-5628-a499-a7e65dd41638';
  for (const invalid of [
    'a76cc660-4c08-f628-a499-a7e65dd41638',
    'abcdef01-2345-0abc-8def-0123456789ab',
    'a76cc660-4c08-9628-a499-a7e65dd41638',
  ]) {
    expect(sourceTaskReference(invalid, valid)).toBeNull();
    expect(sourceTaskReference(valid, invalid)).toBeNull();
  }
});

test('source links reject invalid UUID variants in either identity', () => {
  const valid = 'a76cc660-4c08-5628-a499-a7e65dd41638';
  for (const invalid of [
    'a76cc660-4c08-5628-0499-a7e65dd41638',
    'a76cc660-4c08-5628-7499-a7e65dd41638',
    'a76cc660-4c08-5628-c499-a7e65dd41638',
    'a76cc660-4c08-5628-f499-a7e65dd41638',
  ]) {
    expect(sourceTaskReference(invalid, valid)).toBeNull();
    expect(sourceTaskReference(valid, invalid)).toBeNull();
  }
});
