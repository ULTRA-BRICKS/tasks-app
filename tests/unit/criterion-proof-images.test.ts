import { expect, test } from 'bun:test';
import { descriptionImageOccurrences } from '../../src/shared/lib/description-images';
import { reusedProofImages } from '../../src/shared/lib/proof-image-reuse';
import { editorImageOccurrences } from '../../src/shared/ui/document/image-occurrences';
import {
  descriptionSchema,
  loadDescription,
  saveDescription,
} from '../../src/shared/ui/document/description-markdown';

const ref = '/api/v1/attachments/22222222-2222-4222-8222-222222222222/content';
const metadata =
  '<!-- task-image:v1 ' + JSON.stringify({ kind: 'after', ref, sha256: 'a'.repeat(64) }) + ' -->';
const source =
  '## Acceptance criteria\n\n' +
  '- [x] The desktop layout is readable — proof: ![proof](' +
  ref +
  ')\n\n' +
  '## Screenshots\n\n' +
  '- ![After — Desktop task layout](' +
  ref +
  ') ' +
  metadata +
  '\n\n' +
  'Review notes.\n';
const inEditor = (text: string) =>
  editorImageOccurrences(descriptionSchema.nodeFromJSON(loadDescription(text).doc));

test('native criterion proof is recognized in Markdown and the live editor without rewriting source', () => {
  for (const images of [descriptionImageOccurrences(source), inEditor(source)]) {
    expect(images.map(({ src, alt, criterionProof }) => [src, alt, !!criterionProof])).toEqual([
      [ref, 'proof', true],
      [ref, 'After — Desktop task layout', false],
    ]);
  }
  const loaded = loadDescription(source);
  const doc = descriptionSchema.nodeFromJSON(loaded.doc);
  expect(saveDescription(loaded.baseline, doc)).toBe(source);
});

test('intentional captions, ordinary proof images and unchecked tasks remain separate occurrences', () => {
  const text = [
    '- [ ] Waiting — proof: ![proof](' + ref + ')',
    '- [x] Accepted — proof: ![Phone layout](' + ref + ')',
    '',
    'Ordinary — proof: ![proof](' + ref + ')',
    '',
    '![First caption](' + ref + ')\n\n![Second caption](' + ref + ')',
  ].join('\n');
  for (const images of [descriptionImageOccurrences(text), inEditor(text)]) {
    expect(images).toHaveLength(5);
    expect(images.some((image) => image.criterionProof)).toBe(false);
  }
});

test('marked proof sources stay read-only without becoming native editor images', () => {
  for (const text of [
    '- [x] Done — proof: [![proof](' + ref + ')](https://example.com)',
    '- [x] Done — proof: *![proof](' + ref + ')*',
    '- [x] Done — proof: **![proof](' + ref + ')**',
    '- [x] `Done — proof: `![proof](' + ref + ')',
  ]) {
    const markdown = descriptionImageOccurrences(text);
    expect(markdown).toHaveLength(1);
    expect(markdown[0].criterionProof).not.toBe(true);
    const loaded = loadDescription(text);
    expect(loaded.doc.content).toHaveLength(1);
    expect(loaded.doc.content?.[0]).toMatchObject({
      type: 'preservedMarkdownBlock',
      attrs: { markdown: text },
    });
    const doc = descriptionSchema.nodeFromJSON(loaded.doc);
    expect(editorImageOccurrences(doc)).toEqual([]);
    expect(saveDescription(loaded.baseline, doc)).toBe(text);
  }
});

test('heading and table images stay ordinary occurrences in both renderers', () => {
  for (const text of [
    '- [x] Done\n\n  ### Heading — proof: ![proof](' + ref + ')',
    '- [x] Done\n\n  | Evidence |\n  | --- |\n  | Done — proof: ![proof](' + ref + ') |',
    '- [x] Done\n\n  | Done — proof: ![proof](' + ref + ') |\n  | --- |\n  | Evidence |',
  ]) {
    for (const images of [descriptionImageOccurrences(text), inEditor(text)]) {
      expect(images).toHaveLength(1);
      expect(images[0].criterionProof).not.toBe(true);
    }
  }
});

