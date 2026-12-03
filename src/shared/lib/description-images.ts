import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { markdownImageOccurrences } from '@tickets/markdown';
export { attachmentImageId, isRasterImage } from '@tickets/markdown';

export interface DescriptionImage {
  src: string;
  alt: string;
}
export interface ImageOccurrence extends DescriptionImage {
  key: string;
  criterionProof?: boolean;
}
const options = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

export function isNativeCriterionProof(alt: string, previousText: string, checked: boolean) {
  return checked && alt === 'proof' && previousText.endsWith(' — proof: ');
}

function criterionProofKeys(root: Nodes) {
  const keys = new Set<string>();
  const visit = (node: Nodes, checked: boolean) => {
    if (node.type === 'listItem') checked = node.checked === true;
    if (!('children' in node)) return;
    node.children.forEach((child, index) => {
      const previous = node.children[index - 1];
      if (
        (child.type === 'image' || child.type === 'imageReference') &&
        node.type === 'paragraph' &&
        isNativeCriterionProof(
          child.alt ?? '',
          previous?.type === 'text' ? previous.value : '',
          checked,
        )
      ) {
        const offset = child.position?.start.offset;
        if (offset !== undefined) keys.add('markdown:' + offset);
      }
      visit(child, checked);
    });
  };
  visit(root, false);
  return keys;
}

/** Markdown image syntax, including references; never URLs in code or ordinary links.
 * A renderer mount report, not this source scan, decides whether a file is already displayed. */
export function descriptionImageOccurrences(text: string): ImageOccurrence[] {
  const root = fromMarkdown(text, options);
  const proofs = criterionProofKeys(root);
  return markdownImageOccurrences(root).map((image) =>
    proofs.has(image.key) ? { ...image, criterionProof: true } : image,
  );
}
export function descriptionImages(text: string): DescriptionImage[] {
  return descriptionImageOccurrences(text).map(({ src, alt }) => ({ src, alt }));
}
export function descriptiveImageCaption(alt: string): string | undefined {
  const caption = alt
    .replace(/\b(?:sha256:)?[a-f0-9]{12,}\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return !caption ||
    /^https?:\/\//i.test(caption) ||
    /^(?:[^/\\]*\.(?:png|jpe?g|webp|gif)|[a-f0-9-]{20,}|image|screenshot|attachment|proof)[\s\d_.-]*$/i.test(
      caption,
    ) ||
    !/[\p{L}\p{N}]/u.test(caption)
    ? undefined
    : caption;
}

export function imageCaption(alt: string, index: number): string {
  return descriptiveImageCaption(alt) ?? 'Image ' + (index + 1);
}

/** A legacy kind label may be hidden only when the picture already repeats it verbatim. */
export function repeatedImageKindLabel(label: string, alts: string[]) {
  const kind = /^(creation|before|after|implementation|details)\s*:$/i.exec(label.trim())?.[1];
  return (
    !!kind &&
    alts.length > 0 &&
    alts.every((alt) => alt.trim().toLowerCase() === kind.toLowerCase())
  );
}
