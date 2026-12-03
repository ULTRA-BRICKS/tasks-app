import { parseMarkdown } from '../../../generated/server-markdown.mjs';
import { isRasterImage, markdownImageOccurrences } from '../../../markdown/index.mjs';

// The catalog and task-specific image lookup must choose the same retained file for a URL.
export const IMPORTED_FILE_ORDER = 'r.completed_at,f.id';

/** issue comes from getIssue: both this task and these private files are authorized already.
 * The workspace-wide import catalog is deliberately not an automatic-image allowlist.
 */
export async function importedIssueImages(tx, actor, issue, comments) {
  comments ??= await tx.all('SELECT body FROM comments WHERE workspace_id=? AND issue_id=?', [
    actor.workspace_id,
    issue.id,
  ]);
  const urls = [
    ...new Set(
      [issue.description, ...comments.map((comment) => comment.body)].flatMap((text) =>
        markdownImageOccurrences(parseMarkdown(text ?? '')).map((image) => image.src),
      ),
    ),
  ];
  if (!urls.length) return [];
  const files = await tx.all(
    'SELECT f.id,f.source_url,f.mime,f.status FROM linear_import_files f ' +
      'JOIN linear_imports r ON r.id=f.import_id AND r.workspace_id=f.workspace_id ' +
      "WHERE f.workspace_id=? AND f.status<>'pending' AND r.status='completed' " +
      'AND f.source_url IN (' +
      urls.map(() => '?').join(',') +
      ') ORDER BY ' +
      IMPORTED_FILE_ORDER,
    [actor.workspace_id, ...urls],
  );
  const latest = new Map();
  for (const file of files) latest.set(file.source_url, file);
  return [...latest.values()]
    .filter((file) => file.status === 'ready' && isRasterImage(file.mime))
    .map(({ id, source_url, mime }) => ({ id, source_url, mime }));
}
