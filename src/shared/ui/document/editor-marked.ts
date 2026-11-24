/** Parser boundary used by RichDescription at Tiptap editor creation.
 * Each manager owns its tokenizer closures; the module-global marked registry must stay untouched.
 */
import { Marked, type marked } from 'marked';

type ManagerMarked = Pick<typeof marked, 'Lexer' | 'defaults'> & {
  lexer: Marked<string, string>['lexer'];
  setOptions(options: Parameters<typeof marked.setOptions>[0]): unknown;
  use(...extensions: Parameters<typeof marked.use>): unknown;
};

export function createEditorMarked(): typeof marked {
  const instance: ManagerMarked = new Marked<string, string>();
  // @tiptap/markdown 3.30.3 declares typeof marked but uses only ManagerMarked's instance API
  // (src/MarkdownManager.ts:78-84,197,265,561). Custom instances are the documented contract:
  // https://tiptap.dev/docs/editor/markdown/api/extension#marked
  // Keep this compatibility assertion here until upstream accepts Marked in its option type.
  return instance as typeof marked;
}
