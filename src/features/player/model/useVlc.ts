import { useRef, type RefObject } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { isMobile } from "../../../shared/lib/platform";
import type { QueueItem } from "../../../shared/types";
import { isHlsUrl } from "./sourceRecovery";
import { usePlayerStore } from "./store";

export function useVlc(
  source: string | null,
  item: QueueItem | null,
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
) {
  const busy = useRef(false);
  if (!enabled || !isMobile || !source || !item) return undefined;

  // Prefer a public archive file over a cached loopback URL. iOS may
  // suspend our HTTP server as soon as VLC becomes the foreground app.
  const original = item.downloadUrl ?? item.url;
  const localPath = source.startsWith("http://127.0.0.1:") ? item.localPath ?? null : null;
  const url = !localPath && /^https:\/\/file\.pawchive\.pw\/data\/[^?#]+$/.test(original)
    ? original : source;
  if (isHlsUrl(url)) return undefined;

  return async () => {
    const state = usePlayerStore.getState();
    if (busy.current || state.currentId !== item.id) return;
    busy.current = true;
    const video = videoRef.current;
    state.setPlaying(false);
    video?.pause();
    try {
      await api.openInVlc(url, localPath, item.mediaKind === "audio");
    } catch (error) {
      if (usePlayerStore.getState().currentId !== item.id) return;
      const download = (error as { code?: string } | null)?.code === "unavailable";
      useAppStore.getState().toast("error", "Could not open VLC", download
        ? "Download this file in Pawchive, then open it in VLC from Downloads."
        : "Check that VLC is installed and the file is available.");
      if (state.playing && videoRef.current === video && video?.getAttribute("src") === source) {
        state.setPlaying(true);
      }
    } finally {
      busy.current = false;
    }
  };
}
