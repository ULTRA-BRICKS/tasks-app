import { useEffect, useRef } from 'react';
import {
  advanceScroll,
  chooseScrollAxis,
  clampScroll,
  rubberBand,
  wheelDeltas,
  wheelDistance,
  wheelPosition,
  type ScrollAxis,
} from './scroll-motion';

/** Native offsets retain keyboard, focus, drag auto-scroll and mobile chrome integration.
 * Only touch/wheel gestures are projected onto one axis. Springs never translate the headers in Y.
 */
export function useBoardScroll(dragging: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const mountedBoard = ref.current;
    const mountedScroller = mountedBoard?.closest<HTMLElement>('.issues-content');
    if (!mountedBoard || !mountedScroller || dragging) return;
    const board: HTMLDivElement = mountedBoard;
    const scroller: HTMLElement = mountedScroller;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0,
      wheelTimer = 0,
      wheelAt = 0;
    let wheelAxis: ScrollAxis | null = null;
    let wheelX = 0,
      wheelY = 0;
    let x = scroller.scrollLeft,
      y = scroller.scrollTop;
    let suppressClickUntil = 0;
    let gesture: {
      id: number;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      axis: ScrollAxis | null;
      last: number;
      at: number;
      velocity: number;
      selection: string;
      stoppedMotion: boolean;
    } | null = null;
    // offset dimensions exclude spring transforms. scrollWidth/Height can grow from translated
    // descendants, and would otherwise turn the temporary overshoot into a new scroll boundary.
    function maximum(axis: ScrollAxis) {
      if (axis === 'x') return Math.max(0, board.offsetWidth - scroller.clientWidth);
      const origin = scroller.getBoundingClientRect().top + scroller.clientTop - scroller.scrollTop;
      // Include error banners and pagination after the board, but exclude fixed drag overlays.
      const bottoms = Array.from(scroller.children)
        .filter((child) => {
          const position = getComputedStyle(child).position;
          return position !== 'fixed' && position !== 'absolute';
        })
        .map((child) => child.getBoundingClientRect().bottom - origin);
      return Math.max(0, Math.max(0, ...bottoms) - scroller.clientHeight);
    }
    const viewport = (axis: ScrollAxis) =>
      axis === 'x' ? scroller.clientWidth : scroller.clientHeight;
    function paint(axis: ScrollAxis) {
      const position = axis === 'x' ? x : y;
      const clamped = clampScroll(position, maximum(axis));
      if (axis === 'x') scroller.scrollLeft = clamped;
      else scroller.scrollTop = clamped;
      board.style.setProperty(
        `--board-pull-${axis}`,
        `${rubberBand(clamped - position, viewport(axis))}px`,
      );
    }
    function stop() {
      cancelAnimationFrame(frame);
      clearTimeout(wheelTimer);
      frame = wheelTimer = 0;
      board.style.removeProperty('--board-pull-x');
      board.style.removeProperty('--board-pull-y');
      x = clampScroll(scroller.scrollLeft, maximum('x'));
      y = clampScroll(scroller.scrollTop, maximum('y'));
      wheelAxis = null;
      wheelAt = wheelX = wheelY = 0;
    }
    function settle(axis: ScrollAxis, velocity: number) {
      cancelAnimationFrame(frame);
      frame = 0;
      let at = performance.now();
      if (reducedMotion.matches) {
        if (axis === 'x') x = clampScroll(x, maximum(axis));
        else y = clampScroll(y, maximum(axis));
        paint(axis);
        return;
      }
      const tick = (now: number) => {
        const next = advanceScroll(axis === 'x' ? x : y, velocity, maximum(axis), now - at);
        at = now;
        velocity = next.velocity;
        if (axis === 'x') x = next.position;
        else y = next.position;
        paint(axis);
        frame = next.settled ? 0 : requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    }
    function start(event: TouchEvent) {
      const stoppedMotion = frame !== 0;
      stop();
      gesture = null;
      suppressClickUntil = 0;
      const target = event.target;
      if (
        event.touches.length !== 1 ||
        !(target instanceof Element) ||
        target.closest('.drag-handle, input, textarea, select, [contenteditable="true"]')
      )
        return;
      const touch = event.touches[0];
      gesture = {
        id: touch.identifier,
        startX: touch.clientX,
        startY: touch.clientY,
        originX: x,
        originY: y,
        axis: null,
        last: 0,
        at: performance.now(),
        velocity: 0,
        selection: window.getSelection()?.toString() ?? '',
        stoppedMotion,
      };
    }
    function move(event: TouchEvent) {
      if (!gesture) return;
      // The hold-preview's capture listener owns press–slide–release after its hold fires.
      // A second finger belongs to native pinch zoom, not to this one-finger scroll controller.
      if (
        event.defaultPrevented ||
        event.touches.length !== 1 ||
        ((window.getSelection()?.toString() ?? '') !== gesture.selection &&
          Boolean(window.getSelection()?.toString()))
      ) {
        gesture = null;
        stop();
        return;
      }
      const touch = event.touches[0];
      if (touch.identifier !== gesture.id) return;
      const dx = touch.clientX - gesture.startX,
        dy = touch.clientY - gesture.startY;
      gesture.axis ??= chooseScrollAxis(dx, dy);
      if (!gesture.axis) return;
      if (!event.cancelable) {
        gesture = null;
        stop();
        return;
      }
      event.preventDefault();
      const axis = gesture.axis;
      const distance = axis === 'x' ? -dx : -dy;
      const now = performance.now(),
        elapsed = now - gesture.at;
      if (elapsed > 0)
        gesture.velocity = Math.max(-3, Math.min(3, (distance - gesture.last) / elapsed));
      gesture.last = distance;
      gesture.at = now;
      if (axis === 'x') x = gesture.originX + distance;
      else y = gesture.originY + distance;
      paint(axis);
    }
    function end(event: TouchEvent) {
      if (!gesture) return;
      if (event.touches.length) {
        gesture = null;
        stop();
        return;
      }
      const { axis, velocity, at, stoppedMotion } = gesture;
      gesture = null;
      if (axis || stoppedMotion) suppressClickUntil = performance.now() + 500;
      if (!axis) return;
      // A paused finger releases without a stale fling. Cancellation only restores the edge.
      settle(axis, event.type === 'touchcancel' || performance.now() - at > 80 ? 0 : velocity);
    }
    function click(event: MouseEvent) {
      if (event.detail && performance.now() < suppressClickUntil) {
        suppressClickUntil = 0;
        event.preventDefault();
        event.stopPropagation();
      }
    }
    function wheel(event: WheelEvent) {
      if (event.ctrlKey || event.defaultPrevented) return; // Native trackpad/browser zoom.
      if (!event.cancelable) {
        interrupt();
        return;
      }
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('input, textarea, select, [contenteditable="true"]')
      )
        return;
      const { x: dx, y: dy } = wheelDeltas(event);
      // A trailing empty wheel event must not cancel the pending edge return.
      if (!dx && !dy) return;
      const now = performance.now();
      if (now - wheelAt > 160) stop();
      else {
        cancelAnimationFrame(frame);
        clearTimeout(wheelTimer);
        frame = 0;
      }
      wheelAt = now;
      gesture = null;
      event.preventDefault();
      wheelX += wheelDistance(dx, event.deltaMode, viewport('x'));
      wheelY += wheelDistance(dy, event.deltaMode, viewport('y'));
      wheelAxis ??= chooseScrollAxis(wheelX, wheelY);
      wheelTimer = window.setTimeout(finishWheel, 160);
      if (wheelAxis) applyWheel(wheelAxis);
    }
    function applyWheel(axis: ScrollAxis) {
      const next = wheelPosition(
        axis === 'x' ? x : y,
        axis === 'x' ? wheelX : wheelY,
        0,
        maximum(axis),
        viewport(axis),
      );
      wheelX = wheelY = 0;
      if (axis === 'x') x = next;
      else y = next;
      paint(axis);
    }
    function finishWheel() {
      wheelTimer = 0;
      let axis = wheelAxis;
      if (!axis && (wheelX || wheelY)) {
        axis = Math.abs(wheelX) > Math.abs(wheelY) ? 'x' : 'y';
        applyWheel(axis);
      }
      wheelAt = wheelX = wheelY = 0;
      wheelAxis = null;
      // Trackpads already send momentum events; adding a second fling would double it.
      if (axis) settle(axis, 0);
    }
    function interrupt() {
      gesture = null;
      stop();
    }
    function visibility() {
      if (document.hidden) interrupt();
    }
    scroller.setAttribute('data-board-scroll', '');
    scroller.addEventListener('touchstart', start, { passive: true });
    scroller.addEventListener('touchmove', move, { passive: false });
    scroller.addEventListener('touchend', end);
    scroller.addEventListener('touchcancel', end);
    scroller.addEventListener('click', click, true);
    scroller.addEventListener('wheel', wheel, { passive: false });
    scroller.addEventListener('keydown', interrupt);
    scroller.addEventListener('mousedown', interrupt);
    window.addEventListener('blur', interrupt);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      interrupt();
      scroller.removeAttribute('data-board-scroll');
      scroller.removeEventListener('touchstart', start);
      scroller.removeEventListener('touchmove', move);
      scroller.removeEventListener('touchend', end);
      scroller.removeEventListener('touchcancel', end);
      scroller.removeEventListener('click', click, true);
      scroller.removeEventListener('wheel', wheel);
      scroller.removeEventListener('keydown', interrupt);
      scroller.removeEventListener('mousedown', interrupt);
      window.removeEventListener('blur', interrupt);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [dragging]);
  return ref;
}
