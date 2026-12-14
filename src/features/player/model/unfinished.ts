import type { QueueItem } from "../../../shared/types";
import { isStoredQueueItem } from "./store";
import { playbackProgressKey } from "./queue";

const KEY = "pawchive-unfinished-v1";
export const unfinishedChanged = "pawchive:unfinished";
export type Unfinished = {
  item: QueueItem;
  position: number;
  duration: number;
  saved: number;
};

function stable(url: string) {
  if (!url || /[?#]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch { return false; }
}

export function readUnfinished(): Unfinished[] {
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows.filter(({ item, saved, position, duration }) =>
      saved > Date.now() - 180 * 86400000 &&
      isStoredQueueItem(item) && stable(item.url) && !item.artwork && !item.downloadUrl &&
      Number.isFinite(position) && Number.isFinite(duration) && position > 5 && position < duration - 8
    ).slice(0, 20);
  } catch { return []; }
}

function store(rows: Unfinished[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(rows.slice(0, 20)));
    window.dispatchEvent(new Event(unfinishedChanged));
  } catch { /* SQLite progress remains available if storage is full. */ }
}

export function forgetUnfinished(key: string) {
  store(readUnfinished().filter(row => playbackProgressKey(row.item) !== key));
}

export function saveUnfinished(item: QueueItem, position: number, duration: number) {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return;
  const key = playbackProgressKey(item);
  const rows = readUnfinished().filter(row => playbackProgressKey(row.item) !== key);
  // Never copy signed URLs, provider keys, or transient artwork to this index.
  if (position > 5 && position < duration - 8 && stable(item.url) &&
      !/[?#]/.test(item.filePath + item.id) && !item.url.includes("127.0.0.1")) {
    rows.unshift({ item: { ...item, artwork: null, downloadUrl: null },
      position, duration, saved: Date.now() });
  }
  store(rows);
}
