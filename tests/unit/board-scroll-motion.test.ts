import { describe, expect, test } from 'bun:test';
import {
  advanceScroll,
  chooseScrollAxis,
  rubberBand,
  wheelDeltas,
  wheelPosition,
} from '../../src/widgets/issue-board/scroll-motion';

describe('board gesture motion', () => {
  test('small uncertain movement stays a tap; clear intent chooses the dominant axis', () => {
    expect(chooseScrollAxis(3, 4)).toBeNull();
    expect(chooseScrollAxis(10, 0)).toBeNull();
    expect(chooseScrollAxis(-20, 8)).toBe('x');
    expect(chooseScrollAxis(8, -20)).toBe('y');
  });
  test('edge resistance is symmetric, bounded, and grows more slowly than the pull', () => {
    expect(rubberBand(100, 300)).toBeGreaterThan(0);
    expect(rubberBand(-100, 300)).toBe(-rubberBand(100, 300));
    expect(rubberBand(100, 300)).toBeLessThan(45);
    expect(rubberBand(100000, 300)).toBeLessThan(105);
  });
  for (const [start, speed, max] of [
    [-250, -2, 900],
    [1200, 3, 900],
    [200, 2, 900],
    [-80, 0, 0],
  ]) {
    test(`motion settles inside the real boundary from ${start}`, () => {
      let state = { position: start, velocity: speed, settled: false };
      for (let i = 0; i < 500 && !state.settled; i++)
        state = advanceScroll(state.position, state.velocity, max, 16);
      expect(state.settled).toBe(true);
      expect(state.position).toBeGreaterThanOrEqual(0);
      expect(state.position).toBeLessThanOrEqual(max);
      expect(state.velocity).toBe(0);
    });
  }
  test('wheel units and shift gestures preserve their native meaning', () => {
    expect(wheelDeltas({ deltaX: 0, deltaY: 50, shiftKey: true })).toEqual({ x: 50, y: 0 });
    expect(wheelDeltas({ deltaX: 20, deltaY: 1, shiftKey: true })).toEqual({ x: 20, y: 1 });
    expect(wheelPosition(100, 2, 1, 1000, 400)).toBe(132);
    expect(wheelPosition(100, 1, 2, 1000, 400)).toBe(500);
  });
  test('wheel overshoot stays bounded and reversal immediately returns to the content', () => {
    expect(wheelPosition(-200, -1000, 0, 1000, 400)).toBe(-200);
    expect(wheelPosition(-200, 30, 0, 1000, 400)).toBe(30);
    expect(wheelPosition(1200, -30, 0, 1000, 400)).toBe(970);
  });
  test('a suspended frame cannot create an unbounded jump', () => {
    expect(advanceScroll(100, 2, 1000, 10000)).toEqual(advanceScroll(100, 2, 1000, 32));
  });
  test('a viewport resize during momentum converges to the new boundary', () => {
    let state = { position: 800, velocity: 2, settled: false };
    for (let i = 0; i < 500 && !state.settled; i++)
      state = advanceScroll(state.position, state.velocity, i < 3 ? 1000 : 500, 16);
    expect(state.settled).toBe(true);
    expect(state.position).toBeLessThanOrEqual(500);
  });
});
