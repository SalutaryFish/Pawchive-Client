import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ExternalLink,
  FileArchive,
  FileText,
  Film,
  LoaderCircle,
  Music2,
  Play,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import { serviceLabel } from "../../../shared/lib/constants";
import { cn, formatBytes, formatRelative } from "../../../shared/lib/format";
import { goBack, navigate } from "../../../shared/lib/router";
import { invalidateDownloadCompletion } from "../../../shared/query/invalidation";
import type { Attachment, DownloadRecord, Service } from "../../../shared/types";
import { Button, ConfirmDialog, EmptyState, IconButton } from "../../../shared/ui";
import { CreatorAvatar } from "../../creators/ui/CreatorVisuals";
import { attachmentFromDownload, queueItemFromDownload } from "../../media/model/attachments";
import { ImageViewer } from "../../media/ui/ImageViewer";
import { MediaThumbnail } from "../../media/ui/MediaThumbnail";
import { isPlayableMediaKind } from "../../player/model/queue";
import { usePlayerStore } from "../../player/model/store";
import {
  buildLibrary,
  creatorKey,
  filterPosts,
  imagesAcrossPosts,
  isArchive,
  matchesLibraryFilter,
  type LibraryFilter,
  type PostGroup,
} from "../model/library";
import { useRevealMore } from "../model/useRevealMore";
import { ArchiveSheet } from "./ArchiveSheet";
import { NO_CREATOR, plural, useLibraryRecords } from "./Library";

type View = "posts" | "media";

const FILTERS: Array<[LibraryFilter, string]> = [
  ["all", "All"],
  ["image", "Images"],
  ["video", "Videos"],
  ["audio", "Audio"],
  ["archive", "Zips"],
  ["file", "Files"],
];

function viewerAttachment(record: DownloadRecord): Attachment {
  // Read the file on disk first; keep only a real thumbnail as placeholder.
  // The subtitle carries the post title, so name each image by its file.
  return {
    ...attachmentFromDownload(record, null, true),
    name: record.fileName,
    thumbnailUrl: record.thumbnailUrl,
  };
}

async function deleteAll(ids: string[]): Promise<{ deleted: number; failed: number }> {
  let deleted = 0;
  let failed = 0;
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        await api.deleteDownload(id);
        deleted += 1;
      } catch {
        failed += 1;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { deleted, failed };
}

