import { imageDefinitions, imageSource } from '@tickets/markdown';

/** Task CLI v1 proof metadata. Values stay private; the original comment is serialized unchanged. */
export interface ImageMetadata {
  kind: string;
  ref: string;
  sha256: string;
}
const prefix = '<!-- task-image:v1 ';
// Counting separators outside strings rejects duplicate keys before JSON.parse can overwrite them.
function objectMemberCount(payload: string) {
  let quoted = false,
    escaped = false,
    members = 0;
  for (const char of payload) {
    if (escaped) escaped = false;
    else if (quoted && char === '\\') escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === ':') members++;
  }
  return members;
}
function metadataValue(value: unknown): ImageMetadata | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(',') !== 'kind,ref,sha256' ||
    typeof record.kind !== 'string' ||
    typeof record.ref !== 'string' ||
    typeof record.sha256 !== 'string' ||
    (record.sha256 !== '' && !/^[a-f0-9]{64}$/.test(record.sha256))
  )
    return;
  return { kind: record.kind, ref: record.ref, sha256: record.sha256 };
}
export function readImageMetadata(comment: string): ImageMetadata | undefined {
  if (!comment.startsWith(prefix) || !comment.endsWith(' -->')) return;
  const payload = comment.slice(prefix.length, -4);
  if (payload.length > 65536 || /--|[<>]/.test(payload)) return;
  // Exactly three object members; nested values fail the separate shape check.
  if (objectMemberCount(payload) !== 3) return;
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return;
  }
  return metadataValue(value);
}

/** Only whitespace or an exact repeated human caption belongs to the image atom. */
export function repeatedImageCaption(alt: string, suffix: string): boolean {
  if (suffix.includes('\n') || suffix.includes('\r')) return false;
  const text = suffix.trim();
  if (!text) return true;
  if (!text.startsWith('— ')) return false;
  const caption = text.slice(2).trim();
  const label = alt.trim();
  const divider = label.indexOf(' — ');
  return (
    !!caption &&
    (caption === label || (divider >= 0 && caption === label.slice(divider + 3).trim()))
  );
}

export interface ImageMetadataNode {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  alt?: string | null;
  title?: string | null;
  children?: ImageMetadataNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}
export interface ImageMetadataRow {
  image: ImageMetadataNode;
  marker: ImageMetadataNode;
  prefix?: ImageMetadataNode;
  imageIndex: number;
  markerIndex: number;
  prefixIndex?: number;
  metadata: ImageMetadata;
}
type ImageDefinitions = ReturnType<typeof imageDefinitions>;
function precedingImageIndex(content: ImageMetadataNode[], markerIndex: number) {
  let imageIndex = markerIndex - 1;
  while (
    imageIndex >= 0 &&
    content[imageIndex].type === 'text' &&
    !/[\r\n]/.test(content[imageIndex].value ?? '')
  )
    imageIndex--;
  return imageIndex;
}
function metadataRow(
  content: ImageMetadataNode[],
  markerIndex: number,
  definitions: ImageDefinitions,
): ImageMetadataRow | undefined {
  const marker = content[markerIndex];
  if (marker.type !== 'html') return;
  const metadata = readImageMetadata(marker.value ?? '');
  if (!metadata) return;
  const imageIndex = precedingImageIndex(content, markerIndex);
  const image = content[imageIndex];
  const source = image && imageSource(image, definitions);
  if (
    !source ||
    source !== metadata.ref ||
    !repeatedImageCaption(
      image.alt ?? '',
      content
        .slice(imageIndex + 1, markerIndex)
        .map((node) => node.value ?? '')
        .join(''),
    )
  )
    return;
  const before = content[imageIndex - 1];
  const hasPrefix =
    before?.type === 'text' &&
    before.value === metadata.kind + ': ' &&
    ['before', 'after', 'creation', 'implementation'].includes(metadata.kind);
  return {
    image,
    marker,
    imageIndex,
    markerIndex,
    metadata,
    ...(hasPrefix ? { prefix: before, prefixIndex: imageIndex - 1 } : {}),
  };
}
/** Pure Markdown ranges for the one canonical image/caption/metadata row.
 * Consumers may hide those ranges or keep their exact bytes on the image atom.
 */
export function matchImageMetadataRows(
  paragraph: ImageMetadataNode,
  definitions: ImageDefinitions,
): ImageMetadataRow[] {
  if (paragraph.type !== 'paragraph') return [];
  const content = paragraph.children ?? [];
  const rows: ImageMetadataRow[] = [];
  for (let markerIndex = 0; markerIndex < content.length; markerIndex++) {
    const row = metadataRow(content, markerIndex, definitions);
    if (row) rows.push(row);
  }
  return rows;
}
