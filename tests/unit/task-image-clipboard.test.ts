import { expect, test } from 'bun:test';
import {
  imageClipboardPayload,
  readImageClipboardPayload,
} from '../../src/shared/ui/document/image-clipboard';

test('the clipboard contract retains Unicode, exact source bytes and proof identity', () => {
  const ref = '/api/v1/attachments/22222222-2222-4222-8222-222222222222/content';
  const attributes = {
    src: ref,
    alt: 'До исправления',
    title: 'Original title',
    taskMetadata:
      '<!-- task-image:v1 ' +
      JSON.stringify({ kind: 'before', ref, sha256: 'a'.repeat(64) }) +
      ' -->',
    taskPrefix: 'before: ',
    taskSuffix: ' — До исправления ',
    taskSource: '![До исправления][proof]',
    taskSourceUrl: ref,
    taskSourceAlt: 'До исправления',
    taskSourceTitle: 'Original title',
    taskReference: 'proof',
  };
  expect(readImageClipboardPayload(imageClipboardPayload(attributes))).toEqual(attributes);
});
test('invalid or foreign clipboard attributes never enter the image schema', () => {
  const valid = JSON.parse(imageClipboardPayload({ src: 'https://example.test/picture' }));
  for (const raw of [
    null,
    '{',
    '[]',
    JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, handler: 'not an image field' }),
    JSON.stringify({ ...valid, attributes: { ...valid.attributes, onclick: 'unexpected' } }),
    JSON.stringify({ ...valid, attributes: { ...valid.attributes, src: { url: 'unexpected' } } }),
    JSON.stringify({ ...valid, attributes: { ...valid.attributes, taskMetadata: null } }),
  ])
    expect(readImageClipboardPayload(raw)).toBe(false);
});
