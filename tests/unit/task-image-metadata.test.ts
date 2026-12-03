import { expect, test } from 'bun:test';
import type { JSONContent } from '@tiptap/core';
import {
  descriptionSchema,
  loadDescription,
  saveDescription,
} from '../../src/shared/ui/document/description-markdown';

const first = '/api/v1/attachments/22222222-2222-4222-8222-222222222222/content';
const second = '/api/v1/attachments/33333333-3333-4333-8333-333333333333/content';
const metadata = (ref: string, kind = 'before') =>
  '<!-- task-image:v1 ' +
  JSON.stringify({ kind, ref, sha256: kind === 'before' ? 'a'.repeat(64) : 'b'.repeat(64) }) +
  ' -->';
const row = (ref: string, kind = 'before') =>
  '- ' +
  kind +
  ': ![' +
  kind +
  ' — task details](' +
  ref +
  ') — task details ' +
  metadata(ref, kind);
function all(node: JSONContent): JSONContent[] {
  return [node, ...(node.content ?? []).flatMap(all)];
}
function save(source: string, change: (doc: JSONContent) => void = () => {}) {
  const loaded = loadDescription(source),
    doc = structuredClone(loaded.doc);
  change(doc);
  return saveDescription(loaded.baseline, descriptionSchema.nodeFromJSON(doc));
}

test('valid image metadata is kept on its own image atom and survives unrelated edits exactly', () => {
  const source = 'Introduction.\n\n' + row(first) + '\n' + row(second, 'after') + '\n';
  const nodes = all(loadDescription(source).doc);
  expect(nodes.filter((node) => node.type === 'image')).toHaveLength(2);
  expect(nodes.filter((node) => node.type?.startsWith('preservedMarkdown'))).toHaveLength(0);
  expect(nodes.find((node) => node.type === 'image')?.attrs?.taskMetadata).toBe(metadata(first));
  expect(save(source)).toBe(source);
  expect(
    save(source, (doc) => {
      doc.content![0].content![0].text = 'Introduction changed.';
    }),
  ).toBe(source.replace('Introduction.', 'Introduction changed.'));
});
test('deleting an image deletes its own metadata and never gives its digest to another image', () => {
  const source = row(first) + '\n' + row(second, 'after');
  const saved = save(source, (doc) => {
    doc.content![0].content!.shift();
  });
  expect(saved).not.toContain(first);
  expect(saved).not.toContain('a'.repeat(64));
  expect(saved).toContain(second);
  expect(saved).toContain(metadata(second, 'after'));
});
test('reordering proof images carries their original kind, reference and digest together', () => {
  const source = row(first) + '\n' + row(second, 'after');
  const saved = save(source, (doc) => {
    doc.content![0].content!.reverse();
  });
  expect(saved.indexOf(second)).toBeLessThan(saved.indexOf(first));
  expect(saved).toContain(metadata(first));
  expect(saved).toContain(metadata(second, 'after'));
});
test('escaped captions retain their exact Markdown when the image-containing block is edited', () => {
  const source =
    '- before: ![Before — literal \\*star\\*](' +
    first +
    ') — literal \\*star\\* ' +
    metadata(first) +
    '\n- after: ![After](' +
    second +
    ') ' +
    metadata(second, 'after');
  const doc = loadDescription(source).doc;
  expect(all(doc).filter((node) => node.type === 'image')).toHaveLength(2);
  expect(all(doc).filter((node) => node.type?.startsWith('preservedMarkdown'))).toHaveLength(0);
  const moved = save(source, (value) => {
    value.content![0].content!.reverse();
  });
  expect(moved).toContain(' — literal \\*star\\* ' + metadata(first));
});
test('unbound, mismatched and unknown metadata remains visible preserved source', () => {
  for (const source of [
    '![Before](' + first + ') ' + metadata(second),
    metadata(first),
    '![Before](' + first + ') <!-- task-image:v2 {} -->',
  ]) {
    expect(
      all(loadDescription(source).doc).some(
        (node) =>
          node.type?.startsWith('preservedMarkdown') &&
          String(node.attrs?.markdown).includes('task-image:'),
      ),
    ).toBe(true);
    expect(save(source)).toBe(source);
  }
});

test('reference images render as image nodes while retaining their exact reference Markdown', () => {
  const source = 'Introduction.\n\n![Reference][picture]\n\n[picture]: ' + first + '\n';
  expect(all(loadDescription(source).doc).filter((node) => node.type === 'image')).toHaveLength(1);
  expect(save(source)).toBe(source);
  expect(
    save(source, (doc) => {
      doc.content![0].content![0].text = 'Introduction changed.';
    }),
  ).toBe(source.replace('Introduction.', 'Introduction changed.'));
});

