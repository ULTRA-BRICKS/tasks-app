import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../../src/shared/ui/markdown';
import { ImportedFilesProvider, ImportedFileLinks } from '../../src/shared/ui/imported-files';
import { TaskImageAssetsProvider, TaskImageGallery } from '../../src/shared/ui/task-images';
import {
  attachmentImageId,
  descriptionImages,
  imageCaption,
} from '../../src/shared/lib/description-images';
import { readImageMetadata } from '../../src/shared/lib/image-metadata';
import type { Attachment, IssueImportedImage } from '../../packages/contracts/types';

const origin = 'https://tasks.example.test';
const issueId = '11111111-1111-4111-8111-111111111111';
const fileId = '22222222-2222-4222-8222-222222222222';
const otherId = '33333333-3333-4333-8333-333333333333';
const ref = '/api/v1/attachments/' + fileId + '/content';
const file: Attachment = {
  id: fileId,
  filename: 'same.png',
  mime: 'image/png',
  bytes: 100,
  created_at: '',
};
const marker = (src = ref) =>
  '<!-- task-image:v1 ' +
  JSON.stringify({ kind: 'before', ref: src, sha256: 'a'.repeat(64) }) +
  ' -->';

function render(text: string, attachments = [file], importedImages: IssueImportedImage[] = []) {
  return renderToStaticMarkup(
    <ImportedFilesProvider
      files={importedImages.map((image) => ({
        ...image,
        status: 'ready' as const,
        source_status: null,
      }))}
    >
      <TaskImageAssetsProvider
        issueId={issueId}
        attachments={attachments}
        importedImages={importedImages}
        origin={origin}
      >
        <Markdown>{text}</Markdown>
      </TaskImageAssetsProvider>
    </ImportedFilesProvider>,
  );
}

test('Markdown image identity follows rendered images, not links, inline code or filenames', () => {
  const tick = String.fromCharCode(96);
  const text =
    '![Before](' +
    ref +
    ')\n\n[download](' +
    ref.replace(fileId, otherId) +
    ')' +
    '\n\n' +
    tick +
    '![not rendered](' +
    ref.replace(fileId, otherId) +
    ')' +
    tick +
    '\n\n![After][picture]\n\n[picture]: ' +
    ref;
  expect(descriptionImages(text)).toEqual([
    { src: ref, alt: 'Before' },
    { src: ref, alt: 'After' },
  ]);
});
test('a native image thumbnail has a readable caption and canonical private content URL', () => {
  const html = render('- before: ![Before — task details](' + ref + ') — task details ' + marker());
  expect(html).toContain('class="task-image-gallery"');
  expect(html).toContain('class="task-image-thumbnail"');
  expect(html).toContain('aria-label="Open image: Before — task details"');
  expect(html).toContain('src="' + ref + '"');
  expect(html).not.toContain('task-image:v1');
  expect(html).not.toContain('a'.repeat(64));
  expect(html).not.toContain('before:');
});
test('only current-task ready raster attachment identities become images', () => {
  for (const src of [
    ref.replace(fileId, otherId),
    'https://external.example.test' + ref,
    origin + ref + '?external=1',
    origin + ref + '#fragment',
  ])
    expect(render('![Reference](' + src + ')')).not.toContain('<img');
  expect(render('![Reference](' + ref + ')', [{ ...file, mime: 'image/svg+xml' }])).not.toContain(
    '<img',
  );
  expect(attachmentImageId(origin + ref, origin)).toBe(fileId);
});
test('verified imported pictures use the current-task endpoint while file access remains until mount', () => {
  const source = 'https://uploads.linear.app/workspace/original';
  const html = render(
    '![Imported task details](' + source + ')',
    [],
    [{ id: otherId, source_url: source, mime: 'image/png' }],
  );
  expect(html).toContain(
    'src="/api/v1/issues/' + issueId + '/imported-files/' + otherId + '/image"',
  );
  expect(html).toContain('Imported task details');
  expect(html).toContain('Download source file');
  expect(html).not.toContain('src="' + source + '"');
});
test('a workspace catalog match alone does not authorize automatic loading', () => {
  const source = 'https://uploads.linear.app/workspace/another-task';
  const html = renderToStaticMarkup(
    <ImportedFilesProvider
      files={[{ id: otherId, source_url: source, status: 'ready', source_status: null }]}
    >
      <TaskImageAssetsProvider issueId={issueId} attachments={[]} origin={origin}>
        <Markdown>{'![Reference](' + source + ')'}</Markdown>
      </TaskImageAssetsProvider>
    </ImportedFilesProvider>,
  );
  expect(html).not.toContain('<img');
  expect(html).toContain('Download source file 1');
});
test('empty and technical alternative text gets a neutral numbered caption', () => {
  expect(imageCaption('', 0)).toBe('Image 1');
  expect(imageCaption('a'.repeat(64) + '.png', 1)).toBe('Image 2');
  expect(imageCaption('https://host.example/file', 2)).toBe('Image 3');
  expect(imageCaption('Before — task details', 0)).toBe('Before — task details');
});
test('v1 metadata rejects unknown fields, duplicate keys, wrong digests and malformed comments', () => {
  expect(readImageMetadata(marker())?.ref).toBe(ref);
  for (const raw of [
    '<!-- task-image:v2 {} -->',
    '<!-- task-image:v1 {"kind":"before","ref":"x","sha256":"","ref":"y"} -->',
    '<!-- task-image:v1 {"kind":"before","ref":"x","sha256":"not-a-digest"} -->',
    '<!-- task-image:v1 {"kind":"before","ref":"x","sha256":"","extra":""} -->',
    '<!-- task-image:v1 {"kind":"before","ref":"x--y","sha256":""} -->',
  ])
    expect(readImageMetadata(raw)).toBeUndefined();
});

