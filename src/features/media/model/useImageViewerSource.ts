import { useMediaLease } from "../../../shared/lib/useMediaLease";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Attachment } from "../../../shared/types";
import { api } from "../../../shared/api";
import { withProviderPassword } from "../../../shared/lib/providerPasswords";
import {
  isMegaFileUrl, providerForUrl,
  needsMediaResolution,
} from "../../player/model/queue";
import {
  cachedImagePrefetched,
  forgetCachedImage,
  isImagePrefetched,
  pendingCachedImagePrefetch,
} from "./imagePrefetch";

/**
 * Load the current image for the viewer. Cached images win; otherwise the
 * native image element handles streaming and decoding. Resolved
 * provider links (MEGA, Drive, Dropbox, GoFile) go through the backend first.
 */
export function useImageViewerSource({
  image,
  cacheMedia,
  offlineOnly = false,
}: {
  image: Attachment | undefined;
  cacheMedia: boolean;
  offlineOnly?: boolean;
}) {
  const [displaySrc, setDisplaySrc] = useState<string | null>(null);
  useMediaLease(displaySrc);
  const [progress, setProgress] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const triedDirect = useRef(false);
  const imageUrl = offlineOnly ? undefined : image?.url;
  const thumbnailUrl = offlineOnly ? undefined : image?.thumbnailUrl;
  const localPath = image?.localPath;

  useEffect(() => {
    if (imageUrl && displaySrc) {
      return () => forgetCachedImage(imageUrl, displaySrc);
    }
  }, [imageUrl, displaySrc]);

  useEffect(() => {
    triedDirect.current = false;
    if (localPath) {
      let cancelled = false;
      setProgress(null);
      setDisplaySrc(thumbnailUrl ?? null);
      setFailed(false);
      void api
        .localMediaUrl(localPath)
        .then((url) => {
          if (!cancelled) {
            setDisplaySrc(url);
            setFailed(false);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setDisplaySrc(imageUrl ?? null);
          setFailed(!imageUrl);
        });
      return () => {
        cancelled = true;
      };
    }
    if (!imageUrl) return;
    // A completed media-cache prefetch already has a loopback URL. Use it
    // directly so enabling "cache viewed media" does not reintroduce the
    // thumbnail and fetch animation.
    if (cacheMedia) {
      const cached = cachedImagePrefetched(imageUrl);
      if (cached) {
        setProgress(null);
        setDisplaySrc(cached);
        setFailed(false);
        return;
      }
    }
    // A completed browser prefetch is already in the image cache. Use the
    // full URL directly so the thumbnail and the fetch progress never flash.
    if (!cacheMedia && isImagePrefetched(imageUrl)) {
      setProgress(null);
      setDisplaySrc(imageUrl);
      setFailed(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setProgress(null);
    setDisplaySrc(thumbnailUrl ?? null);
    setFailed(false);

    const loadFromNetwork = async () => {
      try {
        const src = needsMediaResolution(imageUrl)
          ? (await withProviderPassword(imageUrl, () =>
              api.resolveMedia(imageUrl, false, controller.signal), controller.signal)).url
          : imageUrl;
        if (!cancelled) setDisplaySrc(src);
      } catch {
        if (!cancelled) {
          setDisplaySrc(thumbnailUrl ?? null);
          setFailed(!thumbnailUrl);
        }
      }
    };

    let unlisten: (() => void) | undefined;
    let cacheRequestId: string | null = null;
    if (
      cacheMedia &&
      imageUrl.startsWith("https://") &&
      !isMegaFileUrl(imageUrl) && providerForUrl(imageUrl) !== "proton"
    ) {
      const pending = pendingCachedImagePrefetch(imageUrl);
      if (pending) {
        // Reuse the prefetch that is already running instead of starting a
        // second cache download when the reader reaches the image.
        void pending
          .then((url) => {
            if (!cancelled) setDisplaySrc(url);
          })
          .catch(() => {
            if (cancelled) return;
            setProgress(null);
            void loadFromNetwork();
          });
      } else {
        const requestId =
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        cacheRequestId = requestId;
        setProgress(0);
        void listen<{
          requestId?: string;
          downloaded: number;
          total?: number | null;
        }>("media-cache://progress", (event) => {
          if (
            cancelled ||
            event.payload.requestId !== requestId ||
            !event.payload.total
          ) {
            return;
          }
          setProgress(
            Math.min(
              99,
              Math.round(
                (event.payload.downloaded / event.payload.total) * 100,
              ),
            ),
          );
        }).then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        }).catch(() => undefined);
        void api
          .cacheMedia(imageUrl, requestId)
          .then((url) => {
            if (cancelled) return;
            setDisplaySrc(url);
            setProgress(100);
            window.setTimeout(() => {
              if (!cancelled) setProgress(null);
            }, 250);
          })
          .catch(() => {
            if (cancelled) return;
            setProgress(null);
            void loadFromNetwork();
          });
      }
    } else {
      void loadFromNetwork();
    }

    return () => {
      cancelled = true;
      controller.abort();
      unlisten?.();
      if (cacheRequestId) {
        void api.cancelRequest(cacheRequestId).catch(() => undefined);
      }
    };
  }, [cacheMedia, imageUrl, localPath, thumbnailUrl]);

  const handleImageError = useCallback(() => {
    if (imageUrl && !needsMediaResolution(imageUrl) && displaySrc !== imageUrl && !triedDirect.current) {
      triedDirect.current = true;
      setDisplaySrc(imageUrl);
      return;
    }
    triedDirect.current = true;
    if (thumbnailUrl && displaySrc !== thumbnailUrl) {
      setDisplaySrc(thumbnailUrl);
      return;
    }
    setFailed(true);
  }, [displaySrc, imageUrl, thumbnailUrl]);

  return {
    displaySrc,
    progress,
    failed,
    handleImageError,
  };
}
