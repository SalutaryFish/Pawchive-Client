import { useCallback, useRef, type RefObject } from "react";
import {
  clampZoom,
  MIN_ZOOM,
  type ImageViewerTransform,
} from "./useImageViewerTransform";

/** Distance a swipe must travel to change image. */
export const SWIPE_DISTANCE = 60;
/** A short, fast flick changes image with less travel. */
const FLICK_DISTANCE = 30;
const FLICK_MS = 250;
/** Movement before a drag decides between horizontal swipe and vertical. */
const AXIS_LOCK = 8;

type Point = { x: number; y: number };

type DragStart = {
  x: number;
  y: number;
  panX: number;
  panY: number;
  time: number;
  axis: "x" | "y" | null;
};

type PinchStart = {
  distance: number;
  zoom: number;
  panX: number;
  panY: number;
  center: Point;
};

/**
 * Decide whether a finished drag at fit size changes image.
 * Returns 1 for next, -1 for previous and 0 to stay.
 */
export function swipeDirection(dx: number, dy: number, elapsedMs: number): -1 | 0 | 1 {
  const distance = Math.abs(dx);
  if (distance <= Math.abs(dy)) return 0;
  const flick = elapsedMs <= FLICK_MS && distance >= FLICK_DISTANCE;
  if (distance < SWIPE_DISTANCE && !flick) return 0;
  return dx < 0 ? 1 : -1;
}

/**
 * Touch and mouse gestures for the image viewer: pinch zoom around the
 * fingers, drag to pan while zoomed, and swipe or mouse-drag between images
 * at fit size with the image following the pointer. Tap suppression prevents
 * the click that follows a drag or pinch from toggling the controls.
 */
