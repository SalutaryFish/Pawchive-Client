import { useEffect, useState } from "react";
import { api } from "../../../shared/api";
import { cn, formatBytes, MEDIA_PROVIDER_LABELS } from "../../../shared/lib/format";
import { needsMediaResolution } from "../../player/model/queue";
import { usePlayerStore } from "../../player/model/store";
import type { Attachment } from "../../../shared/types";

import { useInView } from "../../../shared/lib/useInView";
import { knownDimensions, knownSize, rememberDimensions, rememberSize, scheduleMetadata } from "../../media/model/metadata";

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

  const { ref, inView } = useInView<HTMLSpanElement>("240px", false);
  const { url, kind, localPath, downloadUrl, locked, resolving, unavailable } = attachment;
  useEffect(() => {
    const key = localPath || url;
    const sizeKey = localPath || downloadUrl || url;
    setSize(knownSize(sizeKey) ?? null);
    setResolution(knownDimensions(key) ?? null);
    if (!inView || locked || resolving || unavailable || deferProbe) return;

    return scheduleMetadata(async (signal) => {
      let source = url;
      if (localPath) {
        source = await api.localMediaUrl(localPath);
      } else if (kind === "video" && needsMediaResolution(url) && !knownDimensions(key)) {
        const media = await api.resolveMedia(url, false, signal);
        if (!media || signal.aborted) return;
        source = media.url;
        rememberSize(sizeKey, media.size);
      }
      if (signal.aborted) return;
      setSize(knownSize(sizeKey) ?? null);
      if (!knownDimensions(key) && (kind === "image" || kind === "video")) {
        const value = kind === "video"
          ? await videoResolution(source, signal)
          : await api.getImageDimensions(url, signal, localPath ?? undefined).catch(() => null);
        if (signal.aborted) return;
        if (value) rememberDimensions(key, value.width, value.height);
      }
      setResolution(knownDimensions(key) ?? null);
      if (!knownSize(sizeKey)) {
        const bytes = localPath
          ? await fetch(source, { method: "HEAD", signal }).then((response) =>
              response.ok ? Number(response.headers.get("content-length")) : null)
          : await api.getMediaSize(sizeKey, signal);
        if (signal.aborted) return;
        if (bytes) rememberSize(sizeKey, bytes);
      }
      setSize(knownSize(sizeKey) ?? null);
    });
  }, [inView, url, kind, localPath, downloadUrl, locked, resolving, unavailable, deferProbe]);

  const parts: string[] = [MEDIA_PROVIDER_LABELS[attachment.provider]];
  if (resolution) parts.push(`${resolution.width}×${resolution.height}`);
  if (size) parts.push(formatBytes(size));
  return (
    <span
      ref={ref}
      className={cn(
        "mt-0.5 block text-[9px] tabular-nums text-dim",
        className,
      )}
    >
      {parts.join(" · ")}
    </span>
  );
}

