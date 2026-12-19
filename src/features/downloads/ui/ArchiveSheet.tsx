import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FileArchive,
  FileText,
  Film,
  FolderOpen,
  LoaderCircle,
  Music2,
  Play,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { errorMessage } from "../../../shared/lib/constants";
import { formatBytes } from "../../../shared/lib/format";
import { queryKeys } from "../../../shared/query/keys";
import type {
  ArchiveEntry,
  Attachment,
  DownloadRecord,
  QueueItem,
} from "../../../shared/types";
import { Button, Modal } from "../../../shared/ui";
import { ImageViewer } from "../../media/ui/ImageViewer";
import { MediaThumbnail } from "../../media/ui/MediaThumbnail";
import { usePlayerStore } from "../../player/model/store";
import { compareNames } from "../model/library";

function folderOf(entry: ArchiveEntry): string {
  const index = entry.relativePath.lastIndexOf("/");
  return index < 0 ? "" : entry.relativePath.slice(0, index);
}

function archiveAttachment(entry: ArchiveEntry): Attachment {
  return {
    name: entry.name,
    path: entry.path ?? entry.relativePath,
    url: "",
    thumbnailUrl: null,
    kind: "image",
    provider: "pawchive",
    ext: entry.name.split(".").pop() ?? "",
    previewOnly: false,
    localPath: entry.path,
  };
}

function archiveQueueItem(record: DownloadRecord, entry: ArchiveEntry): QueueItem {
  return {
    id: `archive:${record.id}:${entry.relativePath}`,
    url: record.url,
    localPath: entry.path,
    filePath: entry.path ?? "",
    fileName: entry.name,
    mediaKind: entry.mediaKind,
    title: entry.name,
    creatorName: record.creatorName,
    artwork: null,
    service: record.service,
    creatorId: record.creatorId,
    postId: record.postId,
    // Files inside an archive only exist on this device.
    offlineOnly: true,
  };
}

/**
 * Browse a downloaded zip. Before extraction it lists the entries; after
 * extraction images open in the viewer and audio or video plays from disk.
 */
