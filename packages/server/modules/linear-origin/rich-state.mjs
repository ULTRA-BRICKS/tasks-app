import { createHash } from 'node:crypto';

function encodedMarks(value) {
  try {
    const marks = JSON.parse(value);
    if (Array.isArray(marks) && marks.every((mark) => mark && typeof mark.type === 'string'))
      return JSON.stringify(
        normalize(
          marks.filter((mark) => mark.type !== 'attribution'),
          true,
        ),
      );
  } catch {
    /* Non-mark business strings retain exact comparison. */
  }
  return value;
}
function mergedContent(content) {
  const result = [];
  const withoutText = (node) =>
    Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'text'));
  for (const node of content) {
    const previous = result.at(-1);
    const merge =
      previous?.type === 'text' &&
      node.type === 'text' &&
      JSON.stringify(withoutText(previous)) === JSON.stringify(withoutText(node));
    if (merge) previous.text += node.text;
    else result.push(node);
  }
  return result;
}
function semanticAttributes(result) {
  if (result.marks) {
    result.marks = result.marks.filter((mark) => mark.type !== 'attribution');
    if (!result.marks.length) delete result.marks;
  }
  if (typeof result.___marks === 'string') result.___marks = encodedMarks(result.___marks);
  if (result.content) result.content = mergedContent(result.content);
  return result;
}
export function normalize(value, semantic = false) {
  if (Array.isArray(value)) return value.map((child) => normalize(child, semantic));
  if (!value || typeof value !== 'object') return value;
  const result = Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => !semantic || key !== 'contentAttribution')
      .map((key) => [key, normalize(value[key], semantic)]),
  );
  return semantic ? semanticAttributes(result) : result;
}
export const stable = (value) => JSON.stringify(normalize(value));
export const hash = (value) => createHash('sha256').update(stable(value)).digest('hex');
export function images(node, result = []) {
  if (node?.type === 'image') result.push(node);
  for (const child of node?.content ?? []) images(child, result);
  return result;
}
