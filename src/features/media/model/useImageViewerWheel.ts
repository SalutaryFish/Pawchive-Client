import { useEffect, useRef, type RefObject } from "react";
import { MIN_ZOOM, type ImageViewerTransform } from "./useImageViewerTransform";

export function normalizeWheelDelta(delta: number, mode: number): number {
  if (mode === 1) return delta * 16;
  if (mode === 2) return delta * 400;
  return delta;
}

export function wheelZoomFactor(deltaY: number): number {
  return Math.exp(-deltaY * 0.0015);
}

/** Horizontal trackpad travel that changes image at fit size. */
export const WHEEL_SWIPE_DISTANCE = 90;
/** Quiet time that ends one trackpad swipe, including its inertia. */
const WHEEL_SWIPE_IDLE_MS = 220;

/**
 * Track a horizontal two-finger trackpad swipe. Returns 1 for next, -1 for
 * previous and 0 while the swipe is still building up or has already fired.
 * One swipe, including its inertia tail, changes image at most once.
 */
export function createWheelSwipe() {
  let total = 0;
  let fired = false;
  let lastAt = -Infinity;
  return {
    /** True while a swipe that already changed image is still coasting. */
    get active() {
      return fired;
    },
    push(dx: number, now: number): -1 | 0 | 1 {
      if (now - lastAt > WHEEL_SWIPE_IDLE_MS) {
        total = 0;
        fired = false;
      }
      lastAt = now;
      if (fired) return 0;
      total += dx;
      if (Math.abs(total) < WHEEL_SWIPE_DISTANCE) return 0;
      fired = true;
      return total > 0 ? 1 : -1;
    },
    touch(now: number) {
      if (now - lastAt > WHEEL_SWIPE_IDLE_MS) fired = false;
      if (fired) lastAt = now;
    },
  };
}

/**
 * Desktop wheel and trackpad support for the image viewer. Ctrl/Cmd + wheel
 * and trackpad pinch zoom around the pointer. A plain wheel zooms in at fit
 * size and pans once the image is zoomed. A horizontal two-finger swipe at
 * fit size changes image.
 */
export function useImageViewerWheel({
  rootRef,
  transform,
  onNext,
  onPrevious,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  transform: ImageViewerTransform;
  onNext: () => void;
  onPrevious: () => void;
}) {
  const navigation = useRef({ onNext, onPrevious });
  navigation.current = { onNext, onPrevious };
  const { get, set, zoomAt } = transform;

  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const swipe = createWheelSwipe();

    const onWheel = (event: WheelEvent) => {
      const dx = normalizeWheelDelta(event.deltaX, event.deltaMode);
      const dy = normalizeWheelDelta(event.deltaY, event.deltaMode);
      if (dx === 0 && dy === 0) return;
      event.preventDefault();

      const currentZoom = get().zoom;
      const zoomGesture = event.ctrlKey || event.metaKey;
      if (zoomGesture) {
        const rect = node.getBoundingClientRect();
        zoomAt(currentZoom * wheelZoomFactor(dy), {
          x: event.clientX - rect.left - rect.width / 2,
          y: event.clientY - rect.top - rect.height / 2,
        });
        return;
      }

      if (currentZoom <= MIN_ZOOM) {
        const now = performance.now();
        if (Math.abs(dx) > Math.abs(dy)) {
          const direction = swipe.push(dx, now);
          if (direction > 0) navigation.current.onNext();
          else if (direction < 0) navigation.current.onPrevious();
          return;
        }
        // Inertia from a swipe that already changed image must not turn
        // into a zoom on the next picture.
        swipe.touch(now);
        if (swipe.active) return;
        // A wheel or two-finger scroll up starts zooming; scrolling down at
        // fit size does not zoom below the fit.
        if (dy < 0) zoomAt(currentZoom * wheelZoomFactor(dy));
        return;
      }

      set((current) => ({
        zoom: current.zoom,
        x: current.x - dx,
        y: current.y - dy,
      }));
    };

    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [get, rootRef, set, zoomAt]);
}