test('legacy two-paragraph image rows form a gallery while preserving their captions', () => {
  const html = render(
    '* creation:\n\n  ![creation](' +
      ref +
      ')\n\n* implementation:\n\n  ![implementation](' +
      ref.replace(fileId, otherId) +
      ')',
    [file, { ...file, id: otherId }],
  );
  expect(html).toContain('class="task-image-gallery"');
  expect(html.match(/class="task-image-kind-label"/g)).toHaveLength(2);
  expect(html).toContain('aria-label="Open image: creation"');
  expect(html).toContain('aria-label="Open image: implementation"');
});
test('criterion text and a distinct human label remain visible around their thumbnails', () => {
  const criterion =
    '- [x] The phone view is readable — proof:\n\n  ![Phone task list](' + ref + ')';
  const html = render(criterion);
  expect(html).toContain('The phone view is readable — proof:');
  expect(html).toContain('checked=""');
  expect(html).toContain('aria-label="Open image: Phone task list"');
  expect(html).not.toContain('task-image-kind-label');
  expect(html).not.toContain('class="task-image-gallery"');
  const labelled = render('* creation:\n\n  ![Initial phone layout](' + ref + ')');
  expect(labelled).toContain('creation:');
  expect(labelled).toContain('Initial phone layout');
  expect(labelled).not.toContain('task-image-kind-label');
});

test('duplicate reference definitions select the first URL, matching Markdown rendering', () => {
  const source =
    '![Reference][proof]\n\n[proof]: ' + ref + '\n[proof]: ' + ref.replace(fileId, otherId);
  expect(descriptionImages(source)).toEqual([{ src: ref, alt: 'Reference' }]);
  const html = render(source, [file, { ...file, id: otherId }]);
  expect(html).toContain('src="' + ref + '"');
  expect(html).not.toContain('src="' + ref.replace(fileId, otherId) + '"');
});
test('identical image occurrences keep distinct numbered captions', () => {
  const html = render('![](' + ref + ')\n\n![](' + ref + ')');
  expect(html).toContain('aria-label="Open image: Image 1"');
  expect(html).toContain('aria-label="Open image: Image 2"');
});
test('ordinary prose before valid metadata is never folded into an image caption', () => {
  const html = render('- before: ![Reference](' + ref + ') Approval required ' + marker());
  expect(html).toContain('Approval required');
});
test('a preserved editor block keeps its imported download link until an image is rendered', () => {
  const source = 'https://uploads.linear.app/fixture/retained';
  const html = renderToStaticMarkup(
    <ImportedFilesProvider
      files={[{ id: otherId, source_url: source, status: 'ready', source_status: null }]}
    >
      <TaskImageAssetsProvider
        issueId={issueId}
        attachments={[]}
        origin={origin}
        importedImages={[{ id: otherId, source_url: source, mime: 'image/png' }]}
      >
        <TaskImageGallery text={'![Reference](' + source + ')'} renderer="editor">
          <ImportedFileLinks text={'![Reference](' + source + ')'} />
        </TaskImageGallery>
      </TaskImageAssetsProvider>
    </ImportedFilesProvider>,
  );
  expect(html).toContain('Download source file 1');
  expect(html).not.toContain('<img');
});

