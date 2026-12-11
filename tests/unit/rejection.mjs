/** Await the operation itself: Bun matchers may be typed as void even for a promise. */
export async function rejection(promise) {
  const result = await promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  if (result.ok) throw new Error('Expected the operation to reject');
  return result.error;
}
