import { create } from "zustand";
import { createJSONStorage, persist, type PersistStorage, type StateStorage } from "zustand/middleware";
import { isPlayableMediaKind } from "./queue";
import type { QueueItem } from "../../../shared/types";

interface PlayerStore {
  queue: QueueItem[];
  currentId: string | null;
  playing: boolean;
  volume: number;
  lastAudibleVolume: number;
  muted: boolean;
  speed: number;
  expanded: boolean;
  currentTime: number;
  duration: number;
  buffered: number;
  playItems: (items: QueueItem[], startIndex?: number) => void;
  enqueue: (items: QueueItem[], playNow?: boolean) => void;
  remove: (id: string) => void;
  removeCreator: (service: string, creatorId: string) => void;
  move: (id: string, direction: -1 | 1) => void;
  toggle: () => void;
  play: () => void;
  pause: () => void;
  next: (automatic?: boolean) => void;
  previous: () => void;
  seek: (time: number) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  setSpeed: (speed: number) => void;
  setExpanded: (expanded: boolean) => void;
  setPosition: (time: number, duration: number) => void;
  setDuration: (duration: number) => void;
  setBuffered: (buffered: number) => void;
  setPlaying: (playing: boolean) => void;
  clearQueueKeepCurrent: () => void;
  clear: () => void;
}

const memoryStorage: StateStorage = (() => {
  const values = new Map<string, string>();
  return {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => {
      values.set(name, value);
    },
    removeItem: (name) => {
      values.delete(name);
    },
  };
})();

type SavedQueue = Pick<PlayerStore, "queue" | "currentId">;

// Compare immutable references before trimming or encoding the queue. Zustand
// calls setItem even for playback clock and buffering updates.
function queueStorage(): PersistStorage<SavedQueue> {
  const storage = createJSONStorage<SavedQueue>(playerStorage)!;
  let last: SavedQueue | undefined;
  return {
    getItem: storage.getItem,
    setItem(name, value) {
      const { queue, currentId } = value.state;
      if (last?.queue === queue && last.currentId === currentId) return;
      const result = storage.setItem(name, value);
      last = value.state;
      return result;
    },
    removeItem(name) {
      last = undefined;
      return storage.removeItem(name);
    },
  };
}

function playerStorage() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Private browsing or a restricted webview can deny localStorage.
  }
  return memoryStorage;
}

/**
 * Re-enqueueing the same media always builds fresh objects upstream. Reuse
 * the stored queue entry when it points at the same media so hooks keyed on
 * item identity (the player's load effect) do not reload and restart a file
 * that is already playing.
 */
function sameMediaSource(a: QueueItem, b: QueueItem): boolean {
  return (
    a.id === b.id &&
    a.offlineOnly === b.offlineOnly &&
    a.url === b.url &&
    (a.localPath ?? "") === (b.localPath ?? "") &&
    (a.downloadUrl ?? "") === (b.downloadUrl ?? "")
  );
}

function isStoredQueueItem(entry: unknown): entry is QueueItem {
  if (!entry || typeof entry !== "object") return false;
  const item = entry as Partial<QueueItem>;
  return (
    (item.offlineOnly === undefined || typeof item.offlineOnly === "boolean") &&
    typeof item.id === "string" &&
    typeof item.url === "string" &&
    typeof item.filePath === "string" &&
    typeof item.fileName === "string" &&
    typeof item.title === "string" &&
    typeof item.creatorName === "string" &&
    typeof item.service === "string" &&
    typeof item.creatorId === "string" &&
    typeof item.postId === "string" &&
    (item.mediaKind === "audio" || item.mediaKind === "video") &&
    (item.downloadUrl === undefined ||
      item.downloadUrl === null ||
      typeof item.downloadUrl === "string") &&
    (item.localPath === undefined ||
      item.localPath === null ||
      typeof item.localPath === "string") &&
    (item.artwork === null || typeof item.artwork === "string")
  );
}

/**
 * Items before the current item are already played. Drop them when saving and
 * hydrating so reopening Pawchive resumes at the current item instead of
 * restoring the whole history.
 */
