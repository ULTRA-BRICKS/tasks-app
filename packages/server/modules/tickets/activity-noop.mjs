// Old update writers recorded requests even when their known values were unchanged.
// Keep those audit rows visible without treating them as completed changes.
function sameChange(key, value) {
  if (
    !value ||
    typeof value !== 'object' ||
    !Object.hasOwn(value, 'from') ||
    !Object.hasOwn(value, 'to')
  )
    return false;
  if (key !== 'label_ids') return value.from === value.to;
  if (!Array.isArray(value.from) || !Array.isArray(value.to)) return false;
  const before = new Set(value.from),
    after = new Set(value.to);
  return before.size === after.size && [...before].every((id) => after.has(id));
}
export function knownNativeNoop(action, raw, fields) {
  if (action !== 'updated') return false;
  let data;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return false;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return Object.entries(data).every(([key, value]) => fields.has(key) && sameChange(key, value));
}
