import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { QueueItem } from "../../../shared/types";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import { playbackErrorMessage } from "../../../shared/lib/playbackErrors";
import { isMegaFileUrl, needsMediaResolution, providerForUrl } from "./queue";
import {
  decideSourceRecovery,
  isHlsUrl,
  type TriedFallbacks,
} from "./sourceRecovery";
import { withProviderPassword } from "../../../shared/lib/providerPasswords";

function matchesSource(video: HTMLVideoElement | null, source: string | null) {
  return Boolean(
    video &&
      source &&
      video.getAttribute("src") === source &&
      (!video.currentSrc || video.currentSrc === video.src),
  );
}

interface FallbackLog {
  hls: string | null;
  local: string | null;
  provider: string | null;
  proxy: string | null;
}

function emptyFallbackLog(): FallbackLog {
  return { hls: null, local: null, provider: null, proxy: null };
}

function triedFallbacks(
  current: FallbackLog,
  itemId: string | undefined,
): TriedFallbacks {
  return {
    hls: itemId !== undefined && current.hls === itemId,
    local: itemId !== undefined && current.local === itemId,
    provider: itemId !== undefined && current.provider === itemId,
    proxy: itemId !== undefined && current.proxy === itemId,
  };
}

/**
 * Resolve and load the current queue item into the persistent video element.
 * Owns source, loading and error state plus the resume position handshake with
 * the metadata event.
 */
