import { useAppStore } from "../../../app/store";
import { usePlayerStore } from "./store";

export function skip(direction: -1 | 1, seconds = useAppStore.getState().settings.skipSeconds) {
  const state = usePlayerStore.getState();
  if (Number.isFinite(seconds) && seconds > 0) {
    state.seek(state.currentTime + direction * seconds);
  }
}
