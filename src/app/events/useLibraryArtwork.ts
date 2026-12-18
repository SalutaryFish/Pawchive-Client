import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { queryClient } from "../../shared/lib/queryClient";
import { queryKeys } from "../../shared/query/keys";
import { invalidatePlaylistList } from "../../shared/query/invalidation";
import type { DownloadRecord, LibraryArtwork, PlaylistItem } from "../../shared/types";

export function applyArtwork<T extends DownloadRecord | PlaylistItem>(
  rows: T[] | undefined,
  artwork: LibraryArtwork[],
) {
  if (!rows) return rows;
  const byId = new Map<string, LibraryArtwork>();
  for (const cover of artwork) {
    for (const id of cover.ids) byId.set(id, cover);
  }
  return rows.map((row) => {
    const cover = byId.get(String(row.id));
    if (row.thumbnailUrl || !cover || row.service !== cover.service ||
        row.creatorId !== cover.creatorId || row.postId !== cover.postId) return row;
    return { ...row, thumbnailUrl: cover.thumbnailUrl };
  });
}

export function useLibraryArtwork() {
  useEffect(() => {
    let disposed = false;
    const subscription = listen<LibraryArtwork[]>("library://artwork", async ({ payload }) => {
      if (disposed || !payload.length) return;
      const { playlistId } = payload[0];
      // A cached post can produce artwork before the original IPC response.
      // Let that response populate the cache before merging the event.
      const queryKey = playlistId == null ? queryKeys.downloads() : queryKeys.playlistItems(playlistId);
      const query = queryClient.getQueryCache().find({ queryKey, exact: true });
      if (query?.state.fetchStatus === "fetching") {
        await query.promise?.catch(() => undefined);
        if (disposed) return;
      }
      if (playlistId == null) {
        queryClient.setQueryData<DownloadRecord[]>(queryKeys.downloads(), (rows) =>
          applyArtwork(rows, payload));
      } else {
        queryClient.setQueryData<PlaylistItem[]>(queryKeys.playlistItems(playlistId), (rows) =>
          applyArtwork(rows, payload));
        void invalidatePlaylistList(queryClient);
      }
    });
    return () => {
      disposed = true;
      void subscription.then((stop) => stop());
    };
  }, []);
}