test('legacy two-paragraph image rows keep their exact body when surrounding prose changes', () => {
  const source =
    'Introduction.\n\n* creation:\n\n  ![creation](' +
    first +
    ')\n\n* implementation:\n\n  ![implementation](' +
    second +
    ')\n';
  const loaded = loadDescription(source);
  const list = loaded.doc.content?.find((node) => node.type === 'bulletList');
  expect(list?.content).toHaveLength(2);
  expect(list?.content?.every((item) => item.content?.length === 2)).toBe(true);
  expect(all(loaded.doc).filter((node) => node.type === 'image')).toHaveLength(2);
  expect(save(source)).toBe(source);
  expect(
    save(source, (doc) => {
      doc.content![0].content![0].text = 'Introduction changed.';
    }),
  ).toBe(source.replace('Introduction.', 'Introduction changed.'));
});

test('ordinary prose beside metadata stays visible and survives deletion of just the image', () => {
  const source = '![Reference](' + first + ') Approval required ' + metadata(first);
  const loaded = loadDescription(source),
    images = all(loaded.doc).filter((node) => node.type === 'image');
  expect(images).toHaveLength(1);
  expect(images[0].attrs?.taskSuffix).toBe('');
  expect(all(loaded.doc).some((node) => node.text?.includes('Approval required'))).toBe(true);
  const changed = save(source, (doc) => {
    doc.content![0].content!.shift();
  });
  expect(changed).toContain('Approval required');
  expect(save(source)).toBe(source);
});
test('reference images carry their exact proof metadata when removed or reordered', () => {
  const source = '![Before][proof] ' + metadata(first) + '\n\n[proof]: ' + first + '\n';
  const loaded = loadDescription(source);
  const image = all(loaded.doc).find((node) => node.type === 'image');
  expect(image?.attrs?.taskMetadata).toBe(metadata(first));
  expect(image?.attrs?.taskSource).toBe('![Before][proof]');
  expect(all(loaded.doc).filter((node) => node.type === 'preservedMarkdownInline')).toHaveLength(0);
  expect(save(source)).toBe(source);
  const removed = save(source, (doc) => {
    doc.content![0].content!.shift();
  });
  expect(removed).not.toContain('task-image:v1');
  expect(removed).not.toContain('![Before]');
});
test('escaped alternative text renders decoded while source bytes remain exact', () => {
  const source = '![literal \\*star\\*](' + first + ')';
  const image = all(loadDescription(source).doc).find((node) => node.type === 'image');
  expect(image?.attrs?.alt).toBe('literal *star*');
  expect(image?.attrs?.taskSource).toBe(source);
  expect(save(source)).toBe(source);
});
test('an unsupported nested definition preserves its source without reporting rendered images', () => {
  const source = '> ![Reference](' + first + ')\n>\n> [nested]: https://example.test\n';
  const doc = loadDescription(source).doc;
  expect(all(doc).filter((node) => node.type === 'image')).toHaveLength(0);
  expect(all(doc).some((node) => node.type === 'preservedMarkdownBlock')).toBe(true);
  expect(save(source)).toBe(source);
});

test('reference images and metadata use the first full-document definition inside containers', () => {
  for (const duplicate of ['', '\n\n[proof]: ' + second]) {
    const source =
      'Introduction.\n\n> [proof]: ' +
      first +
      ' "Original title"\n\n' +
      '![До исправления][proof] ' +
      metadata(first) +
      duplicate;
    const loaded = loadDescription(source);
    const images = all(loaded.doc).filter((node) => node.type === 'image');
    expect(images).toHaveLength(1);
    expect(images[0].attrs).toMatchObject({
      src: first,
      alt: 'До исправления',
      title: 'Original title',
      taskMetadata: metadata(first),
      taskSource: '![До исправления][proof]',
    });
    expect(save(source)).toBe(source);
    expect(
      save(source, (doc) => {
        doc.content![0].content![0].text = 'Introduction changed.';
      }),
    ).toBe(source.replace('Introduction.', 'Introduction changed.'));
  }
});
test('an empty first definition is preserved instead of binding a later image and proof digest', () => {
  const source = '> [proof]: <>\n\n![Proof][proof] ' + metadata(second) + '\n\n[proof]: ' + second;
  expect(all(loadDescription(source).doc).filter((node) => node.type === 'image')).toHaveLength(0);
  expect(save(source)).toBe(source);
});

test('the shared metadata row keeps exact escaped prefix and caption bytes when moved', () => {
  const source =
    '- before\\: ![Before — literal \\*star\\*](' +
    first +
    ') — literal \\*star\\* ' +
    metadata(first) +
    '\n- ![After](' +
    second +
    ')';
  const image = all(loadDescription(source).doc).find((node) => node.type === 'image');
  expect(image?.attrs?.taskPrefix).toBe('before\\: ');
  expect(image?.attrs?.taskSuffix).toBe(' — literal \\*star\\* ');
  const changed = save(source, (doc) => {
    doc.content![0].content!.reverse();
  });
  expect(changed).toContain('before\\: ![Before — literal \\*star\\*](' + first + ')');
  expect(changed).toContain(metadata(first));
});
test('an empty reference never consumes an unbound proof marker', () => {
  const source = '![Empty][proof] ' + metadata('') + '\n\n[proof]: <>';
  expect(save(source)).toBe(source);
  expect(all(loadDescription(source).doc).filter((node) => node.type === 'image')).toHaveLength(0);
});
