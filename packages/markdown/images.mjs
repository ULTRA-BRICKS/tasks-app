/**
 * CommonMark image identity shared by browser presentation and current-task file authorization.
 * @typedef {{type:string,url?:string,title?:string|null,alt?:string|null,identifier?:string,children?:ImageSyntax[],position?:{start?:{offset?:number}}}} ImageSyntax
 */
/** @param {ImageSyntax} node @param {(node: ImageSyntax) => void} visit */
function walk(node, visit) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}
/** CommonMark uses the first definition for a normalized reference identifier.
 * @param {ImageSyntax} root
 */
export function imageDefinitions(root) {
  /** @type {Map<string, ImageSyntax>} */
  const definitions = new Map();
  walk(root, (node) => {
    if (
      node.type === 'definition' &&
      node.identifier &&
      typeof node.url === 'string' &&
      !definitions.has(node.identifier)
    )
      definitions.set(node.identifier, node);
  });
  return definitions;
}
/** @param {ImageSyntax} image @param {Map<string, ImageSyntax>} definitions */
export function imageSource(image, definitions) {
  return image.type === 'image'
    ? image.url
    : image.type === 'imageReference' && image.identifier
      ? definitions.get(image.identifier)?.url
      : undefined;
}
/** Each Markdown image occurrence has its own source identity, even for identical images.
 * @param {ImageSyntax} root
 */
export function markdownImageOccurrences(root) {
  const definitions = imageDefinitions(root);
  /** @type {{key:string,src:string,alt:string}[]} */
  const images = [];
  walk(root, (node) => {
    const src = imageSource(node, definitions);
    if (src)
      images.push({
        key: 'markdown:' + (node.position?.start?.offset ?? 'image-' + images.length),
        src,
        alt: node.alt ?? '',
      });
  });
  return images;
}
