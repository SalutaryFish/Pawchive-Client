import { useEffect, useRef, useState, type RefObject } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { hasEmbeddedVlc } from "../../../shared/lib/platform";
import { useMediaLease } from "../../../shared/lib/useMediaLease";
import { rememberProgress } from "./progress";
import { isHlsUrl } from "./sourceRecovery";
import { usePlayerStore } from "./store";

export function useVlc(
  source: string | null,
  itemId: string | undefined,
  progressKey: string | null,
  videoRef: RefObject<HTMLVideoElement | null>,
  resumeRef: RefObject<number>,
) {
  const busy = useRef(false);
  const generation = useRef(0);
  const [lease, setLease] = useState<string | null>(null);
  useMediaLease(lease);
  useEffect(() => () => { generation.current++; }, [itemId, source]);

  if (!hasEmbeddedVlc || !source || isHlsUrl(source) || !itemId) return undefined;
  return async () => {
    const state = usePlayerStore.getState();
    if (busy.current || state.currentId !== itemId) return;
    busy.current = true;
    const attempt = generation.current;
    const current = () => generation.current === attempt &&
      usePlayerStore.getState().currentId === itemId;
    const video = videoRef.current;
    const last = video?.currentTime || resumeRef.current || state.currentTime;
    const start = state.duration && last >= state.duration - 1
      ? 0 : Math.max(0, Math.floor(last || 0));
    state.setPlaying(false);
    video?.pause();
    try {
      // Direct archive links also go through the guarded Rust range proxy.
      const url = source.startsWith("https://")
        ? (await api.resolveMedia(source)).url
        : source;
      if (!current() || usePlayerStore.getState().playing) return;
      setLease(url);
      const [position, duration] = await api.playVlc(url, start);
      if (!current() || !position) return;
      resumeRef.current = duration && position >= duration - 1 ? 0 : position;
      state.setPosition(position, duration);
      if (progressKey) {
        const progress = {
          filePath: progressKey, position, duration,
          updatedAt: Math.floor(Date.now() / 1000),
        };
        rememberProgress(progress);
        void api.saveProgress(progress).catch(() => undefined);
      }
      if (video && video.readyState >= 1 && !video.error) {
        video.currentTime = position;
      }
    } catch {
      if (current()) useAppStore.getState().toast("error", "VLC could not play this file");
    } finally {
      setLease(null);
      busy.current = false;
    }
  };
}
