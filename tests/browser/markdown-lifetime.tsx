/** Browser regression fixture collected by tests/e2e/markdown-lifecycle.spec.ts.
 * Mounts real React/Tiptap editors and inspects their installed Markdown parser, never mocks it.
 */
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { marked } from 'marked';
import RichDescription from '../../src/shared/ui/document/rich-description';

interface EditorElement extends HTMLElement {
  editor?: Editor;
}
export const results: { name: string; pass: boolean; detail: string }[] = [];
const cases: { name: string; run: () => Promise<string> }[] = [];
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
function check(value: boolean, message: string) {
  if (!value) throw new Error(message);
}
function test(name: string, run: () => Promise<string>) {
  cases.push({ name, run });
}
export async function runCase(index: number, actionError?: string) {
  const entry = cases[index];
  if (!entry) throw new Error(`Unknown fixture case ${index}`);
  const { name, run } = entry;
  try {
    results.push({
      name,
      pass: true,
      detail: await (async () => {
        if (actionError) throw new Error(actionError);
        return run();
      })(),
    });
  } catch (error) {
    results.push({ name, pass: false, detail: String(error) });
  }
}
function registrySize() {
  const extensions = marked.defaults.extensions;
  return (extensions?.block?.length ?? 0) + (extensions?.inline?.length ?? 0);
}
async function mount(value = '- [ ] Parent\n  - [x] Child') {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0;z-index:10000;overflow:auto;background:white';
  host.dataset.testid = 'markdown-fixture';
  document.body.append(host);
  const root = createRoot(host);
  const render = (text: string) =>
    flushSync(() => root.render(<RichDescription value={text} onChange={() => {}} />));
  render(value);
  await pause();
  const editor = host.querySelector<EditorElement>('.tiptap')?.editor;
  if (!editor) throw new Error('RichDescription did not mount a real editor');
  return {
    host,
    editor,
    render,
    async destroy() {
      flushSync(() => root.unmount());
      await pause();
      host.remove();
      check(editor.isDestroyed, 'React unmount did not destroy editor');
    },
  };
}
test('100 shared description mounts do not grow global tokenizer registry', async () => {
  const before = registrySize();
  marked.setOptions({ gfm: false });
  for (let i = 0; i < 100; i++) {
    const mounted = await mount();
    await mounted.destroy();
  }
  check(marked.defaults.gfm === false, 'Shared description changed global parser options');
  const after = registrySize();
  check(after === before, `Global tokenizer count grew ${before} -> ${after}`);
  return JSON.stringify({ before, after, mounts: 100 });
});
test('simultaneous task and plain editors have independent parser configurations', async () => {
  const rich = await mount();
  const markdown = rich.editor.options.extensions.find(
    (extension) => extension.name === 'markdown',
  );
  if (!markdown) throw new Error('Shared Markdown extension missing');
  const plain = new Editor({
    extensions: [StarterKit, markdown],
    content: '- [ ] Plain task',
    contentType: 'markdown',
  });
  try {
    check(
      plain.getText().includes('Plain task'),
      'Task tokenizer corrupted plain-editor content: ' + plain.getText(),
    );
    const token = plain.markdown?.instance.lexer('- [ ] Plain task')[0];
    check(token?.type === 'list', 'Task tokenizer leaked into plain editor: ' + token?.type);
    check(
      plain.markdown?.instance !== rich.editor.markdown?.instance,
      'Editors share one marked instance',
    );
    check(
      plain.getJSON().content?.[0]?.type === 'bulletList',
      'Plain editor no longer uses ordinary list schema',
    );
    plain.commands.setContent('- [x] Changed plain task', { contentType: 'markdown' });
    rich.editor.commands.setContent('- [ ] Still task\n  - [x] Nested', {
      contentType: 'markdown',
    });
    check(
      rich.editor.getJSON().content?.[0]?.type === 'taskList',
      'Plain editor corrupted rich task schema',
    );
    check(rich.editor.getMarkdown().includes('[ ] Still task'), 'Unchecked task lost');
    check(rich.editor.getMarkdown().includes('[x] Nested'), 'Nested checked task lost');
    return JSON.stringify({ rich: rich.editor.getJSON(), plain: plain.getJSON() });
  } finally {
    plain.destroy();
    await rich.destroy();
  }
});
test('rerenders retain the actual editor and its parser', async () => {
  const mounted = await mount('First');
  try {
    const parser = mounted.editor.markdown?.instance;
    for (let i = 0; i < 20; i++) {
      mounted.render(`Update ${i}`);
      await pause();
    }
    check(
      mounted.host.querySelector<EditorElement>('.tiptap')?.editor === mounted.editor,
      'Editor replaced on React render',
    );
    check(mounted.editor.markdown?.instance === parser, 'Parser replaced on React render');
    check(mounted.editor.getText() === 'Update 19', 'Prop update lost');
    return '20 renders, same editor and parser';
  } finally {
    await mounted.destroy();
  }
});
let roundtrip: Awaited<ReturnType<typeof mount>> | undefined;
export async function prepareRoundtrip() {
  const value =
    '# Heading\n\n**Bold** and *italic* with `code`.\n\n- [x] Checked\n- [ ] Parent\n  - [x] Child\n\n| A | B |\n| --- | --- |\n| one | two |\n\n![Diagram](https://example.test/image.png)';
  roundtrip = await mount(value);
}
test('shared rich Markdown roundtrip preserves GFM, images and false task updates', async () => {
  const mounted = roundtrip;
  if (!mounted) throw new Error('Roundtrip fixture was not prepared');
  try {
    check(
      mounted.host.querySelector('table')?.textContent?.includes('one') === true,
      'GFM table missing',
    );
    check(
      mounted.host.querySelector('a.external-image-link')?.textContent === 'Diagram',
      'Safe image missing',
    );
    const checkbox = mounted.host.querySelector<HTMLInputElement>('input[type=checkbox]');
    if (!checkbox) throw new Error('Task checkbox missing');
    check(!checkbox.checked, 'Checkbox did not become false');
    const markdown = mounted.editor.getMarkdown();
    for (const token of [
      '# Heading',
      '**Bold**',
      '*italic*',
      '`code`',
      '[ ] Checked',
      '[x] Child',
      '| one',
      '![Diagram](https://example.test/image.png)',
    ])
      check(markdown.includes(token), 'Roundtrip lost ' + token);
    mounted.editor.commands.setContent(markdown, { contentType: 'markdown' });
    check(
      mounted.host.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked === false,
      'False task lost after reparse',
    );
    return markdown;
  } finally {
    await mounted.destroy();
  }
});
test('long description survives rich edit and exact Markdown roundtrip', async () => {
  const value = Array.from(
    { length: 250 },
    (_, i) => `Paragraph ${i} ` + 'long description content '.repeat(8),
  ).join('\n\n');
  const mounted = await mount(value);
  try {
    check(mounted.host.querySelectorAll('p').length === 250, 'Long body truncated');
    mounted.editor.commands.focus('end');
    mounted.editor.commands.insertContent(' final marker');
    const markdown = mounted.editor.getMarkdown();
    check(markdown === value + ' final marker', 'Long roundtrip changed content');
    mounted.editor.commands.setContent(markdown, { contentType: 'markdown' });
    check(mounted.editor.getMarkdown() === markdown, 'Long reparsing changed content');
    return JSON.stringify({ beforeLength: value.length, afterLength: markdown.length });
  } finally {
    await mounted.destroy();
  }
});
test('unsupported Markdown still uses the lossless source fallback', async () => {
  const value = '<!-- exact original -->\n\n[^note]: Footnote\n\nText [^note]';
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0;z-index:10000;overflow:auto;background:white';
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<RichDescription value={value} onChange={() => {}} />));
    await pause();
    check(
      host.querySelector<HTMLTextAreaElement>('textarea.document-source')?.value === value,
      'Source fallback changed original content',
    );
    check(host.querySelector('.tiptap') === null, 'Unsupported markup entered rich parser');
    return value;
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

export async function destroyRoundtrip() {
  if (roundtrip && !roundtrip.editor.isDestroyed) await roundtrip.destroy();
  roundtrip = undefined;
}
