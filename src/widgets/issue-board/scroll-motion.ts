/** A gesture chooses one axis once; reversing direction does not release that choice. */
export type ScrollAxis = 'x' | 'y';
// Exceed the long-press preview's 10px cancellation slop before moving even at an edge.
export const chooseScrollAxis = (x: number, y: number): ScrollAxis | null =>
  Math.hypot(x, y) < 12 ? null : Math.abs(x) > Math.abs(y) ? 'x' : 'y';
export const clampScroll = (value: number, max: number) => Math.max(0, Math.min(max, value));
/** Finite edge resistance, independent of how far the finger travels. */
export function rubberBand(distance: number, viewport: number) {
  const limit = Math.max(1, viewport * 0.35);
  return (distance * 0.45) / (1 + Math.abs(distance * 0.45) / limit);
}
/** One bounded frame of friction in range, or a damped spring outside it. Units: px and ms. */
export function advanceScroll(position: number, velocity: number, max: number, elapsed: number) {
  const dt = Math.min(32, Math.max(0, elapsed));
  const edge = clampScroll(position, max);
  if (position !== edge) velocity += (edge - position) * 0.00022 * dt;
  velocity *= Math.exp(-(position === edge ? 0.005 : 0.025) * dt);
  position += velocity * dt;
  if (Math.abs(velocity) < 0.02 && Math.abs(position - clampScroll(position, max)) < 0.5)
    return { position: clampScroll(position, max), velocity: 0, settled: true };
  return { position, velocity, settled: false };
}

export function wheelDeltas(input: { deltaX: number; deltaY: number; shiftKey: boolean }) {
  return input.shiftKey && !input.deltaX
    ? { x: input.deltaY, y: 0 }
    : { x: input.deltaX, y: input.deltaY };
}

export function wheelPosition(
  previous: number,
  delta: number,
  mode: number,
  max: number,
  viewport: number,
) {
  const distance = wheelDistance(delta, mode, viewport);
  const edge = clampScroll(previous, max);
  // Reversing a wheel at an edge starts scrolling immediately, without unwinding old ticks.
  const origin =
    previous !== edge && Math.sign(delta) === Math.sign(edge - previous) ? edge : previous;
  const pullLimit = viewport * 0.5;
  return Math.max(-pullLimit, Math.min(max + pullLimit, origin + distance));
}

export function wheelDistance(delta: number, mode: number, viewport: number) {
  const scale = mode === 1 ? 16 : mode === 2 ? viewport : 1;
  return delta * scale;
}
