import { Node, type AnyExtension, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Paragraph from '@tiptap/extension-paragraph';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { TableKit } from '@tiptap/extension-table';
import Image from '@tiptap/extension-image';
import {
  IMAGE_CLIPBOARD_ATTRIBUTE,
  imageClipboardPayload,
  readImageClipboardPayload,
} from './image-clipboard';

export const PRESERVED_BLOCK = 'preservedMarkdownBlock';
export const PRESERVED_INLINE = 'preservedMarkdownInline';
const READ_ONLY_TITLE = 'Read-only Markdown, kept exactly as written';

// Markdown the editor cannot represent is stored in an atom and written back byte for byte.
const markdownAttribute = {
  markdown: {
    default: '',
    rendered: false,
    parseHTML: (element: HTMLElement) => element.textContent ?? '',
  },
};
const renderPreserved = (node: JSONContent) => String(node.attrs?.markdown ?? '');
const PreservedMarkdownBlock = Node.create({
  name: PRESERVED_BLOCK,
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes: () => markdownAttribute,
  parseHTML: () => [{ tag: 'div[data-preserved-markdown]' }],
  renderHTML: ({ node }) => [
    'div',
    { 'data-preserved-markdown': '', class: 'preserved-markdown', title: READ_ONLY_TITLE },
    String(node.attrs.markdown),
  ],
  renderMarkdown: renderPreserved,
});
const PreservedMarkdownInline = Node.create({
  name: PRESERVED_INLINE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => markdownAttribute,
  parseHTML: () => [{ tag: 'span[data-preserved-markdown]' }],
  renderHTML: ({ node }) => [
    'span',
    { 'data-preserved-markdown': '', class: 'preserved-markdown', title: READ_ONLY_TITLE },
    String(node.attrs.markdown),
  ],
  renderMarkdown: renderPreserved,
});
const { parseMarkdown: parseParagraph, renderMarkdown: renderParagraph } = Paragraph.config;
const renderImage = Image.config.renderMarkdown;
const DescriptionParagraph = Paragraph.extend({
  // Tiptap turns an image-only paragraph into a block image; images are inline, as in Markdown.
  parseMarkdown(token, helpers) {
    const tokens = token.tokens ?? [];
    if (tokens.length === 1 && tokens[0].type === 'image')
      return helpers.createNode('paragraph', undefined, helpers.parseInline(tokens));
    return parseParagraph?.(token, helpers) ?? [];
  },
  // Paragraph text that starts like an ATX heading must stay a paragraph.
  renderMarkdown(node, helpers, context) {
    const markdown = renderParagraph?.(node, helpers, context) ?? '';
    return node.content?.[0]?.type === 'text' && /^#{1,6}(?=[ \t]|$)/.test(markdown)
      ? '\\' + markdown
      : markdown;
  },
});
export const SafeImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      taskMetadata: { default: '', rendered: false },
      taskPrefix: { default: '', rendered: false },
      taskSuffix: { default: '', rendered: false },
      taskSource: { default: '', rendered: false },
      taskSourceUrl: { default: '', rendered: false },
      taskSourceAlt: { default: '', rendered: false },
      taskSourceTitle: { default: null, rendered: false },
      taskReference: { default: null, rendered: false },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'span[' + IMAGE_CLIPBOARD_ATTRIBUTE + ']',
        getAttrs: (element) =>
          readImageClipboardPayload(element.getAttribute(IMAGE_CLIPBOARD_ATTRIBUTE)),
      },
      ...(this.parent?.() ?? []),
    ];
  },
  renderMarkdown(node, helpers, context) {
    return (
      String(node.attrs?.taskPrefix ?? '') +
      (node.attrs?.taskSource &&
      node.attrs.src === node.attrs.taskSourceUrl &&
      node.attrs.alt === node.attrs.taskSourceAlt &&
      node.attrs.title === node.attrs.taskSourceTitle
        ? String(node.attrs.taskSource)
        : (renderImage?.(node, helpers, context) ?? '')) +
      String(node.attrs?.taskSuffix ?? '') +
      String(node.attrs?.taskMetadata ?? '')
    );
  },
  renderHTML({ node, HTMLAttributes }) {
    const src = String(HTMLAttributes.src ?? '');
    const label = String(HTMLAttributes.alt || 'Attached image');
    // Clipboard HTML preserves the atomic image and proof fields without auto-loading a URL.
    return [
      'span',
      { [IMAGE_CLIPBOARD_ATTRIBUTE]: imageClipboardPayload(node.attrs) },
      /^https?:\/\//i.test(src)
        ? [
            'a',
            {
              href: src,
              target: '_blank',
              rel: 'noopener noreferrer',
              class: 'external-image-link',
            },
            label,
          ]
        : ['span', { class: 'external-image-link' }, label],
    ];
  },
}).configure({ inline: true });

/** The schema and Markdown rules shared by the description editor and its Markdown codec. */
export function descriptionExtensions(imageView: AnyExtension = SafeImage): AnyExtension[] {
  return [
    StarterKit.configure({
      paragraph: false,
      link: { openOnClick: false, autolink: false },
      underline: false,
    }),
    DescriptionParagraph,
    TaskList,
    TaskItem.configure({
      nested: true,
      HTMLAttributes: { 'data-type': 'taskItem' },
      a11y: { checkboxLabel: (node) => node.firstChild?.textContent || 'Task' },
    }),
    TableKit,
    imageView,
    PreservedMarkdownBlock,
    PreservedMarkdownInline,
  ];
}
