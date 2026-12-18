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
  if (!records) return records;
  const index = records.findIndex((record) => record.id === update.id);
  if (index === -1) return [update, ...records];
  const next = records.slice();
  next[index] = { ...next[index], ...update, thumbnailUrl: update.thumbnailUrl ?? next[index].thumbnailUrl };
  return next;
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
