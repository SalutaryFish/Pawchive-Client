import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CalendarClock,
  Download,
  FolderOpen,
  ListPlus,
  ListX,
  LoaderCircle,
  RefreshCw,
  Search,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../shared/api";
import { errorMessage } from "../../../shared/lib/constants";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import { cn } from "../../../shared/lib/format";
import { OfflineLibrary } from "./OfflineLibrary";
import { DownloadRow } from "./DownloadRow";
import { CreatorDownloadDialog } from "./CreatorDownloadDialog";
import { DownloadSchedules } from "./DownloadSchedules";
import { useDownloadSchedules } from "../model/downloadSchedules";
import { queryKeys } from "../../../shared/query/keys";
import {
  invalidateDownloadCompletion,
  invalidateDownloads,
} from "../../../shared/query/invalidation";
import { useAppStore } from "../../../app/store";
import { isMobile } from "../../../shared/lib/platform";
import { PlaylistPicker } from "../../playlists/ui/PlaylistPicker";
import { Button, ConfirmDialog, EmptyState } from "../../../shared/ui";
import type { PlaylistItemInput } from "../../../shared/types";

const DOWNLOAD_CHUNK = 80;
let savedDownloadsVisible = DOWNLOAD_CHUNK;

type StatusFilter = "all" | "active" | "completed" | "failed" | "cancelled" | "paused";
type MediaFilter = "all" | "image" | "video" | "audio" | "file";
type DownloadSort = "newest" | "oldest" | "largest" | "name";

