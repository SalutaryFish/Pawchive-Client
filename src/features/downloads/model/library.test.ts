import { describe, expect, it } from "vitest";
import type { DownloadRecord } from "../../../shared/types";
import {
  buildLibrary,
  filterPosts,
  imagesAcrossPosts,
  isArchive,
  matchesLibraryFilter,
} from "./library";

function file(overrides: Partial<DownloadRecord>): DownloadRecord {
  return {
    id: "id",
    url: "https://file.example.org/data/x",
    filePath: "/downloads/x",
    fileName: "x.jpg",
    mediaKind: "image",
    title: "Post",
    creatorName: "Ada",
    service: "patreon",
    creatorId: "1",
    postId: "p1",
    playlistId: null,
    thumbnailUrl: null,
    totalBytes: 100,
    downloadedBytes: 100,
    status: "completed",
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("download library", () => {
  const records = [
    file({ id: "a2", fileName: "page_10.jpg", postId: "p1", title: "Comic", createdAt: 10 }),
    file({ id: "a1", fileName: "page_2.jpg", postId: "p1", title: "Comic", createdAt: 10 }),
    file({ id: "a3", fileName: "clip.mp4", mediaKind: "video", postId: "p2", title: "Clip", createdAt: 30, totalBytes: 900 }),
    file({ id: "z", fileName: "pack.zip", mediaKind: "document", postId: "p2", title: "Clip", createdAt: 30 }),
    file({ id: "b1", creatorId: "2", creatorName: "Bea", postId: "q1", title: "Sketch", createdAt: 20 }),
    file({ id: "loose", creatorId: "", creatorName: "", postId: "", service: "patreon", title: "Song", fileName: "song.mp3", mediaKind: "audio", createdAt: 5 }),
    file({ id: "busy", status: "downloading", createdAt: 99 }),
  ];

  it("groups completed files by creator and post, newest first", () => {
    const library = buildLibrary(records);
    expect(library.map((creator) => creator.name)).toEqual(["Ada", "Bea", "Other downloads"]);
    const ada = library[0];
    expect(ada.fileCount).toBe(4);
    expect(ada.bytes).toBe(100 + 100 + 900 + 100);
    expect(ada.posts.map((post) => post.title)).toEqual(["Clip", "Comic"]);
    // Files in a post keep natural name order for pages.
    expect(ada.posts[1].files.map((record) => record.fileName)).toEqual(["page_2.jpg", "page_10.jpg"]);
    expect(ada.preview.map((record) => record.id)).toEqual(["a1", "a2"]);
    expect(library.flatMap((creator) => creator.posts.flatMap((post) => post.files)).some((record) => record.id === "busy")).toBe(false);
  });

  it("sorts by name or size, searches and skips blocked creators", () => {
    expect(buildLibrary(records, { sort: "name" }).map((creator) => creator.name)).toEqual(["Ada", "Bea", "Other downloads"]);
    expect(buildLibrary(records, { sort: "size" })[0].name).toBe("Ada");
    expect(buildLibrary(records, { query: "sketch" }).map((creator) => creator.name)).toEqual(["Bea"]);
    expect(
      buildLibrary(records, { isBlocked: (service, id) => service === "patreon" && id === "1" })
        .map((creator) => creator.name),
    ).toEqual(["Bea", "Other downloads"]);
  });

  it("filters media kinds and archives and lists images across posts", () => {
    expect(isArchive({ fileName: "Pack.ZIP" })).toBe(true);
    expect(matchesLibraryFilter(records[3], "archive")).toBe(true);
    expect(matchesLibraryFilter(records[3], "file")).toBe(false);
    const ada = buildLibrary(records)[0];
    expect(filterPosts(ada.posts, "video").map((post) => post.files.map((record) => record.id))).toEqual([["a3"]]);
    expect(imagesAcrossPosts(ada.posts).map(({ record, post }) => `${post.title}:${record.fileName}`)).toEqual([
      "Comic:page_2.jpg",
      "Comic:page_10.jpg",
    ]);
  });
});
