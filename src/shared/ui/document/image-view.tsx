import { Extension } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { SafeImage } from './description-schema';
import { TaskImage } from '../task-images';
import { repeatedImageKindLabel } from '../../lib/description-images';

function DescriptionImage({ node, getPos }: NodeViewProps) {
  return (
    <NodeViewWrapper as="span" className="task-image-node" contentEditable={false}>
      <TaskImage
        src={String(node.attrs.src ?? '')}
        alt={String(node.attrs.alt ?? '')}
        imageKey={() => 'editor:' + getPos()}
      />
    </NodeViewWrapper>
  );
}
export const DescriptionImageView = SafeImage.extend({
  addNodeView() {
    return ReactNodeViewRenderer(DescriptionImage);
  },
});
function imageParagraph(node: ProseMirrorNode) {
  if (node.type.name !== 'paragraph' || !node.childCount) return false;
  let imagesOnly = true;
  node.forEach((child) => {
    if (child.type.name !== 'image') imagesOnly = false;
  });
  return imagesOnly;
}
function galleryDecorations(doc: ProseMirrorNode) {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (imageParagraph(node))
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, { class: 'task-image-paragraph' }),
      );
    if (node.type.name !== 'bulletList' || !node.childCount) return;
    let gallery = true;
    const labels: Decoration[] = [];
    node.forEach((item, itemOffset) => {
      const blocks: ProseMirrorNode[] = [];
      item.forEach((block) => blocks.push(block));
      if (blocks.length && blocks.every(imageParagraph)) return;
      const [label, ...pictures] = blocks;
      const alts: string[] = [];
      for (const paragraph of pictures)
        paragraph.forEach((image) => alts.push(String(image.attrs.alt ?? '')));
      if (
        label?.type.name !== 'paragraph' ||
        label.childCount !== 1 ||
        !label.firstChild?.isText ||
        !pictures.length ||
        !pictures.every(imageParagraph) ||
        !repeatedImageKindLabel(label.textContent, alts)
      ) {
        gallery = false;
        return;
      }
      // Old imports keep a separate "creation:" paragraph before ![creation].
      // Hide only that repeated label; its exact Markdown remains in the document.
      const from = pos + itemOffset + 2;
      labels.push(
        Decoration.node(from, from + label.nodeSize, {
          class: 'task-image-kind-label',
        }),
      );
    });
    if (gallery)
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, { class: 'task-image-gallery' }),
        ...labels,
      );
  });
  return DecorationSet.create(doc, decorations);
}
const imageGalleryLayoutKey = new PluginKey<DecorationSet>('taskImageGallery');
export const ImageGalleryLayout = Extension.create({
  name: 'imageGalleryLayout',
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: imageGalleryLayoutKey,
        state: {
          init: (_config, state) => galleryDecorations(state.doc),
          apply: (transaction, decorations) =>
            transaction.docChanged ? galleryDecorations(transaction.doc) : decorations,
        },
        props: {
          decorations: (state) => imageGalleryLayoutKey.getState(state),
        },
      }),
    ];
  },
});