export function useImageViewerGestures({
  viewRef,
  transform,
  onNext,
  onPrevious,
  onToggleControls,
}: {
  viewRef: RefObject<HTMLElement | null>;
  transform: ImageViewerTransform;
  onNext: () => void;
  onPrevious: () => void;
  onToggleControls: () => void;
}) {
  const drag = useRef<DragStart | null>(null);
  const pinch = useRef<PinchStart | null>(null);
  const mouseId = useRef<number | null>(null);
  const suppressTap = useRef(false);
  const { get, set, setSwipe, snapBack } = transform;

  const suppressNextTap = useCallback(() => {
    if (suppressTap.current) return;
    suppressTap.current = true;
    window.setTimeout(() => {
      suppressTap.current = false;
    }, 350);
  }, []);

  const relativeToView = useCallback(
    (x: number, y: number): Point => {
      const view = viewRef.current;
      if (!view) return { x: 0, y: 0 };
      const rect = view.getBoundingClientRect();
      return {
        x: x - rect.left - rect.width / 2,
        y: y - rect.top - rect.height / 2,
      };
    },
    [viewRef],
  );

  const beginDrag = useCallback(
    (x: number, y: number) => {
      const current = get();
      drag.current = {
        x,
        y,
        panX: current.x,
        panY: current.y,
        time: performance.now(),
        axis: null,
      };
    },
    [get],
  );

  const moveDrag = useCallback(
    (x: number, y: number) => {
      const start = drag.current;
      if (!start) return;
      const dx = x - start.x;
      const dy = y - start.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) suppressNextTap();
      if (get().zoom > MIN_ZOOM) {
        set((current) => ({
          zoom: current.zoom,
          x: start.panX + dx,
          y: start.panY + dy,
        }));
        return;
      }
      if (start.axis === null) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < AXIS_LOCK) return;
        start.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      }
      if (start.axis === "x") setSwipe(dx);
    },
    [get, set, setSwipe, suppressNextTap],
  );

  const endDrag = useCallback(
    (x: number, y: number) => {
      const start = drag.current;
      drag.current = null;
      if (!start || start.axis !== "x" || get().zoom > MIN_ZOOM) {
        snapBack();
        return;
      }
      const direction = swipeDirection(
        x - start.x,
        y - start.y,
        performance.now() - start.time,
      );
      if (direction === 0) {
        snapBack();
        return;
      }
      suppressNextTap();
      // The next image replaces this one; dropping the offset without an
      // animation avoids a slide back before the new image appears.
      setSwipe(0);
      if (direction > 0) onNext();
      else onPrevious();
    },
    [get, onNext, onPrevious, setSwipe, snapBack, suppressNextTap],
  );

  const cancelDrag = useCallback(() => {
    drag.current = null;
    snapBack();
  }, [snapBack]);

  const onRootClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement | null)?.closest("button")) return;
      if (suppressTap.current) {
        suppressTap.current = false;
        return;
      }
      onToggleControls();
    },
    [onToggleControls],
  );

  const onTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      suppressTap.current = false;
      if (event.touches.length === 2) {
        const first = event.touches[0];
        const second = event.touches[1];
        const current = get();
        pinch.current = {
          distance: Math.hypot(
            first.clientX - second.clientX,
            first.clientY - second.clientY,
          ),
          zoom: current.zoom,
          panX: current.x,
          panY: current.y,
          center: relativeToView(
            (first.clientX + second.clientX) / 2,
            (first.clientY + second.clientY) / 2,
          ),
        };
        if (drag.current) cancelDrag();
        return;
      }
      pinch.current = null;
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      beginDrag(touch.clientX, touch.clientY);
    },
    [beginDrag, cancelDrag, get, relativeToView],
  );

  const onTouchMove = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      const start = pinch.current;
      if (event.touches.length === 2 && start) {
        const first = event.touches[0];
        const second = event.touches[1];
        const distance = Math.hypot(
          first.clientX - second.clientX,
          first.clientY - second.clientY,
        );
        if (start.distance <= 0) return;
        const nextZoom = clampZoom(start.zoom * (distance / start.distance));
        const center = relativeToView(
          (first.clientX + second.clientX) / 2,
          (first.clientY + second.clientY) / 2,
        );
        // Keep the point under the fingers under the fingers, and let the
        // pinch midpoint pan the image as it moves.
        const ratio = nextZoom / start.zoom;
        set({
          zoom: nextZoom,
          x: center.x - (start.center.x - start.panX) * ratio,
          y: center.y - (start.center.y - start.panY) * ratio,
        });
        suppressNextTap();
        return;
      }
      if (event.touches.length === 1) {
        const touch = event.touches[0];
        moveDrag(touch.clientX, touch.clientY);
      }
    },
    [moveDrag, relativeToView, set, suppressNextTap],
  );

  const onTouchEnd = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      if (pinch.current && event.touches.length < 2) {
        pinch.current = null;
        drag.current = null;
        suppressNextTap();
        // Lifting one finger of a pinch continues as a pan from where the
        // remaining finger is.
        const remaining = event.touches[0];
        if (remaining && get().zoom > MIN_ZOOM) {
          beginDrag(remaining.clientX, remaining.clientY);
        }
        return;
      }
      const touch = event.changedTouches[0];
      if (!touch) {
        cancelDrag();
        return;
      }
      endDrag(touch.clientX, touch.clientY);
    },
    [beginDrag, cancelDrag, endDrag, get, suppressNextTap],
  );

  const onTouchCancel = useCallback(() => {
    pinch.current = null;
    suppressTap.current = false;
    cancelDrag();
  }, [cancelDrag]);

  // Mouse drag. Touch input is handled by the touch events above so pinch
  // keeps working; pen and touch pointers are ignored here.
  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      if ((event.target as HTMLElement | null)?.closest("button")) return;
      mouseId.current = event.pointerId;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      beginDrag(event.clientX, event.clientY);
    },
    [beginDrag],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerId !== mouseId.current) return;
      moveDrag(event.clientX, event.clientY);
    },
    [moveDrag],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerId !== mouseId.current) return;
      mouseId.current = null;
      endDrag(event.clientX, event.clientY);
    },
    [endDrag],
  );

  const onPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerId !== mouseId.current) return;
      mouseId.current = null;
      cancelDrag();
    },
    [cancelDrag],
  );

  return {
    onRootClick,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  };
}
