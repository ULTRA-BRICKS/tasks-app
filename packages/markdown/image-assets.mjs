const rasterTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const attachmentPath = /^\/api\/v1\/attachments\/([a-f0-9-]{36})\/content$/;

/** @param {unknown} mime */
export const isRasterImage = (mime) => typeof mime === 'string' && rasterTypes.has(mime);

/**
 * Only the configured application origin can identify a native attachment.
 * Ownership, readiness and authorization remain the caller's responsibility.
 * @param {string} source
 * @param {string} origin
 * @returns {string | undefined}
 */
export function attachmentImageId(source, origin) {
  try {
    const url = new URL(source, origin);
    if (url.origin !== origin || url.username || url.password || url.search || url.hash) return;
    return attachmentPath.exec(url.pathname)?.[1];
  } catch {
    return;
  }
}
