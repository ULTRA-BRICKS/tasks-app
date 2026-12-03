interface ProofImage {
  id: string;
  slideId: string;
  criterionProof?: boolean;
  descriptive?: boolean;
}

/** A native criterion may reuse a real mounted picture in its own document. */
export function reusedProofImages<T extends ProofImage>(
  images: readonly T[],
  mounted: ReadonlySet<string>,
  failed?: ReadonlySet<string>,
): ReadonlyMap<string, T> {
  const descriptive = new Map<string, T>();
  for (const image of images) {
    if (
      mounted.has(image.slideId) &&
      !failed?.has(image.slideId) &&
      image.descriptive &&
      !image.criterionProof &&
      !descriptive.has(image.id)
    )
      descriptive.set(image.id, image);
  }
  const reused = new Map<string, T>();
  for (const image of images) {
    const target = descriptive.get(image.id);
    if (image.criterionProof && target) reused.set(image.slideId, target);
  }
  return reused;
}