const STATUS_LABELS: Record<StatusFilter, string> = {
  all: "All",
  active: "Active",
  completed: "Completed",
  paused: "Paused",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function DownloadsPage() {
  const queryClient = useQueryClient();
  const toast = useAppStore((state) => state.toast);
  const reportError = useAppStore((state) => state.reportError);
  const blockedCreators = useAppStore(
    (state) => state.settings.blockedCreators ?? [],
  );
  const [offline, setOffline] = useState(() => !navigator.onLine);
  const [creatorDownloadOpen, setCreatorDownloadOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [playlistItems, setPlaylistItems] = useState<PlaylistItemInput[]>([]);
  const [playlistOpen, setPlaylistOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>("all");
  const [sort, setSort] = useState<DownloadSort>("newest");
  const [visibleCount, setVisibleCount] = useState(savedDownloadsVisible);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const schedules = useDownloadSchedules();

  useEffect(() => {
    savedDownloadsVisible = visibleCount;
  }, [visibleCount]);

  const concurrency = useQuery({
    queryKey: queryKeys.downloadConcurrency(),
    queryFn: () => api.downloadConcurrency(),
    networkMode: "always",
  });
  const changeConcurrency = useMutation({
    networkMode: "always",
    mutationFn: (limit: number) => api.downloadConcurrency(limit),
    onSuccess: value => { queryClient.setQueryData(queryKeys.downloadConcurrency(), value); },
    onError: error => reportError(error, "Could not change download limit"),
  });

  const downloads = useQuery({
    enabled: !offline,
    queryKey: queryKeys.downloads(),
    queryFn: () => api.listDownloads(),
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.some(
        (item) => item.status === "queued" || item.status === "downloading",
      )
        ? 3_000
        : false;
    },
    staleTime: 15_000,
  });

  const clearAll = useMutation({
    mutationFn: () => api.clearAllDownloads(),
    onSuccess: (count) => {
      toast(
        "success",
        "Download list cleared",
        `${count} item${count === 1 ? "" : "s"} removed. Files stay on disk.`,
      );
      void invalidateDownloadCompletion(queryClient);
    },
    onError: (error) => reportError(error, "Could not clear all downloads"),
  });

  const openFolder = useMutation({
    mutationFn: () => api.openDownloadsFolder(),
    onError: (error) => reportError(error, "Could not open downloads folder"),
  });

  const allItems = useMemo(
    () =>
      (downloads.data ?? []).filter(
        (item) =>
          !isCreatorBlocked(blockedCreators, item.service, item.creatorId),
      ),
    [blockedCreators, downloads.data],
  );
  const activeItems = useMemo(
    () =>
      allItems.filter(
        (item) => item.status === "queued" || item.status === "downloading",
      ),
    [allItems],
  );
  const completedItems = useMemo(
    () => allItems.filter((item) => item.status === "completed"),
    [allItems],
  );
  const failedItems = useMemo(
    () =>
      allItems.filter(
        (item) => item.status === "failed",
      ),
    [allItems],
  );

  const retryFailed = useMutation({
    mutationFn: async () => {
      const items = [...failedItems];
      let retried = 0;
      let failed = 0;
      for (const item of items) {
        try {
          await api.retryDownload(item.id);
          retried += 1;
        } catch {
          failed += 1;
        }
      }
      return { retried, failed };
    },
    onSuccess: ({ retried, failed }) => {
      toast(
        retried > 0 ? "success" : "error",
        retried > 0 ? "Retrying downloads" : "Could not retry downloads",
        retried > 0
          ? `${retried} failed download${retried === 1 ? "" : "s"} requeued${
              failed > 0 ? ` · ${failed} could not be retried` : ""
            }.`
          : "None of the failed downloads could be requeued.",
      );
      void invalidateDownloads(queryClient);
    },
    onError: (error) =>
      reportError(error, "Could not retry failed downloads"),
  });
  const searchText = search.trim().toLowerCase();
  const hasFilters =
    searchText.length > 0 || statusFilter !== "all" || mediaFilter !== "all";

  const filteredItems = useMemo(() => {
    const matches = allItems.filter((item) => {
      if (searchText) {
        const haystack = `${item.title} ${item.fileName} ${item.creatorName}`.toLowerCase();
        if (!haystack.includes(searchText)) return false;
      }
      if (statusFilter === "active") {
        if (item.status !== "queued" && item.status !== "downloading") {
          return false;
        }
      } else if (statusFilter === "completed") {
        if (item.status !== "completed") return false;
      } else if (statusFilter === "failed" || statusFilter === "cancelled" || statusFilter === "paused") {
        if (item.status !== statusFilter) {
          return false;
        }
      }
      if (mediaFilter === "image" && item.mediaKind !== "image") return false;
      if (mediaFilter === "video" && item.mediaKind !== "video") return false;
      if (mediaFilter === "audio" && item.mediaKind !== "audio") return false;
      if (
        mediaFilter === "file" &&
        item.mediaKind !== "document" &&
        item.mediaKind !== "other"
      ) {
        return false;
      }
      return true;
    });
    return [...matches].sort((left, right) => {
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
    });
  }, [allItems, mediaFilter, searchText, sort, statusFilter]);

  const visibleItems = filteredItems.slice(0, visibleCount);

  useEffect(() => {
    setVisibleCount(DOWNLOAD_CHUNK);
  }, [mediaFilter, search, sort, statusFilter]);

  const addAllToPlaylist = () => {
    const entries = completedItems.map((record): PlaylistItemInput => {
      let mediaPath = record.url;
      try {
        const url = new URL(record.url);
        if (url.pathname.startsWith("/data/")) {
          mediaPath = decodeURIComponent(url.pathname)
            .replace(/^\/data\/?/, "")
            .replace(/^\/+/, "");
        }
      } catch {
        // Keep the full URL as a unique playlist key if parsing fails.
      }
      return {
        service: record.service,
        creatorId: record.creatorId,
        postId: record.postId,
        mediaPath,
        mediaUrl: record.url,
        title: record.title || record.fileName,
        creatorName: record.creatorName,
        thumbnailUrl:
          record.thumbnailUrl ??
          (record.mediaKind === "image" ? record.url : null),
        mediaKind: record.mediaKind,
      };
    });
    setPlaylistItems(entries);
    setPlaylistOpen(true);
  };

  useEffect(() => {
    if (visibleCount >= filteredItems.length) return;
    const sentinel = sentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((count) =>
            Math.min(count + DOWNLOAD_CHUNK, filteredItems.length),
          );
        }
      },
      {
        root: document.getElementById("main-scroll"),
        rootMargin: "600px 0px",
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [filteredItems.length, visibleCount]);

  const clearFilters = () => {
    setSearch("");
    setStatusFilter("all");
    setMediaFilter("all");
  };

  if (offline) return <OfflineLibrary onClose={() => setOffline(false)} />;

  return (
    <div className="mx-auto max-w-5xl pb-10">
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-xs text-muted">
            Simultaneous downloads
            <select value={concurrency.data ?? 1} disabled={changeConcurrency.isPending || !concurrency.data}
              className="rounded-lg border border-line bg-base p-2 text-ink"
              onChange={event => changeConcurrency.mutate(Number(event.target.value))}>
              {[1, 2, 3, 4].map(n => <option key={n}>{n}</option>)}
            </select>
          </label>
          <Button size="sm" variant="secondary" onClick={() => setOffline(true)}>Offline library</Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => setCreatorDownloadOpen(true)}
          >
            <Users className="h-3.5 w-3.5" /> Choose creator
          </Button>
          <Button
            variant="secondary"
            size="sm"
            aria-label="Scheduled downloads"
            onClick={() => setSchedulesOpen(true)}
          >
            <CalendarClock className="h-3.5 w-3.5" /> Schedules
            {schedules.length > 0 ? (
              <span className="rounded-full bg-accent/12 px-1.5 py-0.5 text-[9px] font-semibold text-accent">
                {schedules.length}
              </span>
            ) : null}
          </Button>
          {!isMobile ? (
            <Button
              variant="secondary"
              size="sm"
              loading={openFolder.isPending}
              onClick={() => openFolder.mutate()}
            >
              <FolderOpen className="h-3.5 w-3.5" /> Open folder
            </Button>
          ) : null}
        </div>
      </div>

      <DownloadSchedules
        open={schedulesOpen}
        onClose={() => setSchedulesOpen(false)}
      />

      {downloads.isLoading ? (
        <div className="flex justify-center py-12">
          <LoaderCircle className="h-6 w-6 animate-spin text-accent" />
        </div>
      ) : downloads.isError ? (
        <EmptyState
          icon={AlertCircle}
          title="Could not load downloads"
          message={errorMessage(downloads.error)}
          action={
            <Button variant="secondary" onClick={() => void downloads.refetch()}>
              Try again
            </Button>
          }
        />
      ) : allItems.length === 0 ? (
        <EmptyState
          icon={Download}
          title="No downloads yet"
          message="Choose a creator or download a post or playlist to build your offline library."
        />
      ) : (
        <>
          <section className="rounded-xl2 border border-line/70 bg-card/40 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-52 flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search downloads…"
                  spellCheck={false}
                  className="h-9 w-full rounded-lg border border-line bg-base pl-9 pr-3 text-xs text-ink outline-none transition placeholder:text-dim focus:border-accent/70"
                />
              </div>
              <select
                value={mediaFilter}
                onChange={(event) =>
                  setMediaFilter(event.target.value as MediaFilter)
                }
                aria-label="Filter by media type"
                className="h-9 rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
              >
                <option value="all">All media</option>
                <option value="image">Images</option>
                <option value="video">Video</option>
                <option value="audio">Audio</option>
                <option value="file">Files</option>
              </select>
              <select
                value={sort}
                onChange={(event) =>
                  setSort(event.target.value as DownloadSort)
                }
                aria-label="Sort downloads"
                className="h-9 rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="largest">Largest first</option>
                <option value="name">Name</option>
              </select>
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ["all", allItems.length],
                    ["active", activeItems.length],
                    ["completed", completedItems.length],
                    ["failed", failedItems.length],
                    ["paused", allItems.filter(row => row.status === "paused").length],
                    ["cancelled", allItems.filter(row => row.status === "cancelled").length],
                  ] as Array<[StatusFilter, number]>
                ).map(([value, count]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setStatusFilter(value)}
                    aria-pressed={statusFilter === value}
                    className={cn(
                      "rounded-md px-2 py-1 text-[10px] font-medium transition",
                      statusFilter === value
                        ? "bg-accent/12 text-accent"
                        : "text-muted hover:bg-elevated hover:text-ink",
                    )}
                  >
                    {STATUS_LABELS[value]} {count}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={completedItems.length === 0}
                  onClick={addAllToPlaylist}
                >
                  <ListPlus className="h-3.5 w-3.5" /> Add completed
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={failedItems.length === 0}
                  loading={retryFailed.isPending}
                  onClick={() => retryFailed.mutate()}
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Retry failed
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={allItems.length === 0}
                  loading={clearAll.isPending}
                  onClick={() => setConfirmClearAll(true)}
                >
                  <ListX className="h-3.5 w-3.5" /> Clear all
                </Button>
              </div>
            </div>
          </section>

          <div className="mb-2 mt-5 flex items-center justify-between gap-2">
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-accent/80">
              {filteredItems.length} download
              {filteredItems.length === 1 ? "" : "s"}
            </p>
            {hasFilters ? (
              <button
                type="button"
                onClick={clearFilters}
                className="text-[10px] text-muted transition hover:text-ink"
              >
                Clear filters
              </button>
            ) : null}
          </div>

          {filteredItems.length === 0 ? (
            <EmptyState
              icon={Search}
              title="No downloads match"
              message="Try a different search, media type or status filter."
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <div className="space-y-2">
              {visibleItems.map((record) => (
                <DownloadRow key={record.id} record={record} />
              ))}
              {visibleCount < filteredItems.length ? (
                <div ref={sentinelRef} className="h-px" aria-hidden="true" />
              ) : null}
            </div>
          )}
        </>
      )}

      <CreatorDownloadDialog
        open={creatorDownloadOpen}
        onClose={() => setCreatorDownloadOpen(false)}
      />
      <PlaylistPicker
        open={playlistOpen}
        items={playlistItems}
        onClose={() => setPlaylistOpen(false)}
      />

      <ConfirmDialog
        open={confirmClearAll}
        title="Clear all downloads?"
        message="This removes every download record from Pawchive. Files already downloaded stay on disk, and in-progress downloads are cancelled. This cannot be undone."
        confirmLabel="Clear all"
        danger
        onConfirm={() => clearAll.mutate()}
        onClose={() => setConfirmClearAll(false)}
      />
    </div>
  );
}
