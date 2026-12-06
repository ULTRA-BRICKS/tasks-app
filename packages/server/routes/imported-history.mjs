import { readRetainedFile } from '../modules/attachments/retained-file.mjs';
import { json } from '../http.mjs';
import { missing } from '../core/errors.mjs';
import { getIssue } from '../modules/tickets/service.mjs';
import { importedIssueImages } from '../modules/imported-history/image-files.mjs';
import { inspectFile } from '../modules/attachments/service.mjs';
import * as importedHistory from '../modules/imported-history/files.mjs';

async function importedFileContent({ path, run, store }) {
  const file = await run(true, (tx, a) =>
    importedHistory.getImportedFile(tx, a, path.split('/')[4]),
  );
  const bytes = await readRetainedFile(file, store());
  return new Response(bytes, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename ?? 'source-file.bin')}`,
      'content-security-policy': "sandbox; default-src 'none'",
    },
  });
}
async function importedIssueImage({ path, run, store }) {
  const [, , , , issueId, , fileId] = path.split('/');
  const file = await run(true, async (tx, actor) => {
    const issue = await getIssue(tx, actor, issueId);
    const images = await importedIssueImages(tx, actor, issue);
    if (!images.some((image) => image.id === fileId)) throw missing('Task image');
    return importedHistory.getImportedFile(tx, actor, fileId);
  });
  const bytes = await readRetainedFile(file, store());
  inspectFile(bytes, file.mime);
  return new Response(bytes, {
    headers: {
      'content-type': file.mime,
      'content-disposition': 'inline',
      'content-security-policy': "sandbox; default-src 'none'",
      'cache-control': 'private, no-store',
    },
  });
}
async function importedSource({ path, run }) {
  return json(
    await run(true, (tx, a) =>
      importedHistory.sourceRecord(tx, a, path.split('/')[4], path.split('/')[5]),
    ),
  );
}

export const importedHistoryRoutes = [
  {
    method: 'GET',
    pattern: /^\/api\/v1\/issues\/[^/]+\/imported-files\/[^/]+\/image$/,
    handle: importedIssueImage,
  },
  {
    method: 'GET',
    pattern: /^\/api\/v1\/imported-files\/[^/]+\/content$/,
    handle: importedFileContent,
  },
  { method: 'GET', pattern: /^\/api\/v1\/imported-source\/[^/]+\/[^/]+$/, handle: importedSource },
];
