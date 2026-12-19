import { useInView } from "../../../shared/lib/useInView";
import { needsMediaResolution } from "../model/providers";
import { rememberDimensions, scheduleMetadata } from "../model/metadata";
import { canDownscaleImages, localThumbnail } from "../model/localThumbnails";
import {
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Music2,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { api } from "../../../shared/api";
import { cn } from "../../../shared/lib/format";
import type { MediaKind } from "../../../shared/types";

function ProviderImage({ url, preview, className }: {
  url: string;
  preview?: string | null;
  className?: string;
}) {
  const { ref, inView } = useInView<HTMLSpanElement>("240px", false);
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<string | null>(null);
  const hasPreview = preview && preview !== url && !preview.startsWith("http://127.0.0.1");
  const showPreview = hasPreview && attempt === 0;
  const resolutionAttempt = attempt - (hasPreview ? 1 : 0);

  useEffect(() => {
    if (!inView || source || showPreview || resolutionAttempt > 1) return;
    return scheduleMetadata(async (signal) => {
      const media = await api.resolveMedia(url, resolutionAttempt === 1, signal);
      if (!signal.aborted) setSource(media.url);
    });
  }, [inView, resolutionAttempt, showPreview, source, url]);

  const src = showPreview ? preview : source;
  return (
    <span ref={ref} className={cn("block shrink-0 overflow-hidden rounded-lg", className)}>
      {src ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          className="h-full w-full object-cover"
          onLoad={({ currentTarget }) => {
            if (!showPreview) rememberDimensions(url, currentTarget.naturalWidth, currentTarget.naturalHeight);
          }}
          onError={() => {
            setSource(null);
            setAttempt((value) => value + 1);
          }}
        />
      ) : <ImageIcon className="m-auto h-5 w-5 text-dim" />}
    </span>
  );
}

/**
 * The scroll container to watch for an element. Thumbnails in a sheet or
 * dialog live outside #main-scroll, and an observer rooted there would never
 * report them visible.
 */
function scrollRootFor(element: Element): Element | null {
  const main = document.getElementById("main-scroll");
  return main?.contains(element) ? main : null;
}

/**
 * Thumbnail for downloaded or queued media. Images and known artwork render
 * immediately; videos without artwork fall back to their first frame so a
 * local download still has a useful preview.
 */
