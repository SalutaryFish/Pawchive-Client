import { useEffect } from "react";
import { api } from "../api";

// The player and image viewer can stay mounted together. Publish the whole
// snapshot in order so an older release cannot replace a newer selection.
const views = new Map<symbol, string>();
let pending = Promise.resolve();

function syncViews() {
  pending = pending.then(() => api.setActiveMedia([...new Set(views.values())]))
    .catch(() => {
      // Keep the next view change usable even if the bridge was unavailable.
      console.warn("Could not update active media links");
    });
}

export function useMediaLease(source: string | null) {
  useEffect(() => {
    if (!source || !/^http:\/\/127\.0\.0\.1(?::\d+)?\/media\//.test(source)) return;
    const view = Symbol();
    views.set(view, source);
    syncViews();
    return () => {
      views.delete(view);
      syncViews();
    };
  }, [source]);
}
