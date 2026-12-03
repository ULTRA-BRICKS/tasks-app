import type { ComponentProps } from 'react';
import { ImportedFileLinks } from './imported-files';
import { useImportedFileCatalog, fileHref } from './imported-file-catalog';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { TaskImageGallery, TaskImage } from './task-images';
import { markdownImageGalleries } from './markdown-images';

type MarkdownNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownNode[];
};
// GFM produces disabled checkbox inputs without labels. Give them the actual
// task text, excluding nested tasks, without enabling raw HTML or adding a form.
function labelMarkdownTasks() {
  return (root: MarkdownNode) => {
    const taskNodes = (node: MarkdownNode): MarkdownNode[] =>
      ['ul', 'ol'].includes(node.tagName ?? '')
        ? []
        : [node, ...(node.children ?? []).flatMap(taskNodes)];
    const visit = (node: MarkdownNode) => {
      if (node.tagName === 'li') {
        const nodes = taskNodes(node);
        const label = nodes
          .filter((n) => n.type === 'text')
          .map((n) => n.value ?? '')
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        for (const input of nodes.filter(
          (n) => n.tagName === 'input' && n.properties?.type === 'checkbox',
        )) {
          input.properties = { ...input.properties, ariaLabel: label || 'Task' };
        }
      }
      node.children?.forEach(visit);
    };
    visit(root);
  };
}

function markdownSource(node: ExtraProps['node'], fallback: string) {
  const source = node?.properties?.['data-task-source'];
  return typeof source === 'string' ? source : fallback;
}
function MarkdownLink({ href, children, node }: ComponentProps<'a'> & ExtraProps) {
  const found = useImportedFileCatalog().get(markdownSource(node, href ?? ''));
  return (
    <a
      href={found?.status === 'ready' ? fileHref(found) : href}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  );
}
function MarkdownImage({ alt, src, node }: ComponentProps<'img'> & ExtraProps) {
  return (
    <TaskImage
      src={markdownSource(node, typeof src === 'string' ? src : '')}
      alt={alt}
      imageKey={'markdown:' + node?.position?.start.offset}
    />
  );
}
function MarkdownTable({ children }: ComponentProps<'table'>) {
  // Wide tables scroll within the document instead of widening the page.
  return (
    <div className="tableWrapper">
      <table>{children}</table>
    </div>
  );
}
// Component identity must survive parent updates and gallery mount reports.
const components: Components = { a: MarkdownLink, img: MarkdownImage, table: MarkdownTable };

export function Markdown({
  children,
  onDisplayedAttachments,
}: {
  children: string;
  onDisplayedAttachments?: (ids: string[]) => void;
}) {
  return (
    <TaskImageGallery text={children} onDisplayedAttachments={onDisplayedAttachments}>
      <div className="markdown">
        <ReactMarkdown
          remarkPlugins={[remarkGfm, markdownImageGalleries]}
          rehypePlugins={[labelMarkdownTasks]}
          skipHtml
          components={components}
        >
          {children}
        </ReactMarkdown>
        <ImportedFileLinks text={children} />
      </div>
    </TaskImageGallery>
  );
}
