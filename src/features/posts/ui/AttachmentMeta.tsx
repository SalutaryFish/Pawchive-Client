import { useEffect, useState } from "react";
import { api } from "../../../shared/api";
import { cn, formatBytes, MEDIA_PROVIDER_LABELS } from "../../../shared/lib/format";
import { needsMediaResolution } from "../../player/model/queue";
import { usePlayerStore } from "../../player/model/store";
import type { Attachment } from "../../../shared/types";

const CACHE_LIMIT = 512;
const mediaSizeCache = new Map<string, Promise<number | null>>();
const resolutionCache = new Map<
  string,
  { width: number; height: number } | null
>();

function trimCache<T>(cache: Map<string, T>) {
  while (cache.size > CACHE_LIMIT) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
}

function mediaSize(url: string): Promise<number | null> {
  const cached = mediaSizeCache.get(url);
  if (cached) return cached;
  const pending = api.getMediaSize(url).catch(() => null);
  mediaSizeCache.set(url, pending);
  trimCache(mediaSizeCache);
  return pending;
}

function videoResolution(
  url: string,
  signal: AbortSignal,
): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    const finish = (size: { width: number; height: number } | null) => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute("src");
      try {
        video.load();
      } catch {
        // Best-effort decoder release.
      }
      resolve(size);
    };
    const abort = () => finish(null);
    const timer = window.setTimeout(abort, 15000);
    signal.addEventListener("abort", abort, { once: true });
    video.onloadedmetadata = () => {
      finish(
        video.videoWidth > 0 && video.videoHeight > 0
          ? { width: video.videoWidth, height: video.videoHeight }
          : null,
      );
    };
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export function AttachmentMeta({
  attachment,
  className,
}: {
  attachment: Attachment;
  className?: string;
}) {
  const deferProbe = usePlayerStore((state) => attachment.kind === "video" && state.playing);
  const [size, setSize] = useState<number | null>(null);
  const [resolution, setResolution] = useState<{
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    setSize(null);
    if (attachment.locked || attachment.resolving || attachment.unavailable) {
      return;
    }
    let cancelled = false;
    void mediaSize(attachment.downloadUrl ?? attachment.url).then((value) => {
      if (!cancelled) setSize(value);
    });
    return () => {
      cancelled = true;
    };
  }, [
    attachment.downloadUrl,
    attachment.locked,
    attachment.resolving,
    attachment.unavailable,
    attachment.url,
  ]);

  useEffect(() => {
    setResolution(null);
    if (
      attachment.unavailable ||
      attachment.locked ||
      attachment.resolving ||
      (attachment.kind !== "video" && attachment.kind !== "image")
    ) {
      return;
    }
    const controller = new AbortController();
    const key = `${attachment.kind}:${attachment.url}`;
    const cached = resolutionCache.get(key);
    if (cached !== undefined) {
      setResolution(cached);
      return;
    }
    // Hidden metadata decoders can each open a cloud stream of their own.
    if (deferProbe) return;
    const load =
      attachment.kind === "video"
        ? (async () => {
            // Provider pages are HTML, so read dimensions from the resolved
            // loopback stream instead of the share link.
            let source = attachment.url;
            if (needsMediaResolution(source)) {
              const media = await api.resolveMedia(source).catch(() => null);
              if (!media || controller.signal.aborted) return null;
              source = media.url;
            }
            return videoResolution(source, controller.signal);
          })()
        : api
            .getImageDimensions(attachment.url)
            .then((value) => value ?? null)
            .catch(() => null);
    void load.then((value) => {
      if (controller.signal.aborted || !value) return;
      resolutionCache.set(key, value);
      trimCache(resolutionCache);
      setResolution(value);
    });
    return () => controller.abort();
  }, [
    attachment.kind,
    attachment.locked,
    attachment.resolving,
    attachment.thumbnailUrl,
    attachment.unavailable,
    attachment.url,
    deferProbe,
  ]);

  const parts: string[] = [MEDIA_PROVIDER_LABELS[attachment.provider]];
  if (resolution) parts.push(`${resolution.width}×${resolution.height}`);
  if (size) parts.push(formatBytes(size));
  return (
    <span
      className={cn(
        "mt-0.5 block text-[9px] tabular-nums text-dim",
        className,
      )}
    >
      {parts.join(" · ")}
    </span>
  );
}

