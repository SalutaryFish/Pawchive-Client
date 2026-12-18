import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { queryClient } from "../../shared/lib/queryClient";
import { queryKeys } from "../../shared/query/keys";
import {
  invalidateDownloadCompletion,
  invalidateDownloads,
} from "../../shared/query/invalidation";
import { useAppStore } from "../store";
import {
  createProgressBatcher,
  mergeDownloadProgressBatch,
} from "../../features/downloads/model/downloadEvents";
import type { DownloadRecord } from "../../shared/types";

/** Patch the cached download list from background download events. */
export function useDownloadEvents() {
  const toast = useAppStore((state) => state.toast);

  useEffect(() => {
    let disposed = false;
    let unlistenProgress: (() => void) | undefined;
    let unlistenComplete: (() => void) | undefined;
    let unlistenError: (() => void) | undefined;
    // Progress events fire several times per second per active download.
    // Patch the cached list instead of refetching it, and coalesce the
    // events so the Downloads page recomputes at most a few times a second.
    const progress = createProgressBatcher((updates) => {
      queryClient.setQueryData<DownloadRecord[]>(
        queryKeys.downloads(),
        (records) => mergeDownloadProgressBatch(records, updates),
      );
    });
    void listen<DownloadRecord>("download://progress", (event) => {
      const updated = event.payload;
      if (!updated?.id) return;
      progress.push(updated);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenProgress = fn;
    });
    void listen<DownloadRecord>("download://complete", () => {
      // Apply buffered progress before the refetch so an older progress
      // tick cannot land after the completed record.
      progress.flush();
      // Completion is visible in the Downloads page. Avoid one toast per file
      // when a post or playlist queues dozens of downloads.
      void invalidateDownloadCompletion(queryClient);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenComplete = fn;
    });
    void listen<DownloadRecord>("download://error", (event) => {
      progress.flush();
      toast(
        "error",
        "Download failed",
        event.payload.error ?? event.payload.fileName,
      );
      void invalidateDownloads(queryClient);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenError = fn;
    });
    return () => {
      disposed = true;
      progress.cancel();
      unlistenProgress?.();
      unlistenComplete?.();
      unlistenError?.();
    };
  }, [toast]);
}