test('readable captions retain Unicode letters and numbers in both thumbnail text and labels', () => {
  for (const caption of ['До исправления', '変更前', '布局截图', 'مرحلة أولى', '١٢٣']) {
    expect(imageCaption(caption, 0)).toBe(caption);
    expect(render('![' + caption + '](' + ref + ')')).toContain('Open image: ' + caption);
  }
  expect(imageCaption('— ___', 0)).toBe('Image 1');
});
test('an empty first reference definition never resolves to a later attachment definition', () => {
  for (const firstDefinition of ['[proof]: <>', '> [proof]: <>']) {
    const text = '![Proof][proof]\n\n' + firstDefinition + '\n\n[proof]: ' + ref;
    expect(descriptionImages(text)).toEqual([]);
    expect(render(text)).not.toContain('class="task-image-thumbnail"');
  }
});
test('an unused footnote renders no image and keeps the retained imported file link', () => {
  const source = 'https://uploads.linear.app/workspace/unused-footnote';
  const html = render(
    'Text.\n\n[^unused]: ![Footnote picture](' + source + ')',
    [],
    [{ id: otherId, source_url: source, mime: 'image/png' }],
  );
  expect(html).not.toContain('<img');
  expect(html).toContain('Download source file');
});

test.each(['image/svg+xml', 'application/pdf'])(
  'an imported %s stays a deliberate private download inside the body',
  (mime) => {
    const source = 'https://uploads.linear.app/workspace/retained-document';
    const html = render(
      '![Retained document](' + source + ')',
      [],
      [{ id: otherId, source_url: source, mime }],
    );
    expect(html).not.toContain('<img');
    expect(html).toContain(
      'class="external-image-link" href="/api/v1/imported-files/' + otherId + '/content"',
    );
    expect(html).not.toContain('href="' + source + '"');
  },
);
test('the latest unavailable catalog entry replaces an older ready file for every deliberate link', () => {
  const source = 'https://uploads.linear.app/workspace/unavailable-latest';
  const html = renderToStaticMarkup(
    <ImportedFilesProvider
      files={[
        { id: fileId, source_url: source, status: 'ready', source_status: null },
        { id: otherId, source_url: source, status: 'source_unavailable', source_status: 404 },
      ]}
    >
      <TaskImageAssetsProvider issueId={issueId} attachments={[]} origin={origin}>
        <Markdown>
          {'[Original file](' + source + ')\n\n![Retained document](' + source + ')'}
        </Markdown>
      </TaskImageAssetsProvider>
    </ImportedFilesProvider>,
  );
  expect(html).not.toContain('<img');
  expect(html).not.toContain('/api/v1/imported-files/' + fileId);
  expect(html).toContain('Source unavailable (404)');
  expect(html).toContain('href="' + source + '"');
});

test('Unicode imported image sources resolve exactly in inline and reference Markdown', () => {
  const source = 'https://uploads.linear.app/workspace/экран.png';
  const encoded = new URL(source).href;
  const imported = [
    { id: fileId, source_url: encoded, mime: 'image/png' },
    { id: otherId, source_url: source, mime: 'image/png' },
  ];
  for (const body of ['![Снимок](' + source + ')', '![Снимок][proof]\n\n[proof]: ' + source]) {
    const html = render(body, [], imported);
    expect(html).toContain(
      'src="/api/v1/issues/' + issueId + '/imported-files/' + otherId + '/image"',
    );
    expect(html).not.toContain(
      'src="/api/v1/issues/' + issueId + '/imported-files/' + fileId + '/image"',
    );
    expect(html).not.toContain('src="' + encoded + '"');
  }
  const encodedHtml = render('![Encoded source](' + encoded + ')', [], imported);
  expect(encodedHtml).toContain(
    'src="/api/v1/issues/' + issueId + '/imported-files/' + fileId + '/image"',
  );
});
test('Unicode retained document links use the exact catalog without allowing external image loads', () => {
  const source = 'https://uploads.linear.app/workspace/схема.svg';
  const html = render(
    '[Original diagram](' + source + ')\n\n![Diagram](' + source + ')',
    [],
    [{ id: otherId, source_url: source, mime: 'image/svg+xml' }],
  );
  expect(html).not.toContain('<img');
  expect(html).toContain('href="/api/v1/imported-files/' + otherId + '/content"');
  expect(html).not.toContain('href="' + new URL(source).href + '"');
  const untrusted = render('[Unsafe](javascript:alert%281%29)');
  expect(untrusted).not.toContain('href="javascript:');
});
