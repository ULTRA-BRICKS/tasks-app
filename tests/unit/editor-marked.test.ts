/** Exercises the pinned MarkdownManager against the application's parser compatibility boundary. */
import { expect, test } from 'bun:test';
import { marked } from 'marked';
import { MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { createEditorMarked } from '../../src/shared/ui/document/editor-marked';

function manager(tasks: boolean) {
  return new MarkdownManager({
    marked: createEditorMarked(),
    markedOptions: { gfm: true },
    extensions: tasks ? [StarterKit, TaskList, TaskItem.configure({ nested: true })] : [StarterKit],
  });
}

test('pinned manager uses isolated defaults, options, Lexer and tokenizer registration', () => {
  const globalExtensions = marked.defaults.extensions;
  const rich = manager(true),
    plain = manager(false);
  expect(rich.instance).not.toBe(plain.instance);
  expect(rich.instance.defaults).not.toBe(plain.instance.defaults);
  expect(rich.instance.lexer('- [ ] Rich')[0]?.type).toBe('taskList');
  expect(plain.instance.lexer('- [ ] Plain')[0]?.type).toBe('list');
  expect(rich.parse('- [ ] Parent\n  - [x] Child').content?.[0]?.type).toBe('taskList');
  expect(plain.parse('- [ ] Plain').content?.[0]?.type).toBe('bulletList');
  rich.instance.setOptions({ gfm: false });
  expect(plain.instance.defaults.gfm).toBe(true);
  expect(new plain.instance.Lexer(plain.instance.defaults).lex('- [ ] Plain')[0]?.type).toBe(
    'list',
  );
  expect(marked.defaults.extensions).toBe(globalExtensions);
});

test('100 managers cannot add tokenizer closures to the global registry', () => {
  const extensions = marked.defaults.extensions;
  const count = () =>
    (marked.defaults.extensions?.block?.length ?? 0) +
    (marked.defaults.extensions?.inline?.length ?? 0);
  const before = count();
  for (let i = 0; i < 100; i++)
    expect(manager(true).parse('- [ ] Task').content?.[0]?.type).toBe('taskList');
  expect(marked.defaults.extensions).toBe(extensions);
  expect(count()).toBe(before);
});
