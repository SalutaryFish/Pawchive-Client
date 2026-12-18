import { describe, expect, it, vi } from "vitest";
import type { DownloadRecord } from "../../../shared/types";
import {
  createProgressBatcher,
  mergeDownloadProgress,
  mergeDownloadProgressBatch,
  reconcileActive,
} from "./downloadEvents";

function record(id: string, downloadedBytes = 0): DownloadRecord {
  return {
    id,
    url: `https://example.com/${id}`,
    filePath: `/tmp/${id}`,
    fileName: id,
    mediaKind: "video",
    title: id,
    creatorName: "Artist",
    service: "patreon",
    creatorId: "creator",
    postId: "post",
    playlistId: null,
    thumbnailUrl: null,
    totalBytes: 100,
    downloadedBytes,
    status: "downloading",
    error: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("download progress merging", () => {
  it("patches an existing record and preserves other fields", () => {
    const current = [record("a", 10), record("b", 20)];
    const result = mergeDownloadProgress(current, {
      ...record("a", 40),
      title: "Updated",
    });
    expect(result?.[0]).toMatchObject({ id: "a", downloadedBytes: 40, title: "Updated" });
    expect(result?.[1]).toMatchObject({ id: "b", downloadedBytes: 20 });
    expect(current[0].downloadedBytes).toBe(10);
  });

  it("prepends unknown records and leaves a missing cache untouched", () => {
    expect(mergeDownloadProgress([], record("new", 5))).toEqual([
      record("new", 5),
    ]);
    expect(mergeDownloadProgress(undefined, record("new", 5))).toBeUndefined();
  });
});

it("requests a history refresh only when active membership changes", () => {
  const history = [{...record("done"), status: "completed" as const}, record("active",50)];
  expect(reconcileActive(history, [])).toBeNull();
  expect(reconcileActive(history, [record("new")])).toBeNull();
  expect(reconcileActive(history, [record("active",40)])).toBe(history);
  const next = reconcileActive(history,[record("active",75)]);
  expect(next?.[0]).toBe(history[0]);
  expect(next?.[1].downloadedBytes).toBe(75);
});

describe("download progress batching", () => {
  it("merges several updates into one list copy and keeps untouched rows", () => {
    const untouched = record("c", 5);
    const current = [record("a", 10), record("b", 20), untouched];
    const next = mergeDownloadProgressBatch(current, [
      { ...record("a", 40) },
      { ...record("new", 1) },
      { ...record("b", 60) },
    ]);
    expect(next?.map((row) => [row.id, row.downloadedBytes])).toEqual([
      ["new", 1],
      ["a", 40],
      ["b", 60],
      ["c", 5],
    ]);
    expect(next?.[3]).toBe(untouched);
    expect(mergeDownloadProgressBatch(undefined, [record("a")])).toBeUndefined();
  });

  it("delivers the latest update per download once per interval", () => {
    vi.useFakeTimers();
    try {
      const flushed: DownloadRecord[][] = [];
      const batcher = createProgressBatcher((updates) => flushed.push(updates), 250);
      batcher.push(record("a", 10));
      batcher.push({ ...record("b", 5), thumbnailUrl: "https://example.com/b.jpg" });
      batcher.push(record("a", 30));
      batcher.push(record("b", 9));
      expect(flushed).toHaveLength(0);
      vi.advanceTimersByTime(250);
      expect(flushed).toHaveLength(1);
      expect(flushed[0].map((row) => [row.id, row.downloadedBytes])).toEqual([
        ["a", 30],
        ["b", 9],
      ]);
      expect(flushed[0][1].thumbnailUrl).toBe("https://example.com/b.jpg");

      batcher.push(record("a", 50));
      batcher.flush();
      expect(flushed).toHaveLength(2);
      vi.advanceTimersByTime(500);
      expect(flushed).toHaveLength(2);

      batcher.push(record("a", 60));
      batcher.cancel();
      vi.advanceTimersByTime(500);
      expect(flushed).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
