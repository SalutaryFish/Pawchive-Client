import type { DownloadRecord } from "../../../shared/types";

export type MediaFilter = "all" | "image" | "video" | "audio" | "file";
export type DownloadSort = "newest" | "oldest" | "largest" | "name";

export function matchesMedia(row: DownloadRecord, filter: MediaFilter) {
  if (filter === "file") return row.mediaKind === "document" || row.mediaKind === "other";
  return filter === "all" || row.mediaKind === filter;
}

export function compareDownloads(sort: DownloadSort) {
  return (left: DownloadRecord, right: DownloadRecord) => {
    if (sort === "oldest") return left.createdAt - right.createdAt;
    if (sort === "largest") {
      return (
        (right.totalBytes ?? right.downloadedBytes) -
        (left.totalBytes ?? left.downloadedBytes)
      );
    }
    if (sort === "name") {
      return (left.title || left.fileName).localeCompare(
        right.title || right.fileName,
      );
    }
    return right.createdAt - left.createdAt;
  };
}