export const MediaThumbnail = memo(function MediaThumbnail({
  kind,
  thumbnailUrl,
  mediaUrl,
  localPath,
  className,
  iconClassName,
}: {
  kind: MediaKind;
  thumbnailUrl?: string | null;
  mediaUrl?: string | null;
  localPath?: string | null;
  className?: string;
  iconClassName?: string;
}) {
  const [localUrl, setLocalUrl] = useState<string | null>(null);
  const [localState, setLocalState] = useState<"idle" | "loading" | "ready" | "failed">(
    "idle",
  );
  const [imageIndex, setImageIndex] = useState(0);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [videoFrame, setVideoFrame] = useState<string | null>(null);
  const [videoFrameFailed, setVideoFrameFailed] = useState(false);
  const [videoInView, setVideoInView] = useState(false);
  const [downscaled, setDownscaled] = useState<{
    source: string;
    url: string | null;
  } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const generation = useRef<symbol | null>(null);
  const localRetry = useRef(false);

  useEffect(() => {
    let cancelled = false;
    localRetry.current = false;
    if (!localPath) {
      setLocalUrl(null);
      setLocalState("idle");
      return;
    }
    setLocalUrl(null);
    generation.current = Symbol();
    setLocalState("loading");
    void api
      .localMediaUrl(localPath)
      .then((url) => {
        if (cancelled) return;
        setLocalUrl(url);
        setLocalState("ready");
      })
      .catch(() => {
        if (cancelled) return;
        setLocalUrl(null);
        setLocalState("failed");
      });
    return () => {
      cancelled = true;
      generation.current = null;
    };
  }, [localPath]);

  const retryLocalUrl = () => {
    if (!localPath || localRetry.current) return false;
    const request = generation.current;
    localRetry.current = true;
    void api
      .localMediaUrl(localPath, { fresh: true })
      .then((url) => {
        if (generation.current !== request) return;
        setLocalUrl(url);
        setLocalState("ready");
      })
      .catch(() => {
        if (generation.current !== request) return;
        setLocalUrl(null);
        setLocalState("failed");
      });
    return true;
  };

  const imageSources = [
    ...new Set(
      (kind === "image"
        ? [localUrl, thumbnailUrl, mediaUrl && !needsMediaResolution(mediaUrl) ? mediaUrl : null]
        : [thumbnailUrl]
      ).filter((value): value is string => Boolean(value)),
    ),
  ];
  const imageKey = imageSources.join("\n");
  const imageSrc = imageSources[imageIndex] ?? null;
  // A downloaded image is shown through a small copy drawn at its display
  // size. Until that copy exists the element stays empty instead of decoding
  // the full file; a failed copy falls back to the original.
  const downscaleLocal = Boolean(
    localPath && imageSrc && imageSrc === localUrl && canDownscaleImages(),
  );
  const displaySrc = !downscaleLocal
    ? imageSrc
    : downscaled?.source === imageSrc
      ? (downscaled.url ?? imageSrc)
      : null;
  const videoSrc =
    kind === "video"
      ? localPath
        ? localState === "ready"
          ? localUrl
          : localState === "failed"
            ? mediaUrl
            : null
        : mediaUrl
      : null;
  const canSnapshot = Boolean(localPath && localState === "ready" && localUrl);

  useEffect(() => {
    setImageIndex(0);
    setImageLoaded(false);
  }, [imageKey]);

  useEffect(() => {
    // A cached image can finish before React attaches onLoad. Without this
    // check it stays at opacity 0 and the card looks empty.
    // An element still waiting for its small local copy has no source and
    // also reports complete, so only check once a source is set.
    if (displaySrc && imageRef.current?.complete) setImageLoaded(true);
  }, [displaySrc, imageKey]);

  useEffect(() => {
    if (!downscaleLocal || !imageSrc || !localPath) return;
    const node = imageRef.current;
    if (!node) return;
    let cancelled = false;
    let observer: IntersectionObserver | undefined;
    const start = () => {
      const rect = node.getBoundingClientRect();
      const devicePixels =
        Math.max(rect.width, rect.height) * (window.devicePixelRatio || 1);
      void localThumbnail(localPath, imageSrc, devicePixels).then((result) => {
        if (cancelled) return;
        if (result) rememberDimensions(localPath, result.width, result.height);
        setDownscaled({ source: imageSrc, url: result?.url ?? null });
      });
    };
    if (typeof IntersectionObserver === "undefined") {
      start();
    } else {
      observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          observer?.disconnect();
          start();
        },
        {
          root: scrollRootFor(node),
          rootMargin: "400px 0px",
        },
      );
      observer.observe(node);
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [downscaleLocal, imageSrc, localPath]);

  useEffect(() => {
    setVideoFrame(null);
    setVideoFrameFailed(false);
    setVideoInView(false);
  }, [videoSrc]);

  useEffect(() => {
    if (!videoSrc || videoFrame || !videoRef.current) return;
    const video = videoRef.current;
    if (typeof IntersectionObserver === "undefined") {
      setVideoInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setVideoInView(entries.some((entry) => entry.isIntersecting));
      },
      {
        root: scrollRootFor(video),
        rootMargin: "320px 0px",
      },
    );
    observer.observe(video);
    return () => observer.disconnect();
  }, [videoFrame, videoSrc]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || videoInView) return;
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // Releasing a decoder is best-effort.
    }
  }, [videoInView]);

  const captureVideoFrame = () => {
    const video = videoRef.current;
    if (!video || !canSnapshot || video.videoWidth === 0) return;
    try {
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 320 / video.videoWidth);
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      setVideoFrame(canvas.toDataURL("image/jpeg", 0.82));
    } catch {
      // Remote providers may not send CORS headers; keep the video element.
      setVideoFrameFailed(true);
    }
  };

  if (kind === "image" && mediaUrl && needsMediaResolution(mediaUrl) &&
      (!localPath || localState === "failed")) {
    return <ProviderImage key={mediaUrl} url={mediaUrl} preview={thumbnailUrl} className={className} />;
  }

  if (imageSrc) {
    return (
      <img
        ref={imageRef}
        src={displaySrc ?? undefined}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        className={cn(
          "shrink-0 rounded-lg object-cover transition-opacity duration-200",
          imageLoaded ? "opacity-100" : "opacity-0",
          className,
        )}
        onLoad={({ currentTarget }) => {
          setImageLoaded(true);
          // A small local copy reports its own size; the original's size was
          // recorded when the copy was made.
          if (displaySrc !== imageSrc) return;
          const key = imageSrc === localUrl ? localPath : imageSrc === mediaUrl ? mediaUrl : null;
          if (key) rememberDimensions(key, currentTarget.naturalWidth, currentTarget.naturalHeight);
        }}
        onError={() => {
          if (
            localUrl &&
            imageSources[imageIndex] === localUrl &&
            retryLocalUrl()
          ) {
            return;
          }
          setImageIndex((index) => index + 1);
        }}
      />
    );
  }

  if (videoFrame) {
    return (
      <img
        src={videoFrame}
        alt=""
        draggable={false}
        className={cn("shrink-0 rounded-lg object-cover", className)}
      />
    );
  }

  if (kind === "video" && videoSrc) {
    return (
      <video
        ref={videoRef}
        src={videoInView ? `${videoSrc}#t=0.1` : undefined}
        muted
        playsInline
        preload={videoInView ? "metadata" : "none"}
        crossOrigin={canSnapshot && !videoFrameFailed ? "anonymous" : undefined}
        aria-hidden="true"
        tabIndex={-1}
        className={cn(
          "pointer-events-none shrink-0 rounded-lg bg-black object-cover",
          className,
        )}
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          const key = videoSrc === localUrl ? localPath : mediaUrl;
          if (key) rememberDimensions(key, video.videoWidth, video.videoHeight);
          if (video.duration > 0 && video.currentTime === 0) {
            try {
              video.currentTime = Math.min(0.1, video.duration);
            } catch {
              // Some webviews refuse programmatic seeks before playback.
            }
          }
        }}
        onLoadedData={captureVideoFrame}
        onSeeked={captureVideoFrame}
        onError={() => {
          if (!retryLocalUrl()) setVideoFrameFailed(true);
        }}
      />
    );
  }

  const Icon =
    kind === "video"
      ? Film
      : kind === "audio"
        ? Music2
        : kind === "image"
          ? ImageIcon
          : kind === "document"
            ? FileText
            : Download;
  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center rounded-lg bg-elevated text-muted",
        className,
      )}
    >
      <Icon className={cn("h-5 w-5", iconClassName)} />
    </span>
  );
});
