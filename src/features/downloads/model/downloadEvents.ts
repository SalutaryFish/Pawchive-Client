import type { DownloadRecord } from "../../../shared/types";

/**
 * Merge a download progress event into the cached download list. Progress
 * events are partial in practice, so existing fields are preserved. A record
 * that is not in the cache yet is prepended, matching the previous behavior.
 */
export function mergeDownloadProgress(
  records: DownloadRecord[] | undefined,
  update: DownloadRecord,
): DownloadRecord[] | undefined {
  return mergeDownloadProgressBatch(records, [update]);
}

function mergeRecord(
  current: DownloadRecord,
  update: DownloadRecord,
): DownloadRecord {
  return {
    ...current,
    ...update,
    thumbnailUrl: update.thumbnailUrl ?? current.thumbnailUrl,
  };
}

/**
 * Merge several progress events with one copy of the list. The result is the
 * same as merging them one by one: unknown records are prepended, the latest
 * first, and untouched records keep their identity so memoized rows skip.
 */
export function mergeDownloadProgressBatch(
  records: DownloadRecord[] | undefined,
  updates: DownloadRecord[],
): DownloadRecord[] | undefined {
  if (!records || updates.length === 0) return records;
  const positions = new Map<string, number>();
  records.forEach((record, index) => positions.set(record.id, index));
  const next = records.slice();
  const added = new Map<string, DownloadRecord>();
  for (const update of updates) {
    const index = positions.get(update.id);
    if (index !== undefined) {
      next[index] = mergeRecord(next[index], update);
      continue;
    }
    const pending = added.get(update.id);
    added.set(update.id, pending ? mergeRecord(pending, update) : update);
  }
  if (added.size === 0) return next;
  return [...[...added.values()].reverse(), ...next];
}

/**
 * Collect progress events and deliver the latest state of each download at
 * most once per interval. The backend emits every ~220 ms for each active
 * transfer; patching the query cache per event re-filtered and re-sorted the
 * whole Downloads list many times per second with parallel downloads.
 */
export function createProgressBatcher(
  deliver: (updates: DownloadRecord[]) => void,
  intervalMs = 250,
) {
  const pending = new Map<string, DownloadRecord>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    timer = null;
    if (pending.size === 0) return;
    const updates = [...pending.values()];
    pending.clear();
    deliver(updates);
  };
  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    push(update: DownloadRecord) {
      const current = pending.get(update.id);
      pending.set(update.id, current ? mergeRecord(current, update) : update);
      if (timer === null) timer = setTimeout(run, intervalMs);
    },
    /** Deliver pending updates now, for example before a refetch. */
    flush() {
      stop();
      run();
    },
    cancel() {
      stop();
      pending.clear();
    },
  };
}

/** A missing or new active ID may indicate a missed queue or completion event.
 * Return null to reconcile history. Never rewind progress with an older poll.
 */
export function reconcileActive(history: DownloadRecord[], snapshot: DownloadRecord[]) {
  const active = new Map(snapshot.map((row) => [row.id, row]));
  let next = history;
  for (let index = 0; index < history.length; index++) {
    const row = history[index];
    if (row.status !== "queued" && row.status !== "downloading") continue;
    const update = active.get(row.id);
    if (!update) return null;
    active.delete(row.id);
    if (update.updatedAt < row.updatedAt || update.downloadedBytes < row.downloadedBytes ||
        (row.status === "downloading" && update.status === "queued")) continue;
    if (update.downloadedBytes === row.downloadedBytes && update.status === row.status &&
        update.totalBytes === row.totalBytes) continue;
    if (next === history) next = history.slice();
    next[index] = { ...update, thumbnailUrl: update.thumbnailUrl ?? row.thumbnailUrl };
  }
  return active.size ? null : next;
}