export function ArchiveSheet({
  record,
  onClose,
}: {
  record: DownloadRecord;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const reportError = useAppStore((state) => state.reportError);
  const enqueue = usePlayerStore((state) => state.enqueue);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const listing = useQuery({
    queryKey: queryKeys.archive(record.id),
    queryFn: () => api.listArchive(record.id),
    networkMode: "always",
    staleTime: 60_000,
  });
  const extract = useMutation({
    networkMode: "always",
    mutationFn: () => api.extractArchive(record.id),
    onSuccess: (value) => queryClient.setQueryData(queryKeys.archive(record.id), value),
    onError: (error) => reportError(error, "Could not extract the zip file"),
  });

  const entries = useMemo(
    () =>
      [...(listing.data?.entries ?? [])].sort((left, right) =>
        compareNames(left.relativePath, right.relativePath),
      ),
    [listing.data?.entries],
  );
  const extracted = listing.data?.extracted ?? false;
  const images = useMemo(
    () => (extracted ? entries.filter((entry) => entry.mediaKind === "image" && entry.path) : []),
    [entries, extracted],
  );
  const imageAttachments = useMemo(() => images.map(archiveAttachment), [images]);
  const media = entries.filter(
    (entry) => entry.mediaKind === "video" || entry.mediaKind === "audio",
  );
  const others = entries.filter(
    (entry) => entry.mediaKind !== "image" && entry.mediaKind !== "video" && entry.mediaKind !== "audio",
  );
  const folders = useMemo(() => {
    const groups = new Map<string, ArchiveEntry[]>();
    for (const entry of images) {
      const folder = folderOf(entry);
      groups.set(folder, [...(groups.get(folder) ?? []), entry]);
    }
    return [...groups.entries()];
  }, [images]);

  const play = (entry: ArchiveEntry, all: boolean) => {
    if (!entry.path) return;
    const ready = media.filter((item) => item.path);
    const ordered = all
      ? [entry, ...ready.filter((item) => item !== entry)]
      : [entry];
    enqueue(ordered.map((item) => archiveQueueItem(record, item)), true);
  };

  const summary = listing.data
    ? `${entries.length} file${entries.length === 1 ? "" : "s"} · ${formatBytes(listing.data.totalBytes)}`
    : "";

  return (
    <>
      <Modal
        open={viewerIndex === null}
        onClose={onClose}
        title={record.fileName}
        description={summary || "Zip file"}
        wide
      >
        {listing.isLoading ? (
          <div className="flex justify-center py-10">
            <LoaderCircle className="h-6 w-6 animate-spin text-accent" />
          </div>
        ) : listing.isError ? (
          <div className="space-y-3 py-4 text-center">
            <p className="text-xs text-danger">{errorMessage(listing.error)}</p>
            <Button size="sm" variant="secondary" onClick={() => void listing.refetch()}>
              Try again
            </Button>
          </div>
        ) : !extracted ? (
          <div className="space-y-4">
            <div className="rounded-xl2 border border-line/70 bg-base/60 p-4 text-center">
              <FileArchive className="mx-auto h-8 w-8 text-accent" />
              <p className="mt-2 text-xs text-muted">
                Extract the zip into a folder beside it to view its images
                and play its videos here. It uses about{" "}
                {formatBytes(listing.data?.totalBytes ?? 0)} more storage.
              </p>
              <Button
                className="mt-3"
                loading={extract.isPending}
                onClick={() => extract.mutate()}
              >
                <FolderOpen className="h-4 w-4" /> Extract to browse
              </Button>
            </div>
            <EntryList entries={entries.slice(0, 300)} />
            {entries.length > 300 ? (
              <p className="text-center text-[10px] text-dim">
                and {entries.length - 300} more
              </p>
            ) : null}
          </div>
        ) : (
          <div className="space-y-5">
            {listing.data?.skipped ? (
              <p className="rounded-lg bg-white/5 px-3 py-2 text-[10px] text-muted">
                {listing.data.skipped} unsafe or system entr
                {listing.data.skipped === 1 ? "y was" : "ies were"} skipped.
              </p>
            ) : null}
            {folders.map(([folder, items]) => (
              <section key={folder || "root"}>
                {folders.length > 1 || folder ? (
                  <p className="mb-2 truncate text-[10px] font-semibold uppercase tracking-[0.14em] text-accent/80">
                    {folder || "Top level"} · {items.length}
                  </p>
                ) : null}
                <div className="grid grid-cols-3 gap-1 sm:grid-cols-5">
                  {items.map((entry) => (
                    <button
                      key={entry.relativePath}
                      type="button"
                      aria-label={`View ${entry.name}`}
                      onClick={() => setViewerIndex(images.indexOf(entry))}
                      className="aspect-square overflow-hidden rounded-md bg-elevated outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
                    >
                      <MediaThumbnail
                        kind="image"
                        localPath={entry.path}
                        className="h-full w-full rounded-none"
                      />
                    </button>
                  ))}
                </div>
              </section>
            ))}
            {media.length > 0 ? (
              <section>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-accent/80">
                    Video and audio · {media.length}
                  </p>
                  {media.length > 1 ? (
                    <Button size="sm" variant="secondary" onClick={() => play(media[0], true)}>
                      <Play className="h-3.5 w-3.5" /> Play all
                    </Button>
                  ) : null}
                </div>
                <div className="space-y-1">
                  {media.map((entry) => (
                    <button
                      key={entry.relativePath}
                      type="button"
                      onClick={() => play(entry, false)}
                      aria-label={`Play ${entry.name}`}
                      className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-white/5"
                    >
                      {entry.mediaKind === "video" ? (
                        <Film className="h-4 w-4 shrink-0 text-accent" />
                      ) : (
                        <Music2 className="h-4 w-4 shrink-0 text-accent" />
                      )}
                      <span className="min-w-0 flex-1 truncate text-xs text-ink">
                        {entry.relativePath}
                      </span>
                      <span className="shrink-0 text-[10px] tabular-nums text-dim">
                        {formatBytes(entry.size)}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            ) : null}
            {others.length > 0 ? (
              <section>
                <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-accent/80">
                  Other files · {others.length}
                </p>
                <EntryList entries={others} />
                <p className="mt-2 text-[10px] text-dim">
                  Open these from the Files app in the archive&apos;s folder.
                </p>
              </section>
            ) : null}
            {entries.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted">This zip file is empty.</p>
            ) : null}
          </div>
        )}
      </Modal>
      {viewerIndex !== null && imageAttachments[viewerIndex] ? (
        <ImageViewer
          offlineOnly
          images={imageAttachments}
          index={viewerIndex}
          onIndexChange={setViewerIndex}
          onClose={() => setViewerIndex(null)}
          subtitle={record.fileName}
        />
      ) : null}
    </>
  );
}

function EntryList({ entries }: { entries: ArchiveEntry[] }) {
  return (
    <ul className="divide-y divide-line/50 rounded-lg border border-line/60">
      {entries.map((entry) => (
        <li key={entry.relativePath} className="flex items-center gap-3 px-3 py-2">
          {entry.mediaKind === "video" ? (
            <Film className="h-3.5 w-3.5 shrink-0 text-muted" />
          ) : entry.mediaKind === "audio" ? (
            <Music2 className="h-3.5 w-3.5 shrink-0 text-muted" />
          ) : (
            <FileText className="h-3.5 w-3.5 shrink-0 text-muted" />
          )}
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink">
            {entry.relativePath}
          </span>
          <span className="shrink-0 text-[10px] tabular-nums text-dim">
            {formatBytes(entry.size)}
          </span>
        </li>
      ))}
    </ul>
  );
}
