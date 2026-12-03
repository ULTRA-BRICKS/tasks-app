import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import {
  loadDescription,
  saveDescription,
  type DescriptionBaseline,
  type LoadedDescription,
} from './description-markdown';
import { PRESERVED_BLOCK, PRESERVED_INLINE } from './description-schema';

interface ReferenceState {
  context: string;
  baseline: DescriptionBaseline;
}
interface ReferenceTransaction {
  baseline?: DescriptionBaseline;
  reconciled?: boolean;
}
const referenceKey = new PluginKey<ReferenceState>('descriptionImageReferences');
function referenceContext(doc: ProseMirrorNode) {
  const context: unknown[] = [];
  doc.descendants((node) => {
    // Definitions, including ones nested in unsupported containers, are kept as exact Markdown.
    if (node.type.name === PRESERVED_BLOCK || node.type.name === PRESERVED_INLINE)
      context.push([node.type.name, node.attrs.markdown]);
    else if (node.type.name === 'image' && node.attrs.taskReference !== null)
      context.push(['image', node.attrs]);
  });
  return JSON.stringify(context);
}
export function editorDescriptionBaseline(state: EditorState) {
  return referenceKey.getState(state)?.baseline;
}
export function replaceEditorDescription(editor: Editor, loaded: LoadedDescription) {
  editor
    .chain()
    .setContent(loaded.doc, { emitUpdate: false })
    .setMeta(referenceKey, { baseline: loaded.baseline } satisfies ReferenceTransaction)
    .run();
}
/** Re-resolve references when their definitions or clipboard occurrences change.
 * Ordinary typing and selection keep the current nodes; a definition change reparses the
 * current Markdown so image attributes, proof binding and preserved source agree with peek.
 */
export const DescriptionImageReferences = Extension.create<{ baseline: DescriptionBaseline }>({
  name: 'descriptionImageReferences',
  addProseMirrorPlugins() {
    const baseline = this.options.baseline;
    return [
      new Plugin<ReferenceState>({
        key: referenceKey,
        state: {
          init: (_config, state) => ({ context: referenceContext(state.doc), baseline }),
          apply: (transaction, previous) => {
            const update: ReferenceTransaction | undefined = transaction.getMeta(referenceKey);
            return {
              context: transaction.docChanged
                ? referenceContext(transaction.doc)
                : previous.context,
              baseline: update?.baseline ?? previous.baseline,
            };
          },
        },
        appendTransaction(transactions, oldState, state) {
          const previous = referenceKey.getState(oldState)!;
          const current = referenceKey.getState(state)!;
          if (
            !transactions.some((transaction) => transaction.docChanged) ||
            transactions.at(-1)?.getMeta(referenceKey)?.reconciled ||
            previous.context === current.context
          )
            return null;
          const loaded = loadDescription(saveDescription(current.baseline, state.doc));
          const next = state.schema.nodeFromJSON(loaded.doc);
          const from = state.doc.content.findDiffStart(next.content);
          if (from === null) return null;
          const end = state.doc.content.findDiffEnd(next.content)!;
          const overlap = from - Math.min(end.a, end.b);
          if (overlap > 0) {
            end.a += overlap;
            end.b += overlap;
          }
          // Replace only the changed range so the selection outside it maps normally.
          // Keep the loaded source baseline for this editing session. Reconciliation changes
          // presentation, not the original bytes: undo/redo must still match restored blocks
          // against their source spelling and gaps. Full document replacement resets it above.
          return state.tr.replace(from, end.a, next.slice(from, end.b)).setMeta(referenceKey, {
            reconciled: true,
          } satisfies ReferenceTransaction);
        },
      }),
    ];
  },
});
