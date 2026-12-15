import { isInPicture } from "./picture";
import { skip } from "./skip";
import { useEffect, type RefObject } from "react";
import type { QueueItem } from "../../../shared/types";
import { usePlayerStore } from "./store";

type ActionHandler = (details: MediaSessionActionDetails) => void;

function hasMediaSession(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "mediaSession" in navigator &&
    typeof navigator.mediaSession.setActionHandler === "function"
  );
}

function register(
  action: MediaSessionAction,
  handler: ActionHandler,
): boolean {
  try {
    navigator.mediaSession.setActionHandler(action, handler);
    return true;
  } catch {
    // Some webviews expose only a subset of actions.
    return false;
  }
}

function unregister(action: MediaSessionAction): void {
  try {
    navigator.mediaSession.setActionHandler(action, null);
  } catch {
    // Ignore unsupported actions during cleanup.
  }
}

/**
 * Keep lock-screen, headphone and OS media controls in sync with the player.
 * The transport handlers use the store directly so they keep working while the
 * player is collapsed or the route changes.
 */
export function useMediaSession(
  item: QueueItem | null | undefined,
  videoRef?: RefObject<HTMLVideoElement | null>,
) {
  const playing = usePlayerStore((state) => state.playing);

  useEffect(() => {
    if (!hasMediaSession()) return;
    const registered: MediaSessionAction[] = [];
    const add = (action: MediaSessionAction, handler: ActionHandler) => {
      if (register(action, handler)) registered.push(action);
    };

    add("play", () => usePlayerStore.getState().setPlaying(true));
    add("pause", () => usePlayerStore.getState().setPlaying(false));
    // Some system PiP windows only offer previous/next transport buttons.
    const inPicture = () => isInPicture(videoRef?.current);
    add("previoustrack", () => inPicture() ? skip(-1) : usePlayerStore.getState().previous());
    add("nexttrack", () => inPicture() ? skip(1) : usePlayerStore.getState().next());
    add("stop", () => {
      window.dispatchEvent(new Event("pawchive:save-progress"));
      usePlayerStore.getState().clear();
    });
    add("seekbackward", details => skip(-1, inPicture() ? undefined : details.seekOffset));
    add("seekforward", details => skip(1, inPicture() ? undefined : details.seekOffset));
    add("seekto", (details) => {
      if (details.seekTime !== undefined && details.seekTime !== null) {
        usePlayerStore.getState().seek(details.seekTime);
      }
    });

    return () => {
      for (const action of registered) unregister(action);
    };
  }, [videoRef]);

  useEffect(() => {
    if (!hasMediaSession()) return;
    try {
      navigator.mediaSession.playbackState = !item
        ? "none"
        : playing
          ? "playing"
          : "paused";
    } catch {
      // Playback state is optional.
    }
  }, [item, playing]);

  useEffect(() => {
    if (!hasMediaSession()) return;
    try {
      navigator.mediaSession.metadata = item
        ? new MediaMetadata({
            title: item.title || item.fileName,
            artist: item.creatorName,
            album: "Pawchive",
            artwork: item.artwork ? [{ src: item.artwork }] : [],
          })
        : null;
    } catch {
      // Media Session is optional.
    }
  }, [item]);
}
