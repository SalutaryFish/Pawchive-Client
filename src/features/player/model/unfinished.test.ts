import { beforeEach, expect, it, vi } from "vitest";
import { readUnfinished, saveUnfinished } from "./unfinished";
import { canFloat, togglePicture } from "./picture";
import type { QueueItem } from "../../../shared/types";

const item: QueueItem = {
  id: "42", service: "patreon", creatorId: "1", postId: "2", title: "Film", creatorName: "Ada",
  url: "https://example.org/movie.mp4", filePath: "movie.mp4", fileName: "movie.mp4",
  mediaKind: "video", artwork: null,
};
beforeEach(() => localStorage.clear());
it("keeps one unfinished entry and drops completed or signed media", () => {
  saveUnfinished(item, 8, 60);
  saveUnfinished(item, 30, 60);
  expect(readUnfinished().map(x => x.position)).toEqual([30]);
  saveUnfinished(item, 59, 60);
  saveUnfinished({...item, url: item.url + "?signature=secret"}, 20, 60);
  expect(readUnfinished()).toEqual([]);
});
it("limits the unfinished shelf and ignores damaged records", () => {
  for (let i = 0; i < 25; i++) {
    saveUnfinished({ ...item, id: String(i), filePath: i + ".mp4" }, 20, 90);
  }
  expect(readUnfinished()).toHaveLength(20);
  expect(readUnfinished()[0].item.id).toBe("24");
  localStorage.setItem("pawchive-unfinished-v1", "[null]");
  expect(readUnfinished()).toEqual([]);
});
it("supports WebKit picture-in-picture and returning inline", async () => {
  const video = Object.assign(document.createElement("video"), {
    webkitSupportsPresentationMode: () => true,
    webkitSetPresentationMode: vi.fn(),
    webkitPresentationMode: "inline",
  });
  expect(canFloat(video)).toBe(true);
  await togglePicture(video);
  expect(video.webkitSetPresentationMode).toHaveBeenCalledWith("picture-in-picture");
  video.webkitPresentationMode = "picture-in-picture";
  await togglePicture(video);
  expect(video.webkitSetPresentationMode).toHaveBeenLastCalledWith("inline");
});
