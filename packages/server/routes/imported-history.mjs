import { json } from '../http.mjs';
import { assert } from '../core/errors.mjs';
import { sha256 } from '../core/crypto.mjs';
import * as importedHistory from '../modules/imported-history/files.mjs';

async function importedFileContent({ path, run, store }) {
  const file = await run(true, (tx, a) =>
    importedHistory.getImportedFile(tx, a, path.split('/')[4]),
  );
  const result = await store().download(
    file.object_key,
    'application/octet-stream',
    file.filename ?? 'source-file.bin',
  );
  assert(
    result.bytes &&
      result.bytes.length === Number(file.bytes) &&
      sha256(result.bytes) === file.sha256,
    502,
    'IMPORTED_FILE_UNAVAILABLE',
    'Verified private file could not be read',
  );
  return new Response(result.bytes, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename ?? 'source-file.bin')}`,
      'content-security-policy': "sandbox; default-src 'none'",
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
    pattern: /^\/api\/v1\/imported-files\/[^/]+\/content$/,
    handle: importedFileContent,
  },
  { method: 'GET', pattern: /^\/api\/v1\/imported-source\/[^/]+\/[^/]+$/, handle: importedSource },
];
