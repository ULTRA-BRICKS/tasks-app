/** Private HTML clipboard data for a rich-description image; it grants no file access. */
const stringAttributes = [
  'src',
  'taskMetadata',
  'taskPrefix',
  'taskSuffix',
  'taskSource',
  'taskSourceUrl',
  'taskSourceAlt',
] as const;
const nullableAttributes = ['alt', 'title', 'taskSourceTitle', 'taskReference'] as const;
const attributeNames = [...stringAttributes, ...nullableAttributes];
export const IMAGE_CLIPBOARD_ATTRIBUTE = 'data-task-image-clipboard';

export function imageClipboardPayload(attributes: Record<string, unknown>) {
  return JSON.stringify({
    version: 1,
    attributes: Object.fromEntries([
      ...stringAttributes.map((name) => {
        const value = attributes[name];
        return [name, typeof value === 'string' ? value : ''];
      }),
      ...nullableAttributes.map((name) => {
        const value = attributes[name];
        return [name, typeof value === 'string' ? value : null];
      }),
    ]),
  });
}
export function readImageClipboardPayload(
  raw: string | null,
): Record<string, string | null> | false {
  if (!raw) return false;
  try {
    const payload: unknown = JSON.parse(raw);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const record = payload as Record<string, unknown>;
    if (record.version !== 1 || Object.keys(record).sort().join(',') !== 'attributes,version')
      return false;
    const attributes = record.attributes;
    if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return false;
    const values = attributes as Record<string, unknown>;
    if (
      Object.keys(values).length !== attributeNames.length ||
      stringAttributes.some((name) => typeof values[name] !== 'string') ||
      nullableAttributes.some((name) => values[name] !== null && typeof values[name] !== 'string')
    )
      return false;
    // Copy only the image schema's known attributes. No DOM attributes or handlers are accepted.
    return Object.fromEntries(attributeNames.map((name) => [name, values[name] as string | null]));
  } catch {
    return false;
  }
}
