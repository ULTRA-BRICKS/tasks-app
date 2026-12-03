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
}
const options = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

/** Markdown image syntax, including references; never URLs in code or ordinary links.
 * A renderer mount report, not this source scan, decides whether a file is already displayed. */
export function descriptionImageOccurrences(text: string): ImageOccurrence[] {
  return markdownImageOccurrences(fromMarkdown(text, options));
}
export function descriptionImages(text: string): DescriptionImage[] {
  return descriptionImageOccurrences(text).map(({ src, alt }) => ({ src, alt }));
}
export function imageCaption(alt: string, index: number): string {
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
    ? 'Image ' + (index + 1)
    : caption;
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