export function useMediaSource({
  item,
  videoRef,
  pendingSeek,
  resumeRef,
  loadedItemRef,
  source,
  setSource,
  setLoading,
  setError,
  setVideoAspect,
  setVideoReady,
  setPosition,
  setDuration,
  setPlaying,
  startTranscode,
}: {
  item: QueueItem | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  pendingSeek: RefObject<{ id: string; time: number } | null>;
  resumeRef: RefObject<number>;
  loadedItemRef: RefObject<string | null>;
  source: string | null;
  setSource: (source: string | null) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  setVideoAspect: (aspect: number | null) => void;
  setVideoReady: (ready: boolean) => void;
  setPosition: (current: number, duration: number) => void;
  setDuration: (duration: number) => void;
  setPlaying: (playing: boolean) => void;
  startTranscode: () => Promise<boolean>;
}) {
  const toast = useAppStore((state) => state.toast);
  const settings = useAppStore((state) => state.settings);
  const fallbacksRef = useRef<FallbackLog>(emptyFallbackLog());
  const previousItemRef = useRef<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useLayoutEffect(() => {
    setVideoReady(false);
  }, [item?.id, source, setVideoReady]);

  useEffect(() => {
    fallbacksRef.current = emptyFallbackLog();
  }, [item?.id]);

  useEffect(() => {
    if (!item) {
      setSource(null);
      setLoading(false);
      setError(null);
      setVideoAspect(null);
      loadedItemRef.current = null;
      return;
    }
    let cancelled = false;
    const requestController = new AbortController();
    // Read at load time so changing these settings does not restart the
    // current source and lose the playback position.
    const { cacheMedia } = useAppStore.getState().settings;
    setSource(null);
    setError(null);
    setLoading(true);
    setVideoAspect(null);
    if (previousItemRef.current !== item.id) {
      previousItemRef.current = item.id;
      resumeRef.current = 0;
    }
    loadedItemRef.current = null;
    videoRef.current?.pause();

    const loadRemote = () => {
      if (item.offlineOnly) {
        setLoading(false);
        setError("The downloaded file is missing or cannot be opened offline.");
        return;
      }
      // MEGA links are encrypted pages, while Drive, Dropbox and GoFile hide
      // the direct file behind provider-specific APIs. The backend resolves
      // them and returns a loopback URL with the same HTTP Range support as
      // locally cached Pawchive media.
      if (needsMediaResolution(item.url)) {
        void withProviderPassword(
          item.url,
          () => api.resolveMedia(item.url),
          requestController.signal,
        )
          .then((media) => {
            if (!cancelled) setSource(media.url);
          })
          .catch((validationError) => {
            if (cancelled) return;
            // The new source never loaded. Stop the outgoing media so it
            // cannot keep playing behind the error overlay.
            videoRef.current?.pause();
            setLoading(false);
            setError(
              playbackErrorMessage(validationError, providerForUrl(item.url)),
            );
          });
        return;
      }
      void api
        .validateMedia(item.url)
        .then((url) => {
          if (!cancelled) setSource(url);
        })
        .catch((validationError) => {
          if (cancelled) return;
          videoRef.current?.pause();
          setLoading(false);
          setError(
            playbackErrorMessage(validationError, providerForUrl(item.url)),
          );
        });
    };

    if (item.localPath) {
      void api
        .localMediaUrl(item.localPath)
        .then((url) => {
          if (!cancelled) setSource(url);
        })
        .catch(() => {
          if (!cancelled) loadRemote();
        });
    } else if (isMegaFileUrl(item.url)) {
      loadRemote();
    } else if (
      cacheMedia &&
      !isHlsUrl(item.url) &&
      item.url.startsWith("https://")
    ) {
      void api
        .getCachedMediaUrl(item.downloadUrl ?? item.url)
        .then((cached) => {
          if (cancelled) return;
          if (cached) {
            setSource(cached);
            return;
          }
          loadRemote();
          // Do not cache while streaming: the cache download would compete
          // with playback and make the first view slower.
        })
        .catch(() => {
          if (!cancelled) loadRemote();
        });
    } else {
      loadRemote();
    }

    return () => {
      cancelled = true;
      requestController.abort();
    };
  }, [
    item,
    loadedItemRef,
    resumeRef,
    setError,
    setLoading,
    setSource,
    setVideoAspect,
    videoRef,
    reloadToken,
  ]);

  const retry = useCallback(() => {
    const video = videoRef.current;
    if (video && matchesSource(video, source) && Number.isFinite(video.currentTime) && video.currentTime > 0) {
      resumeRef.current = video.currentTime;
    }
    fallbacksRef.current = emptyFallbackLog();
    setError(null);
    setLoading(true);
    setReloadToken((value) => value + 1);
  }, [fallbacksRef, resumeRef, setError, setLoading, source, videoRef]);

  const onLoadedMetadata = useCallback(() => {
    const video = videoRef.current;
    if (!video || !item || !matchesSource(video, source)) return;
    loadedItemRef.current = item.id;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoAspect(video.videoWidth / video.videoHeight);
    }
    const total = Number.isFinite(video.duration) ? video.duration : 0;
    setDuration(total);
    const seek = pendingSeek.current;
    const explicit = seek?.id === item.id;
    const resume = explicit ? seek.time : resumeRef.current;
    pendingSeek.current = null;
    resumeRef.current = 0;
    if (
      explicit ||
      (settings.resumePlayback && resume > 5 && (!total || resume < total - 8))
    ) {
      try {
        video.currentTime = resume;
        setPosition(resume, total);
      } catch {
        // Start from the beginning when seeking is unsupported.
      }
    }
    setLoading(false);
  }, [
    item,
    loadedItemRef,
    pendingSeek,
    resumeRef,
    setDuration,
    setLoading,
    setPosition,
    setVideoAspect,
    settings.resumePlayback,
    source,
    videoRef,
  ]);

  const onError = useCallback(() => {
    if (!matchesSource(videoRef.current, source)) return;
    const action = decideSourceRecovery({
      code: videoRef.current?.error?.code,
      item,
      source,
      attempts: triedFallbacks(fallbacksRef.current, item?.id),
      transcodeEnabled: settings.transcodeMedia,
    });

    const fail = (finalMessage: string) => {
      setError(finalMessage);
      setLoading(false);
      setPlaying(false);
      toast("error", "Playback failed", finalMessage);
    };

    const rememberPosition = () => {
      const video = videoRef.current;
      if (video && Number.isFinite(video.currentTime) && video.currentTime > 0) {
        resumeRef.current = video.currentTime;
      }
    };

    if (action.type === "ignore") return;
    if (item?.offlineOnly && action.type !== "local") {
      fail("The local file cannot be played offline.");
      return;
    }
    if (action.type === "fail") {
      fail(action.message);
      return;
    }
    if (action.type === "transcode") {
      loadedItemRef.current = null;
      // Keep the position like the provider and proxy fallbacks do, so the
      // transcoded source resumes where playback failed.
      rememberPosition();
      void startTranscode().then((attempted) => {
        // A transcode was already attempted for this item and its output
        // failed the same way. Surface the error instead of leaving an
        // endless loading spinner with no retry.
        if (!attempted) fail(action.message);
      });
      return;
    }

    if (!item) return;

    if (action.type === "hls") {
      rememberPosition();
      fallbacksRef.current.hls = item.id;
      loadedItemRef.current = null;
      setSource(action.url);
      setError(null);
      setLoading(true);
      setPlaying(true);
      return;
    }

    // A downloaded item can fail once when the app resumes or reopens because
    // the webview dropped its loopback connection. Mint a new loopback URL and
    // reload once before treating the file as missing or unsupported.
    if (action.type === "local") {
      fallbacksRef.current.local = item.id;
      rememberPosition();
      loadedItemRef.current = null;
      setError(null);
      setLoading(true);
      setPlaying(true);
      void api
        .localMediaUrl(action.localPath, { fresh: true })
        .then((url) => {
          if (fallbacksRef.current.local !== item.id) return;
          setSource(url);
        })
        .catch(() => {
          if (fallbacksRef.current.local !== item.id) return;
          fail("The downloaded file could not be opened. It may have been moved or deleted.");
        });
      return;
    }

    // A provider-backed loopback source can fail because a cached direct URL
    // or token expired. Re-resolve once, bypassing the provider metadata
    // cache, before treating the error as a codec problem.
    if (action.type === "provider") {
      fallbacksRef.current.provider = item.id;
      rememberPosition();
      loadedItemRef.current = null;
      setError(null);
      setLoading(true);
      setPlaying(true);
      void withProviderPassword(action.url, () =>
        api.resolveMedia(action.url, true),
      )
        .then((media) => {
          if (fallbacksRef.current.provider !== item.id) return;
          setSource(media.url);
        })
        .catch((providerError) => {
          if (fallbacksRef.current.provider !== item.id) return;
          fail(playbackErrorMessage(providerError, providerForUrl(action.url)));
        });
      return;
    }

    fallbacksRef.current.proxy = item.id;
    rememberPosition();
    loadedItemRef.current = null;
    setError(null);
    setLoading(true);
    setPlaying(true);
    void withProviderPassword(action.url, () => api.resolveMedia(action.url))
      .then((media) => {
        if (fallbacksRef.current.proxy !== item.id) return;
        setSource(media.url);
      })
      .catch((proxyError) => {
        if (fallbacksRef.current.proxy !== item.id) return;
        fail(playbackErrorMessage(proxyError, providerForUrl(action.providerUrl)));
      });
  }, [
    fallbacksRef,
    item,
    loadedItemRef,
    resumeRef,
    setError,
    setLoading,
    setPlaying,
    setSource,
    settings.transcodeMedia,
    source,
    startTranscode,
    toast,
    videoRef,
  ]);

  const onLoadedData = () => {
    if (matchesSource(videoRef.current, source)) setVideoReady(true);
  };

  return { onLoadedMetadata, onLoadedData, onError, retry };
}
