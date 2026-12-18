import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "../../../shared/api";
import { invalidateDownloadCompletion } from "../../../shared/query/invalidation";
import { queryKeys } from "../../../shared/query/keys";
import type { DownloadRecord } from "../../../shared/types";
import { reconcileActive } from "./downloadEvents";

export function useDownloadReconciliation(offline: boolean) {
  const client = useQueryClient();
  useEffect(() => {
    if (offline) return;
    let stopped = false;
    let pending = false;
    const check = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const snapshot = await api.listDownloads(false, true);
        if (stopped) return;
        const key = queryKeys.downloads();
        const history = client.getQueryData<DownloadRecord[]>(key);
        if (!history) return;
        const next = reconcileActive(history, snapshot);
        if (!next) await invalidateDownloadCompletion(client);
        else if (next !== history) client.setQueryData(key, next);
      } catch {
        // Keep the last snapshot and retry on the next interval.
      } finally {
        pending = false;
      }
    };
    const timer = window.setInterval(check, 15_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [client, offline]);
}
