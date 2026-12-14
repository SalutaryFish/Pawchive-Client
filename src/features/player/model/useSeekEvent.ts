import { useEffect, useRef, type RefObject } from "react";
import { usePlayerStore } from "./store";

/** Defer seeks until the selected item owns the persistent video element. */
export function useSeekEvent(
  videoRef: RefObject<HTMLVideoElement | null>,
  loadedItemRef: RefObject<string | null>,
) {
  const pending = useRef<{ id: string; time: number } | null>(null);
  useEffect(() => {
    const onSeek = (event: Event) => {
      const time = (event as CustomEvent<number>).detail;
      const id = usePlayerStore.getState().currentId;
      if (!id || !Number.isFinite(time)) return;
      if (videoRef.current && loadedItemRef.current === id) {
        videoRef.current.currentTime = time;
      } else {
        pending.current = { id, time };
      }
    };
    const unsubscribe = usePlayerStore.subscribe(({ currentId }) => {
      if (pending.current?.id !== currentId) pending.current = null;
    });
    window.addEventListener("pawchive:seek", onSeek);
    return () => {
      unsubscribe();
      window.removeEventListener("pawchive:seek", onSeek);
    };
  }, [videoRef, loadedItemRef]);
  return pending;
}
