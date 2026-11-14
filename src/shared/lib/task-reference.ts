const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
/** Receives one already-decoded router segment; never decode again or accept a path as an ID. */
export function taskReference(segment: string): string | null {
  if (segment.length > 2048 || /[/?#]/.test(segment)) return null;
  for (let i = 0; i < segment.length; i++) {
    const charCode = segment.charCodeAt(i);
    if (charCode < 32 || charCode === 127) return null;
  }
  if (UUID.test(segment)) return segment.toLowerCase();
  const match = /^([a-z][a-z0-9]{1,9}-[1-9][0-9]{0,14})(?:-[^/?#]+)?$/i.exec(segment);
  return match ? match[1].toUpperCase() : null;
}
/** A code from /tasks/pre-canonical/<CODE>; UUIDs are never renumbered, so only codes qualify. */
export function preCanonicalCode(segment: string): string | null {
  const reference = taskReference(segment);
  return reference && !UUID.test(reference) ? reference : null;
}

const SOURCE_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

/** Source links accept two exact, already-decoded UUID segments, never task codes or slugs. */
export function sourceTaskReference(organizationId: string, sourceId: string) {
  if (
    organizationId.length !== 36 ||
    sourceId.length !== 36 ||
    !SOURCE_UUID.test(organizationId) ||
    !SOURCE_UUID.test(sourceId)
  )
    return null;
  return { organizationId: organizationId.toLowerCase(), sourceId: sourceId.toLowerCase() };
}
