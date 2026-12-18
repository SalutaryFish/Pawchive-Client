import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 5;

export type ViewerTransform = { zoom: number; x: number; y: number };

export type PanBounds = {
  /** Laid-out (untransformed) image size. */
  width: number;
  height: number;
  /** Visible viewer area. */
  viewWidth: number;
  viewHeight: number;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function clampZoom(zoom: number): number {
  return clamp(zoom, MIN_ZOOM, MAX_ZOOM);
}

/**
 * Keep a zoomed image covering the viewer. The image may only move as far as
 * its scaled edge reaches the viewer edge, so it never slides off screen.
 * Without explicit bounds the image is assumed to fill the window.
 */
export function clampPan(
  value: { x: number; y: number },
  zoom: number,
  bounds?: PanBounds,
): { x: number; y: number } {
  const width = bounds?.width ?? window.innerWidth;
  const height = bounds?.height ?? window.innerHeight;
  const viewWidth = bounds?.viewWidth ?? window.innerWidth;
  const viewHeight = bounds?.viewHeight ?? window.innerHeight;
  const maxX = Math.max(0, (width * zoom - viewWidth) / 2);
  const maxY = Math.max(0, (height * zoom - viewHeight) / 2);
  return {
    x: clamp(value.x, -maxX, maxX),
    y: clamp(value.y, -maxY, maxY),
  };
}

export function transformStyle(
  transform: ViewerTransform,
  swipeOffset = 0,
): string {
  return `translate3d(${transform.x + swipeOffset}px, ${transform.y}px, 0) scale(${transform.zoom})`;
}

const SETTLE_MS = 160;
const SNAP_MS = 180;

export type ImageViewerTransform = ReturnType<typeof useImageViewerTransform>;

/**
 * Zoom, pan and swipe offset for the image viewer.
 *
 * Gestures fire many events per frame. Writing each one to React state
 * re-rendered the whole viewer and repainted it on every event, which made
 * pinch, wheel and drag zoom stutter. The live transform lives in a ref and
 * is written to the image element at most once per animation frame. React
 * only learns the zoom level once a gesture settles, for the zoom label.
 *
 * `will-change: transform` is set while a gesture runs so the compositor can
 * scale the existing raster, then cleared so the image re-rasterizes sharply
 * at its final zoom.
 */
export function useImageViewerTransform(
  imageRef: RefObject<HTMLImageElement | null>,
  viewRef: RefObject<HTMLElement | null>,
) {
  const transform = useRef<ViewerTransform>({ zoom: 1, x: 0, y: 0 });
  const swipe = useRef(0);
  const frame = useRef<number | null>(null);
  const settleTimer = useRef<number | null>(null);
  const snapTimer = useRef<number | null>(null);
  const [zoom, setZoomState] = useState(1);

  const paint = useCallback(() => {
    frame.current = null;
    const node = imageRef.current;
    if (!node) return;
    node.style.transform = transformStyle(transform.current, swipe.current);
  }, [imageRef]);

  const schedule = useCallback(() => {
    const node = imageRef.current;
    if (node && node.style.willChange !== "transform") {
      node.style.willChange = "transform";
    }
    if (frame.current === null) {
      frame.current = window.requestAnimationFrame(paint);
    }
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      settleTimer.current = null;
      const settled = imageRef.current;
      if (settled) settled.style.willChange = "";
      setZoomState(transform.current.zoom);
    }, SETTLE_MS);
  }, [imageRef, paint]);

  const bounds = useCallback((): PanBounds | undefined => {
    const image = imageRef.current;
    const view = viewRef.current;
    if (!image || !view) return undefined;
    const width = image.offsetWidth;
    const height = image.offsetHeight;
    const viewWidth = view.clientWidth;
    const viewHeight = view.clientHeight;
    // jsdom and images that have not laid out yet report zero sizes.
    if (!width || !height || !viewWidth || !viewHeight) return undefined;
    return { width, height, viewWidth, viewHeight };
  }, [imageRef, viewRef]);

  const get = useCallback(() => transform.current, []);

  const set = useCallback(
    (next: ViewerTransform | ((current: ViewerTransform) => ViewerTransform)) => {
      const value = typeof next === "function" ? next(transform.current) : next;
      const nextZoom = clampZoom(value.zoom);
      const pan =
        nextZoom <= MIN_ZOOM
          ? { x: 0, y: 0 }
          : clampPan({ x: value.x, y: value.y }, nextZoom, bounds());
      const current = transform.current;
      if (
        current.zoom === nextZoom &&
        current.x === pan.x &&
        current.y === pan.y
      ) {
        return;
      }
      transform.current = { zoom: nextZoom, ...pan };
      schedule();
    },
    [bounds, schedule],
  );

  /** Zoom to `nextZoom`, keeping the point at `origin` (relative to the view centre) still. */
  const zoomAt = useCallback(
    (nextZoom: number, origin: { x: number; y: number } = { x: 0, y: 0 }) => {
      set((current) => {
        const target = clampZoom(nextZoom);
        const ratio = target / current.zoom;
        return {
          zoom: target,
          x: origin.x - (origin.x - current.x) * ratio,
          y: origin.y - (origin.y - current.y) * ratio,
        };
      });
    },
    [set],
  );

  const clearSnap = useCallback(() => {
    if (snapTimer.current !== null) {
      window.clearTimeout(snapTimer.current);
      snapTimer.current = null;
    }
    const node = imageRef.current;
    if (node) node.style.transition = "";
  }, [imageRef]);

  /** Horizontal offset while a swipe at fit size is following the finger. */
  const setSwipe = useCallback(
    (offset: number) => {
      clearSnap();
      if (swipe.current === offset) return;
      swipe.current = offset;
      schedule();
    },
    [clearSnap, schedule],
  );

  /** Animate a cancelled swipe back to the centre. */
  const snapBack = useCallback(() => {
    if (swipe.current === 0) return;
    const node = imageRef.current;
    swipe.current = 0;
    if (!node) return;
    node.style.transition = `transform ${SNAP_MS}ms ease-out`;
    schedule();
    snapTimer.current = window.setTimeout(clearSnap, SNAP_MS + 40);
  }, [clearSnap, imageRef, schedule]);

  const reset = useCallback(() => {
    clearSnap();
    transform.current = { zoom: 1, x: 0, y: 0 };
    swipe.current = 0;
    if (frame.current !== null) {
      window.cancelAnimationFrame(frame.current);
      frame.current = null;
    }
    if (settleTimer.current !== null) {
      window.clearTimeout(settleTimer.current);
      settleTimer.current = null;
    }
    const node = imageRef.current;
    if (node) {
      node.style.transform = "";
      node.style.willChange = "";
    }
    setZoomState(1);
  }, [clearSnap, imageRef]);

  useEffect(
    () => () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
      if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
      if (snapTimer.current !== null) window.clearTimeout(snapTimer.current);
    },
    [],
  );

  /** Re-apply the current transform, for example to a replaced image element. */
  const repaint = useCallback(() => {
    const node = imageRef.current;
    if (!node) return;
    const { zoom: current, x, y } = transform.current;
    node.style.transform =
      current === 1 && x === 0 && y === 0 && swipe.current === 0
        ? ""
        : transformStyle(transform.current, swipe.current);
  }, [imageRef]);

  return { zoom, get, set, zoomAt, setSwipe, snapBack, reset, repaint };
}
