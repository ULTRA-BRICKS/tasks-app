import { matchImageMetadataRows } from '../lib/image-metadata';
import { imageDefinitions, imageSource } from '@tickets/markdown';
import { repeatedImageKindLabel } from '../lib/description-images';

interface ImageNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  identifier?: string;
  ordered?: boolean | null;
  children?: ImageNode[];
  data?: { hProperties?: Record<string, unknown> };
}
const imageNode = (node: ImageNode) => ['image', 'imageReference'].includes(node.type);
const imageParagraph = (node: ImageNode) =>
  node.type === 'paragraph' && !!node.children?.length && node.children.every(imageNode);
function style(node: ImageNode, className: string) {
  node.data = { ...node.data, hProperties: { ...node.data?.hProperties, className } };
}
type ImageDefinitions = ReturnType<typeof imageDefinitions>;
function preserveSource(node: ImageNode, definitions: ImageDefinitions) {
  // mdast-to-hast URI-encodes src/href. Retain the parsed source spelling only for
  // exact authoritative catalog lookup; normal link navigation stays sanitized.
  const source = imageNode(node)
    ? imageSource(node, definitions)
    : node.type === 'link'
      ? node.url
      : node.type === 'linkReference' && node.identifier
        ? definitions.get(node.identifier)?.url
        : undefined;
  if (source)
    node.data = {
      ...node.data,
      hProperties: { ...node.data?.hProperties, 'data-task-source': source },
    };
}
function styleImageParagraph(node: ImageNode, definitions: ImageDefinitions) {
  if (node.type !== 'paragraph' || !node.children) return;
  const content = node.children;
  for (const row of matchImageMetadataRows(node, definitions).reverse()) {
    content.splice(row.imageIndex + 1, row.markerIndex - row.imageIndex);
    if (row.prefixIndex !== undefined) content.splice(row.prefixIndex, 1);
  }
  if (imageParagraph(node)) style(node, 'task-image-paragraph');
}
function styleImageList(node: ImageNode) {
  if (node.type !== 'list' || node.ordered || !node.children?.length) return;
  const labels: ImageNode[] = [];
  const gallery = node.children.every((item) => {
    const blocks = item.children ?? [];
    if (blocks.length && blocks.every(imageParagraph)) return true;
    const [label, ...pictures] = blocks;
    if (
      label?.type !== 'paragraph' ||
      label.children?.length !== 1 ||
      label.children[0].type !== 'text' ||
      !pictures.length ||
      !pictures.every(imageParagraph) ||
      !repeatedImageKindLabel(
        label.children[0].value ?? '',
        pictures.flatMap((paragraph) => (paragraph.children ?? []).map((image) => image.alt ?? '')),
      )
    )
      return false;
    labels.push(label);
    return true;
  });
  if (gallery) {
    style(node, 'task-image-gallery');
    labels.forEach((label) => style(label, 'task-image-kind-label'));
  }
}
/** Presentation only: the stored Markdown and the proof metadata are never rewritten. */
export function markdownImageGalleries() {
  return (root: ImageNode) => {
    const definitions = imageDefinitions(root);
    const visit = (node: ImageNode) => {
      preserveSource(node, definitions);
      node.children?.forEach(visit);
      styleImageParagraph(node, definitions);
      styleImageList(node);
    };
    visit(root);
  };
}
