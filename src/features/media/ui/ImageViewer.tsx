import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Maximize,
  Minimize,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../../shared/api";
import { cn } from "../../../shared/lib/format";
import { currentWindow } from "../../../shared/lib/window";
import { useIsLandscape } from "../../../shared/lib/orientation";
import { isMobile } from "../../../shared/lib/platform";
import { useAppStore } from "../../../app/store";
import type { Attachment } from "../../../shared/types";
import { IconButton, lockBodyScroll, unlockBodyScroll } from "../../../shared/ui";
import { needsMediaResolution } from "../../player/model/queue";
import {
  cachedImagePrefetched,
  forgetImagePrefetched,
  markImagePrefetched,
  pendingCachedImagePrefetch,
  trackCachedImagePrefetch,
} from "../model/imagePrefetch";
import { useImageViewerSource } from "../model/useImageViewerSource";
import { useImageViewerGestures } from "../model/useImageViewerGestures";
import { useImageViewerKeyboard } from "../model/useImageViewerKeyboard";
import { useImageViewerWheel } from "../model/useImageViewerWheel";
import { useImageViewerTransform } from "../model/useImageViewerTransform";

/** Backdrop raster width. Upscaling a tiny raster gives a soft blur cheaply. */
const BACKDROP_WIDTH = 24;

