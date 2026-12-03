import type { Node } from '@tiptap/pm/model';
import { isNativeCriterionProof, type ImageOccurrence } from '../../lib/description-images';

/** Read presentation hints from the live document; never add or serialize proof attributes. */
export function editorImageOccurrences(doc: Node): ImageOccurrence[] {
  const images: ImageOccurrence[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'image') return;
    const at = doc.resolve(pos);
    let checked: boolean | undefined;
    for (let depth = at.depth; depth > 0; depth--) {
      const ancestor = at.node(depth);
      if (ancestor.type.name === 'tableCell' || ancestor.type.name === 'tableHeader') {
        checked = false;
        break;
      }
      if (
        checked === undefined &&
        (ancestor.type.name === 'taskItem' || ancestor.type.name === 'listItem')
      )
        checked = ancestor.type.name === 'taskItem' && ancestor.attrs.checked === true;
    }
    const alt = String(node.attrs.alt ?? '');
    const preceding = at.nodeBefore;
    images.push({
      key: 'editor:' + pos,
      src: String(node.attrs.src ?? ''),
      alt,
      criterionProof:
        at.parent.type.name === 'paragraph' &&
        node.marks.length === 0 &&
        preceding?.isText === true &&
        preceding.marks.length === 0 &&
        isNativeCriterionProof(alt, preceding.text ?? '', checked ?? false),
    });
  });
  return images;
}
