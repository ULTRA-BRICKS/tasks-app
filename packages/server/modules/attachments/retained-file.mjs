import { AppError, assert } from '../../core/errors.mjs';
import { sha256 } from '../../core/crypto.mjs';

function available(condition) {
  assert(condition, 502, 'IMPORTED_FILE_UNAVAILABLE', 'Verified private file could not be read');
}

/** Consume an SDK stream under the authorized record's size, never a redirect/source URL. */
export async function readPrivateObjectBody(body, maxBytes, contentLength) {
  const parts = [];
  let total = 0;
  try {
    available(Number.isSafeInteger(maxBytes) && maxBytes > 0);
    available(
      contentLength === undefined ||
        (Number.isSafeInteger(contentLength) && contentLength >= 0 && contentLength <= maxBytes),
    );
    available(body && typeof body[Symbol.asyncIterator] === 'function');
    for await (const part of body) {
      available(part instanceof Uint8Array && part.byteLength <= maxBytes - total);
      if (part.byteLength) {
        total += part.byteLength;
        parts.push(part);
      }
    }
    return Buffer.concat(parts, total);
  } finally {
    // A failed/oversized GetObject must release its socket too.
    if (typeof body?.destroy === 'function') body.destroy();
    else if (typeof body?.cancel === 'function' && !body.locked) {
      try {
        await body.cancel();
      } catch {
        /* Preserve the original read/validation error. */
      }
    }
  }
}

/** Caller authorizes this object and metadata before starting private storage I/O. */
export async function readRetainedFile(file, storage) {
  const size = Number(file.bytes);
  available(Number.isSafeInteger(size) && size > 0);
  let bytes;
  try {
    bytes =
      typeof storage.readBytes === 'function'
        ? await storage.readBytes(file.object_key, { maxBytes: size })
        : (
            await storage.download(
              file.object_key,
              'application/octet-stream',
              file.filename ?? 'source-file.bin',
            )
          )?.bytes;
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Only the provider I/O boundary is normalized; authorization/configuration stay typed.
    available(false);
  }
  available(
    bytes instanceof Uint8Array && bytes.byteLength === size && sha256(bytes) === file.sha256,
  );
  return bytes;
}