export function ImageViewer({
  images,
  index,
  onIndexChange,
  onClose,
  offlineOnly = false,
  comicMode = false,
  onToggleComicMode,
  onNextPost,
  onPreviousPost,
  comicLoading = false,
  comicPreviousLoading = false,
  prefetchCount = 0,
  prefetchDirection = "next",
  subtitle,
  controlsPlacement = isMobile ? "bottom" : "top",
}: {
  images: Attachment[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  offlineOnly?: boolean;
  comicMode?: boolean;
  onToggleComicMode?: () => void;
  onNextPost?: () => void;
  onPreviousPost?: () => void;
  comicLoading?: boolean;
  comicPreviousLoading?: boolean;
  prefetchCount?: number;
  prefetchDirection?: "next" | "previous";
  /** Extra context under the image name, such as the post it belongs to. */
  subtitle?: string;
  /** Phones keep the controls at the bottom, within reach of a thumb. */
  controlsPlacement?: "top" | "bottom";
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [imageLoaded, setImageLoaded] = useState(false);
  const isLandscape = useIsLandscape();
  const cacheMedia = useAppStore((state) => state.settings.cacheMedia);
  const previousAutoHide = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLCanvasElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const image = images[index];
  const autoHideControls = isLandscape && (isMobile || fullscreen);
  const { displaySrc, progress, failed, handleImageError } =
    useImageViewerSource({ image, cacheMedia, offlineOnly });
  const transform = useImageViewerTransform(imageRef, viewRef);
  const { zoom, reset: resetTransform, repaint } = transform;

  useEffect(() => {
    setImageLoaded(false);
  }, [displaySrc, index]);

  useEffect(() => {
    // Cached images can finish before React attaches onLoad.
    if (imageRef.current?.complete) setImageLoaded(true);
  }, [displaySrc, index]);

  const goNext = useCallback(() => {
    if (comicLoading || comicPreviousLoading) return;
    if (index < images.length - 1) {
      onIndexChange(index + 1);
      return;
    }
    if (comicMode) {
      if (onNextPost) onNextPost();
      return;
    }
    onIndexChange(0);
  }, [
    comicLoading,
    comicPreviousLoading,
    comicMode,
    images.length,
    index,
    onIndexChange,
    onNextPost,
  ]);
  const goPrevious = useCallback(() => {
    if (comicLoading || comicPreviousLoading) return;
    if (index > 0) {
      onIndexChange(index - 1);
      return;
    }
    if (comicMode && onPreviousPost) {
      onPreviousPost();
      return;
    }
    if (!comicMode) onIndexChange(images.length - 1);
  }, [
    comicLoading,
    comicMode,
    comicPreviousLoading,
    images.length,
    index,
    onIndexChange,
    onPreviousPost,
  ]);
  const showPrevious =
    index > 0 ||
    (comicMode && Boolean(onPreviousPost)) ||
    (!comicMode && images.length > 1);
  const showNext =
    index < images.length - 1 ||
    (comicMode && Boolean(onNextPost)) ||
    (!comicMode && images.length > 1);
  const previousIsPost = comicMode && index === 0 && Boolean(onPreviousPost);
  const nextIsPost =
    comicMode &&
    index === images.length - 1 &&
    Boolean(onNextPost);

  const toggleControls = useCallback(
    () => setControlsVisible((visible) => !visible),
    [],
  );
  const gestures = useImageViewerGestures({
    viewRef,
    transform,
    onNext: goNext,
    onPrevious: goPrevious,
    onToggleControls: toggleControls,
  });
  useImageViewerKeyboard({
    rootRef,
    fullscreen,
    setFullscreen,
    onNext: goNext,
    onPrevious: goPrevious,
    onClose,
    transform,
  });
  useImageViewerWheel({
    rootRef,
    transform,
    onNext: goNext,
    onPrevious: goPrevious,
  });

  useEffect(() => {
    if (!comicMode || prefetchCount <= 0) return;
    const targets =
      prefetchDirection === "previous"
        ? images.slice(Math.max(0, index - prefetchCount), index).reverse()
        : images.slice(index + 1, index + 1 + prefetchCount);
    for (const target of targets) {
      if (
        target.localPath ||
        !target.url.startsWith("https://") ||
        needsMediaResolution(target.url)
      ) {
        continue;
      }
      if (cacheMedia) {
        if (
          cachedImagePrefetched(target.url) ||
          pendingCachedImagePrefetch(target.url)
        ) {
          continue;
        }
        trackCachedImagePrefetch(target.url, api.cacheMedia(target.url));
        continue;
      }
      // Mark before the load so a fast reader can skip the thumbnail while
      // the prefetch is still finishing. A failed preload removes the mark.
      markImagePrefetched(target.url);
      const preload = new Image();
      preload.decoding = "async";
      preload.onerror = () => forgetImagePrefetched(target.url);
      preload.src = target.url;
    }
  }, [
    cacheMedia,
    comicMode,
    images,
    index,
    prefetchCount,
    prefetchDirection,
  ]);

  useEffect(() => {
    resetTransform();
  }, [image?.url, image?.localPath, resetTransform]);

  useEffect(() => {
    // The image element is keyed by its source, so a thumbnail that gives
    // way to the full image needs the live transform applied again.
    repaint();
  }, [displaySrc, repaint]);

  useEffect(() => {
    // A full-screen CSS blur of the full-size image is repainted while the
    // image above it moves, which made zoom and pan stutter. Draw the image
    // into a tiny canvas once and let the browser upscale it instead.
    if (!imageLoaded) return;
    const source = imageRef.current;
    const canvas = backdropRef.current;
    if (!source || !canvas || !source.naturalWidth || !source.naturalHeight) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const context = canvas.getContext("2d");
      if (!context) return;
      const height = Math.max(
        1,
        Math.round((BACKDROP_WIDTH * source.naturalHeight) / source.naturalWidth),
      );
      canvas.width = BACKDROP_WIDTH;
      canvas.height = Math.min(height, BACKDROP_WIDTH * 4);
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "medium";
      try {
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
      } catch {
        // The backdrop is decorative.
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [displaySrc, imageLoaded]);

  useEffect(() => {
    if (previousAutoHide.current && !autoHideControls) {
      setControlsVisible(true);
    }
    previousAutoHide.current = autoHideControls;
  }, [autoHideControls]);

  useEffect(() => {
    if (!autoHideControls || !controlsVisible) return;
    const timer = window.setTimeout(() => setControlsVisible(false), 4000);
    return () => window.clearTimeout(timer);
  }, [autoHideControls, controlsVisible, index, zoom]);

  useEffect(() => {
    previousFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    lockBodyScroll();
    const timer = window.setTimeout(() => rootRef.current?.focus(), 30);
    return () => {
      window.clearTimeout(timer);
      unlockBodyScroll();
      const target = previousFocus.current;
      if (target?.isConnected) {
        window.setTimeout(() => target.focus(), 0);
      }
    };
  }, []);

  useEffect(() => {
    const win = currentWindow();
    if (!win) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const sync = () => {
      void win.isFullscreen().then(setFullscreen).catch(() => undefined);
    };
    sync();
    void win
      .onResized(sync)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const toggleFullscreen = async () => {
    const win = currentWindow();
    if (!win) return;
    try {
      const current = await win.isFullscreen().catch(() => fullscreen);
      const next = !current;
      await win.setFullscreen(next);
      setFullscreen(next);
    } catch {
      // Fullscreen is an enhancement; the overlay still covers the window.
    }
  };

  const close = () => {
    if (fullscreen) {
      const win = currentWindow();
      if (win) void win.setFullscreen(false).catch(() => undefined);
    }
    onClose();
  };

  if (!image) return null;

  return createPortal(
    <div
      ref={rootRef}
      tabIndex={-1}
      className="fixed inset-0 z-[90] touch-none overflow-hidden bg-black text-white outline-none animate-fade-in"
      data-modal-open="true"
      role="dialog"
      aria-modal="true"
      aria-label="Image viewer"
      onClick={gestures.onRootClick}
      onTouchStart={gestures.onTouchStart}
      onTouchMove={gestures.onTouchMove}
      onTouchEnd={gestures.onTouchEnd}
      onTouchCancel={gestures.onTouchCancel}
      onPointerDown={gestures.onPointerDown}
      onPointerMove={gestures.onPointerMove}
      onPointerUp={gestures.onPointerUp}
      onPointerCancel={gestures.onPointerCancel}
    >
      <canvas
        ref={backdropRef}
        aria-hidden="true"
        width={1}
        height={1}
        className={cn(
          "pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-35",
          (!displaySrc || failed) && "hidden",
        )}
      />

      <div
        ref={viewRef}
        className={cn(
          "absolute inset-0 flex items-center justify-center overflow-hidden",
          zoom > 1 && "cursor-grab active:cursor-grabbing",
        )}
      >
        {displaySrc && !failed ? (
          <img
            key={displaySrc}
            ref={imageRef}
            src={displaySrc}
            alt={image.name}
            className="max-h-full max-w-full select-none object-contain"
            draggable={false}
            onLoad={() => setImageLoaded(true)}
            onError={handleImageError}
          />
        ) : failed ? (
          <div className="px-6 text-center">
            <p className="text-sm font-medium text-white/80">
              This image could not be loaded
            </p>
            <p className="mt-1 text-xs text-white/45">{image.name}</p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 text-white/60">
            <LoaderCircle className="h-6 w-6 animate-spin" />
            <span className="text-[10px]">Fetching image…</span>
          </div>
        )}
        {displaySrc && !failed && !imageLoaded ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="flex flex-col items-center gap-2 rounded-xl border border-white/10 bg-black/60 px-4 py-3 text-white/70">
              <LoaderCircle className="h-5 w-5 animate-spin" />
              <span className="text-[10px]">
                {progress !== null
                  ? `${progress}%`
                  : comicMode
                    ? "Loading page…"
                    : "Loading image…"}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {controlsVisible ? (
        <div
          data-viewer-controls={controlsPlacement}
          className={cn(
            "pointer-events-none absolute inset-x-0 flex justify-between gap-3 px-4",
            controlsPlacement === "bottom"
              ? "bottom-0 items-end bg-gradient-to-t from-black/85 via-black/50 to-transparent pb-[calc(env(safe-area-inset-bottom)+0.75rem)] pt-12"
              : "top-0 items-start bg-gradient-to-b from-black/80 to-transparent pb-10 pt-[calc(env(safe-area-inset-top)+0.75rem)]",
          )}
        >
          <div className="min-w-0 pb-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <p className="truncate text-xs font-medium text-white/90">
                {image.name}
              </p>
              {progress !== null ? (
                <span className="shrink-0 text-[10px] tabular-nums text-white/55">
                  {progress}%
                </span>
              ) : null}
            </div>
            {subtitle ? (
              <p className="mt-0.5 truncate text-[10px] text-white/55">
                {subtitle}
              </p>
            ) : null}
            <p className="mt-0.5 text-[9px] uppercase tracking-[0.16em] text-white/40">
              {index + 1} / {images.length}
              {zoom > 1 ? ` · ${Math.round(zoom * 100)}%` : ""}
            </p>
          </div>
          <div
            className={cn(
              "pointer-events-auto flex shrink-0 items-center",
              controlsPlacement === "bottom" ? "gap-2" : "gap-1",
            )}
          >
            {onToggleComicMode ? (
              <IconButton
                label={comicMode ? "Comic mode on" : "Comic mode"}
                icon={BookOpen}
                size={controlsPlacement === "bottom" ? "md" : "sm"}
                active={comicMode}
                aria-pressed={comicMode}
                iconClassName={comicMode ? "text-accent" : undefined}
                className={cn(
                  !comicMode &&
                    "text-white/75 hover:bg-white/10 hover:text-white",
                  controlsPlacement === "bottom" && "!h-11 !w-11 bg-white/10",
                )}
                onClick={onToggleComicMode}
              />
            ) : null}
            {!isMobile ? (
              <IconButton
                label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
                icon={fullscreen ? Minimize : Maximize}
                size={controlsPlacement === "bottom" ? "md" : "sm"}
                className="text-white/75 hover:bg-white/10 hover:text-white"
                onClick={() => void toggleFullscreen()}
              />
            ) : null}
            <IconButton
              label="Close viewer"
              icon={X}
              size={controlsPlacement === "bottom" ? "md" : "sm"}
              className={cn(
                "text-white/75 hover:bg-white/10 hover:text-white",
                controlsPlacement === "bottom" && "!h-11 !w-11 bg-white/10",
              )}
              onClick={close}
            />
          </div>
        </div>
      ) : null}

      {controlsVisible && showPrevious ? (
        <button
          type="button"
          aria-label={previousIsPost ? "Previous post" : "Previous image"}
          onClick={goPrevious}
          disabled={comicLoading || comicPreviousLoading}
          className="absolute left-3 top-1/2 z-10 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-white/10 bg-black/50 text-white/70 transition-colors hover:bg-black/70 hover:text-white disabled:cursor-wait disabled:opacity-60"
        >
          {comicPreviousLoading ? (
            <LoaderCircle className="h-5 w-5 animate-spin" />
          ) : (
            <ChevronLeft className="h-5 w-5" />
          )}
        </button>
      ) : null}
      {controlsVisible && showNext ? (
        <button
          type="button"
          aria-label={nextIsPost ? "Next post" : "Next image"}
          onClick={goNext}
          disabled={comicLoading || comicPreviousLoading}
          className="absolute right-3 top-1/2 z-10 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-white/10 bg-black/50 text-white/70 transition-colors hover:bg-black/70 hover:text-white disabled:cursor-wait disabled:opacity-60"
        >
          {comicLoading ? (
            <LoaderCircle className="h-5 w-5 animate-spin" />
          ) : (
            <ChevronRight className="h-5 w-5" />
          )}
        </button>
      ) : null}
    </div>,
    document.body,
  );
}