export function CreatorLibrary({ service, creatorId }: { service: string; creatorId: string }) {
  const queryClient = useQueryClient();
  const toast = useAppStore((state) => state.toast);
  const reportError = useAppStore((state) => state.reportError);
  const blocked = useAppStore((state) => state.settings.blockedCreators ?? []);
  const enqueue = usePlayerStore((state) => state.enqueue);
  const records = useLibraryRecords();
  const [view, setView] = useState<View>("posts");
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [viewer, setViewer] = useState<number | null>(null);
  const [archive, setArchive] = useState<DownloadRecord | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; ids: string[]; leave: boolean } | null>(null);

  const id = creatorId === NO_CREATOR ? "" : creatorId;
  const creator = useMemo(
    () =>
      buildLibrary(records.data ?? [], {
        isBlocked: (svc, cid) => isCreatorBlocked(blocked, svc, cid),
      }).find((group) => group.key === creatorKey(service, id)),
    [blocked, id, records.data, service],
  );
  const posts = useMemo(() => filterPosts(creator?.posts ?? [], filter), [creator, filter]);
  const counts = useMemo(() => {
    const files = creator?.posts.flatMap((post) => post.files) ?? [];
    return Object.fromEntries(
      FILTERS.map(([value]) => [value, files.filter((file) => matchesLibraryFilter(file, value)).length]),
    ) as Record<LibraryFilter, number>;
  }, [creator]);
  const images = useMemo(() => imagesAcrossPosts(posts), [posts]);
  const imageAttachments = useMemo(() => images.map(({ record }) => viewerAttachment(record)), [images]);
  const mediaGrid = useMemo(
    () =>
      posts
        .flatMap((post) => post.files)
        .filter((file) => filter !== "all" || file.mediaKind === "image" || file.mediaKind === "video"),
    [filter, posts],
  );
  const reveal = useRevealMore(view === "posts" ? posts.length : mediaGrid.length, view === "posts" ? 12 : 90, `${view}|${filter}`);

  const remove = useMutation({
    networkMode: "always",
    mutationFn: ({ ids }: { ids: string[]; leave: boolean }) => deleteAll(ids),
    onSuccess: ({ deleted, failed }, { leave }) => {
      toast(
        failed ? "error" : "success",
        `Deleted ${plural(deleted, "file")}`,
        failed ? `${plural(failed, "file")} could not be deleted.` : undefined,
      );
      void invalidateDownloadCompletion(queryClient);
      if (leave && !failed) goBack({ name: "downloads" });
    },
    onError: (error) => reportError(error, "Could not delete downloads"),
  });

  const open = (record: DownloadRecord) => {
    if (record.mediaKind === "image") {
      const index = images.findIndex((item) => item.record.id === record.id);
      if (index >= 0) setViewer(index);
      return;
    }
    if (isArchive(record)) {
      setArchive(record);
      return;
    }
    if (isPlayableMediaKind(record.mediaKind)) {
      enqueue([queueItemFromDownload(record)], true);
      return;
    }
    toast("info", "Open this file from the Files app", record.fileName);
  };

  const playAll = (post: PostGroup) => {
    const items = post.files.filter((file) => isPlayableMediaKind(file.mediaKind)).map(queueItemFromDownload);
    if (items.length) enqueue(items, true);
  };

  if (records.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <LoaderCircle className="h-6 w-6 animate-spin text-accent" />
      </div>
    );
  }
  if (!creator) {
    return (
      <EmptyState
        icon={FileText}
        title="No downloads from this creator"
        message="They may have been deleted or the creator is blocked."
        action={<Button variant="secondary" onClick={() => goBack({ name: "downloads" })}>Back to library</Button>}
      />
    );
  }

  const allIds = creator.posts.flatMap((post) => post.files.map((file) => file.id));

  return (
    <div className="mx-auto max-w-5xl space-y-4 pb-10">
      <header className="flex items-center gap-3">
        {creator.creatorId ? (
          <CreatorAvatar service={creator.service as Service} id={creator.creatorId} name={creator.name} size="md" />
        ) : null}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-bold text-ink">{creator.name}</h2>
          <p className="mt-0.5 text-[10px] text-muted">
            {creator.creatorId ? `${serviceLabel(creator.service)} · ` : ""}
            {plural(creator.posts.length, "post")} · {plural(creator.fileCount, "file")} · {formatBytes(creator.bytes)}
          </p>
        </div>
        {creator.creatorId ? (
          <IconButton
            label="Open creator profile"
            icon={ExternalLink}
            onClick={() => navigate({ name: "creator", service: creator.service, creatorId: creator.creatorId })}
          />
        ) : null}
        <IconButton
          label="Delete all downloads from this creator"
          icon={Trash2}
          onClick={() => setConfirm({ title: `Delete all ${plural(allIds.length, "file")} from ${creator.name}?`, ids: allIds, leave: true })}
        />
      </header>

      {remove.isPending ? (
        <p role="status" className="flex items-center gap-2 rounded-lg bg-white/5 px-3 py-2 text-xs text-muted">
          <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> Deleting…
        </p>
      ) : null}

      <div className="flex rounded-lg border border-line bg-base p-0.5" role="tablist" aria-label="Library view">
        {(["posts", "media"] as View[]).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={view === value}
            onClick={() => setView(value)}
            className={cn(
              "h-9 flex-1 rounded-md text-xs font-semibold transition",
              view === value ? "bg-elevated text-ink" : "text-muted",
            )}
          >
            {value === "posts" ? "Posts" : "All media"}
          </button>
        ))}
      </div>

      <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1" aria-label="Filter files">
        {FILTERS.filter(([value]) => value === "all" || counts[value] > 0).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
            className={cn(
              "shrink-0 rounded-full border px-3 py-1.5 text-[11px] font-medium transition",
              filter === value
                ? "border-accent/50 bg-accent/12 text-accent"
                : "border-line text-muted hover:text-ink",
            )}
          >
            {label} {counts[value]}
          </button>
        ))}
      </div>

      {view === "posts" ? (
        <div className="space-y-5">
          {posts.slice(0, reveal.count).map((post) => (
            <PostSection
              key={post.key}
              post={post}
              onOpen={open}
              onPlayAll={() => playAll(post)}
              onOpenPost={
                post.postId && creator.creatorId
                  ? () => navigate({ name: "post", service: creator.service, creatorId: creator.creatorId, postId: post.postId })
                  : undefined
              }
              onDelete={() => setConfirm({ title: `Delete ${plural(post.files.length, "file")} from “${post.title}”?`, ids: post.files.map((file) => file.id), leave: false })}
            />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-1 sm:grid-cols-5">
          {mediaGrid.slice(0, reveal.count).map((record) => (
            <Tile key={record.id} record={record} onOpen={open} />
          ))}
        </div>
      )}
      {reveal.more ? <div ref={reveal.sentinelRef} className="h-px" aria-hidden="true" /> : null}

      {viewer !== null && imageAttachments[viewer] ? (
        <ImageViewer
          images={imageAttachments}
          index={viewer}
          onIndexChange={setViewer}
          onClose={() => setViewer(null)}
          subtitle={images[viewer]?.post.title}
        />
      ) : null}
      {archive ? <ArchiveSheet record={archive} onClose={() => setArchive(null)} /> : null}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ""}
        message="The files are deleted from this device and removed from your downloads. Extracted zip folders are deleted too. This cannot be undone."
        confirmLabel="Delete"
        danger
        onConfirm={() => confirm && remove.mutate({ ids: confirm.ids, leave: confirm.leave })}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
}

function PostSection({
  post,
  onOpen,
  onPlayAll,
  onOpenPost,
  onDelete,
}: {
  post: PostGroup;
  onOpen: (record: DownloadRecord) => void;
  onPlayAll: () => void;
  onOpenPost?: () => void;
  onDelete: () => void;
}) {
  const playable = post.files.filter((file) => isPlayableMediaKind(file.mediaKind)).length;
  return (
    <section aria-label={post.title}>
      <div className="mb-2 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="line-clamp-2 text-xs font-bold text-ink">{post.title}</h3>
          <p className="mt-0.5 text-[10px] text-dim">
            {plural(post.files.length, "file")} · {formatBytes(post.bytes)} · {formatRelative(post.latest)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {playable > 0 ? (
            <IconButton label={`Play all from ${post.title}`} icon={Play} onClick={onPlayAll} />
          ) : null}
          {onOpenPost ? (
            <IconButton label={`Open post ${post.title}`} icon={ExternalLink} onClick={onOpenPost} />
          ) : null}
          <IconButton label={`Delete ${post.title}`} icon={Trash2} onClick={onDelete} />
        </div>
      </div>
      <div className="grid grid-cols-3 gap-1 sm:grid-cols-5">
        {post.files.map((record) => (
          <Tile key={record.id} record={record} onOpen={onOpen} />
        ))}
      </div>
    </section>
  );
}

function Tile({ record, onOpen }: { record: DownloadRecord; onOpen: (record: DownloadRecord) => void }) {
  const visual = record.mediaKind === "image" || record.mediaKind === "video";
  const archive = isArchive(record);
  const Icon = archive ? FileArchive : record.mediaKind === "audio" ? Music2 : record.mediaKind === "video" ? Film : FileText;
  const verb = record.mediaKind === "image" ? "View" : archive ? "Open" : isPlayableMediaKind(record.mediaKind) ? "Play" : "Show";
  return (
    <button
      type="button"
      onClick={() => onOpen(record)}
      aria-label={`${verb} ${record.fileName}`}
      className="relative aspect-square overflow-hidden rounded-md bg-elevated text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
    >
      {visual ? (
        <MediaThumbnail
          kind={record.mediaKind}
          localPath={record.filePath}
          thumbnailUrl={record.thumbnailUrl}
          className="h-full w-full rounded-none"
        />
      ) : (
        <span className="flex h-full w-full flex-col items-center justify-center gap-1.5 p-2 text-center">
          <Icon className={cn("h-6 w-6", archive ? "text-accent" : "text-muted")} />
          <span className="line-clamp-2 break-all text-[10px] leading-tight text-ink">{record.fileName}</span>
        </span>
      )}
      {record.mediaKind === "video" ? (
        <span className="pointer-events-none absolute bottom-1 right-1 grid h-6 w-6 place-items-center rounded-full bg-black/60 text-white">
          <Play className="h-3 w-3" />
        </span>
      ) : null}
      {archive ? (
        <span className="pointer-events-none absolute left-1 top-1 rounded bg-accent/90 px-1 text-[9px] font-bold uppercase text-base">
          zip
        </span>
      ) : null}
    </button>
  );
}