test('nested live editor blocks in table cells never become native criterion proofs', () => {
  const paragraph = {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Done — proof: ' },
      { type: 'image', attrs: { src: ref, alt: 'proof' } },
    ],
  };
  for (const type of ['tableCell', 'tableHeader']) {
    for (const inner of [
      { type: 'blockquote', content: [paragraph] },
      {
        type: 'taskList',
        content: [{ type: 'taskItem', attrs: { checked: true }, content: [paragraph] }],
      },
    ]) {
      const doc = descriptionSchema.nodeFromJSON({
        type: 'doc',
        content: [
          {
            type: 'taskList',
            content: [
              {
                type: 'taskItem',
                attrs: { checked: true },
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'Table evidence' }] },
                  {
                    type: 'table',
                    content: [{ type: 'tableRow', content: [{ type, content: [inner] }] }],
                  },
                ],
              },
            ],
          },
        ],
      });
      doc.check();
      const images = editorImageOccurrences(doc);
      expect(images).toHaveLength(1);
      expect(images[0].criterionProof).not.toBe(true);
    }
  }
});

test('a mounted failed preview cannot replace a criterion proof', () => {
  const proof = { id: 'attachment:same', slideId: 'proof', criterionProof: true };
  const first = { id: 'attachment:same', slideId: 'first', descriptive: true };
  const second = { id: 'attachment:same', slideId: 'second', descriptive: true };
  const mounted = new Set(['proof', 'first', 'second']);
  expect(reusedProofImages([proof, first], mounted, new Set(['first'])).size).toBe(0);
  expect(reusedProofImages([proof, first, second], mounted, new Set(['first'])).get('proof')).toBe(
    second,
  );
});

test('a nested ordinary list does not inherit an outer checked task as native proof', () => {
  const text = '- [x] Outer task\n  - A note — proof: ![proof](' + ref + ')';
  for (const images of [descriptionImageOccurrences(text), inEditor(text)]) {
    expect(images).toHaveLength(1);
    expect(images[0].criterionProof).not.toBe(true);
  }
});

test('only native proof reuses a mounted descriptive occurrence of the same resolved asset', () => {
  const proof = { id: 'attachment:same', slideId: 'proof', criterionProof: true };
  const first = { id: 'attachment:same', slideId: 'first', descriptive: true };
  const second = { id: 'attachment:same', slideId: 'second', descriptive: true };
  const another = { id: 'attachment:other', slideId: 'other', descriptive: true };
  const images = [proof, first, second, another];
  const result = reusedProofImages(images, new Set(['proof', 'first', 'second', 'other']));
  expect([...result.entries()]).toEqual([['proof', first]]);
  expect(result.has('first')).toBe(false);
  expect(result.has('second')).toBe(false);
  expect(reusedProofImages(images, new Set(['proof', 'other'])).size).toBe(0);
  expect([...reusedProofImages(images, new Set(['proof', 'second'])).entries()]).toEqual([
    ['proof', second],
  ]);
  expect(reusedProofImages([proof, another], new Set(['proof', 'other'])).size).toBe(0);
});

test('an unrelated editor change preserves the criterion image and exact gallery metadata', () => {
  const loaded = loadDescription(source);
  const changed = structuredClone(loaded.doc);
  const last = changed.content?.at(-1);
  expect(last?.content?.[0]?.text).toBe('Review notes.');
  if (!last?.content?.[0]) throw new Error('Expected the ordinary notes paragraph');
  last.content[0].text = 'Reviewed notes.';
  const edited = saveDescription(loaded.baseline, descriptionSchema.nodeFromJSON(changed));
  expect(edited).toBe(source.replace('Review notes.', 'Reviewed notes.'));
  expect(saveDescription(loaded.baseline, descriptionSchema.nodeFromJSON(loaded.doc))).toBe(source);
});
