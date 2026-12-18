import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "../../shared/lib/queryClient";
import { queryKeys } from "../../shared/query/keys";
import type { LibraryArtwork, PlaylistItem } from "../../shared/types";
import { useLibraryArtwork } from "./useLibraryArtwork";

let receive: (event: { payload: LibraryArtwork[] }) => void;
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, handler: typeof receive) => {
    receive = handler;
    return () => {};
  },
}));

afterEach(() => queryClient.clear());

it("merges fast artwork after the list arrives and preserves existing or unrelated rows", async () => {
  const item: PlaylistItem = {
    id: 1, playlistId: 9, service: "patreon", creatorId: "42", postId: "10",
    mediaPath: "a.mp4", mediaUrl: "https://example.org/a.mp4", title: "A",
    creatorName: "Artist", thumbnailUrl: null, mediaKind: "video", addedAt: 0,
  };
  const queryKey = queryKeys.playlistItems(9);
  renderHook(useLibraryArtwork);
  let finish!: (rows: PlaylistItem[]) => void;
  const loading = queryClient.fetchQuery({
    queryKey, queryFn: () => new Promise<PlaylistItem[]>((resolve) => { finish = resolve; }),
  });
  receive({ payload: [{
    playlistId: 9, service: "patreon", creatorId: "42", postId: "10",
    ids: ["1", "2", "3"], thumbnailUrl: "cover.jpg",
  }] });
  finish([item, { ...item, id: 2, thumbnailUrl: "original.jpg" }, { ...item, id: 3, postId: "12" }]);
  await loading;
  await waitFor(() => expect(queryClient.getQueryData<PlaylistItem[]>(queryKey)
    ?.map(row => row.thumbnailUrl)).toEqual(["cover.jpg", "original.jpg", null]));
});