export function trimPlayedQueue(
  queue: QueueItem[],
  currentId: string | null,
): QueueItem[] {
  const index = queue.findIndex((item) => item.id === currentId);
  return index > 0 ? queue.slice(index) : queue;
}

function savedQueueSelector() {
  let previous: QueueItem[] | undefined;
  let saved: SavedQueue | undefined;
  return ({ queue, currentId }: PlayerStore) => {
    if (!saved || queue !== previous || currentId !== saved.currentId) {
      previous = queue;
      saved = { queue: trimPlayedQueue(queue, currentId), currentId };
    }
    return saved;
  };
}

export const usePlayerStore = create<PlayerStore>()(
  persist(
    (set, get) => ({
  queue: [],
  currentId: null,
  playing: false,
  volume: 1,
  lastAudibleVolume: 1,
  muted: false,
  speed: 1,
  expanded: false,
  currentTime: 0,
  duration: 0,
  buffered: 0,

  playItems: (items, startIndex = 0) => {
    if (items.length === 0) return;
    const requested = items[Math.min(Math.max(startIndex, 0), items.length - 1)];
    const existing = new Map(get().queue.map((entry) => [entry.id, entry] as const));
    const playable = items
      .filter((entry) => isPlayableMediaKind(entry.mediaKind))
      .map((entry) => {
        const current = existing.get(entry.id);
        return current && sameMediaSource(current, entry) ? current : entry;
      });
    if (playable.length === 0) return;
    const requestedIndex = requested
      ? playable.findIndex((entry) => entry.id === requested.id)
      : -1;
    const item = playable[Math.max(requestedIndex, 0)];
    const sameItem = get().currentId === item.id;
    set({
      queue: playable,
      currentId: item.id,
      playing: true,
      ...(sameItem
        ? {}
        : {
            currentTime: 0,
            duration: 0,
            buffered: 0,
          }),
    });
  },

  enqueue: (items, playNow = false) => {
    const playable = items.filter((entry) =>
      isPlayableMediaKind(entry.mediaKind),
    );
    if (playable.length === 0) return;
    const existing = get().queue;
    const byId = new Map(existing.map((item) => [item.id, item]));
    for (const item of playable) {
      const current = byId.get(item.id);
      byId.set(
        item.id,
        current && sameMediaSource(current, item) ? current : item,
      );
    }
    const queue = [...byId.values()];
    const currentId = get().currentId;
    const target = playNow || !currentId ? playable[0] : null;
    const sameItem = target?.id === currentId;
    set({
      queue,
      ...(target
        ? {
            currentId: target.id,
            playing: true,
            ...(sameItem
              ? {}
              : { currentTime: 0, duration: 0, buffered: 0 }),
          }
        : {}),
    });
  },

  remove: (id) => {
    const { queue, currentId } = get();
    const index = queue.findIndex((item) => item.id === id);
    const nextQueue = queue.filter((item) => item.id !== id);
    let nextId = currentId;
    if (currentId === id) {
      nextId = nextQueue[Math.min(index, nextQueue.length - 1)]?.id ?? null;
    }
    set({
      queue: nextQueue,
      currentId: nextId,
      playing: nextId ? get().playing : false,
      ...(currentId === id
        ? { currentTime: 0, duration: 0, buffered: 0 }
        : {}),
    });
  },

  move: (id, direction) => {
    const queue = [...get().queue];
    const index = queue.findIndex((item) => item.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= queue.length) return;
    [queue[index], queue[target]] = [queue[target], queue[index]];
    set({ queue });
  },

  toggle: () => {
    if (!get().currentId) {
      const first = get().queue[0];
      if (first) set({ currentId: first.id, playing: true });
      return;
    }
    set((state) => ({ playing: !state.playing }));
  },

  play: () => set({ playing: true }),
  pause: () => set({ playing: false }),

  next: (automatic = false) => {
    const { queue, currentId, duration } = get();
    if (queue.length === 0) return;
    const index = queue.findIndex((item) => item.id === currentId);
    const nextIndex = index + 1;
    if (nextIndex >= queue.length) {
      set({
        playing: false,
        currentTime: automatic ? duration : get().currentTime,
      });
      return;
    }
    const item = queue[nextIndex];
    set({
      currentId: item.id,
      playing: true,
      currentTime: 0,
      duration: 0,
      buffered: 0,
    });
  },

  previous: () => {
    const { queue, currentId, currentTime } = get();
    if (queue.length === 0) return;
    if (queue.length === 1 || currentTime > 3) {
      get().seek(0);
      return;
    }
    const index = queue.findIndex((item) => item.id === currentId);
    const previousIndex = index <= 0 ? queue.length - 1 : index - 1;
    const item = queue[previousIndex];
    set({
      currentId: item.id,
      playing: true,
      currentTime: 0,
      duration: 0,
      buffered: 0,
    });
  },

  seek: (time) => {
    const duration = get().duration;
    const next = Math.min(Math.max(time, 0), duration > 0 ? duration : Math.max(time, 0));
    set({ currentTime: next });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("pawchive:seek", { detail: next }));
    }
  },

  setVolume: (volume) => {
    const next = Math.min(Math.max(volume, 0), 1);
    set((state) => ({
      volume: next,
      lastAudibleVolume: next > 0 ? next : state.lastAudibleVolume,
      muted: next === 0,
    }));
  },

  toggleMute: () =>
    set((state) => {
      // Unmuting from a zero-volume slider must restore an audible level;
      // otherwise the "Unmute" control appears to do nothing.
      if (state.muted && state.volume === 0) {
        return {
          muted: false,
          volume: state.lastAudibleVolume || 0.5,
        };
      }
      return { muted: !state.muted };
    }),

  setSpeed: (speed) => set({ speed }),

  setExpanded: (expanded) => set({ expanded }),

  setPosition: (currentTime, duration) => {
    set({
      currentTime: Number.isFinite(currentTime) ? currentTime : 0,
      duration: Number.isFinite(duration) && duration > 0 ? duration : get().duration,
    });
  },
  setDuration: (duration) =>
    set({ duration: Number.isFinite(duration) && duration > 0 ? duration : 0 }),

  setBuffered: (buffered) => set({ buffered }),

  setPlaying: (playing) => set({ playing }),

  removeCreator: (service, creatorId) =>
    set((state) => {
      const matches = (item: QueueItem) =>
        item.service.toLowerCase() === service.toLowerCase() &&
        item.creatorId.toLowerCase() === creatorId.toLowerCase();
      const queue = state.queue.filter((item) => !matches(item));
      if (queue.length === state.queue.length) return {};
      const currentId = queue.some((item) => item.id === state.currentId)
        ? state.currentId
        : queue[0]?.id ?? null;
      return {
        queue,
        currentId,
        playing: currentId ? state.playing : false,
        ...(currentId === state.currentId
          ? {}
          : { currentTime: 0, duration: 0, buffered: 0 }),
      };
    }),

      clearQueueKeepCurrent: () => {
        const { queue, currentId } = get();
        const current = queue.find((item) => item.id === currentId) ?? null;
        set({
          queue: current ? [current] : [],
          currentId: current?.id ?? null,
          playing: current ? get().playing : false,
          ...(current ? {} : { currentTime: 0, duration: 0, buffered: 0 }),
        });
      },

      clear: () =>
        set({
          queue: [],
          currentId: null,
          playing: false,
          currentTime: 0,
          duration: 0,
          buffered: 0,
        }),
    }),
    {
      name: "pawchive-player",
      storage: queueStorage(),
      partialize: savedQueueSelector(),
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<PlayerStore>;
        const savedQueue: unknown[] = Array.isArray(saved.queue)
          ? saved.queue
          : [];
        const queue = trimPlayedQueue(
          savedQueue.filter(isStoredQueueItem),
          saved.currentId ?? null,
        );
        const currentId = queue.some((entry) => entry.id === saved.currentId)
          ? saved.currentId ?? null
          : queue[0]?.id ?? null;
        return {
          ...current,
          queue,
          currentId,
          playing: false,
          expanded: false,
          currentTime: 0,
          duration: 0,
          buffered: 0,
        };
      },
    },
  ),
);

export function currentQueueItem(): QueueItem | null {
  const { queue, currentId } = usePlayerStore.getState();
  return queue.find((item) => item.id === currentId) ?? null;
}
