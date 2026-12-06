// Identifier helpers for records imported from the previous tracker before it was retired.
// Imported rows are read-only history: nothing writes them any more, but their target UUIDs were
// derived with the namespace below and are stored, so it must never change.
import { createHash } from 'node:crypto';
export const uuid = (value) =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonical(value[k]))
        .join(',') +
      '}'
    );
  const result = JSON.stringify(value);
  if (result === undefined || (typeof value === 'number' && !Number.isFinite(value)))
    throw new Error('Non-JSON source value');
  return result;
}
export function targetId(workspace, source, collection, id) {
  const hex = createHash('sha256')
    .update(canonical(['tasks-linear-v1', workspace, source, collection, id]))
    .digest('hex');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-5' +
    hex.slice(13, 16) +
    '-a' +
    hex.slice(17, 20) +
    '-' +
    hex.slice(20, 32)
  );
}
