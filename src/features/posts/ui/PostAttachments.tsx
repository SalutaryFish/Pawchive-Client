import {
  AlertTriangle,
  Download,
  ExternalLink,
  FileText,
  ListMusic,
  ListPlus,
  LoaderCircle,
  Lock,
} from "lucide-react";
import type { Attachment } from "../../../shared/types";
import { cn } from "../../../shared/lib/format";
import { Badge, IconButton, SectionHeader } from "../../../shared/ui";
import { MediaThumbnail } from "../../media/ui/MediaThumbnail";
import { AttachmentMeta } from "./AttachmentMeta";
import { iconForMediaKind } from "../../../shared/lib/mediaOptions";

export function PostAttachments({
  count,
  images,
  playable,
  documents,
  disabled,
  isAttachmentDisabled,
  onViewImage,
  onPlay,
  onQueue,
  onAddToPlaylist,
  onDownload,
  onOpenFile,
  onUnlock,
}: {
  count: number;
  images: Attachment[];
  playable: Attachment[];
  documents: Attachment[];
  disabled: boolean;
  /** Per-attachment block for an unimported post, without dimming the rest. */
  isAttachmentDisabled?: (attachment: Attachment) => boolean;
  onViewImage: (index: number) => void;
  onPlay: (attachment: Attachment) => void;
  onQueue: (attachment: Attachment) => void;
  onAddToPlaylist: (attachment: Attachment) => void;
  onDownload: (attachment: Attachment) => void;
  onOpenFile: (attachment: Attachment) => void;
  onUnlock: (attachment: Attachment) => void;
}) {
  if (count === 0) return null;
  const blocked = (attachment: Attachment) =>
    disabled || isAttachmentDisabled?.(attachment) === true;
  return (
    <section
      aria-disabled={disabled || undefined}
      inert={disabled || undefined}
      className={cn(
        "mt-7",
        disabled && "pointer-events-none select-none opacity-40",
      )}
    >
      <SectionHeader
        eyebrow={`${count} attachment${count === 1 ? "" : "s"}`}
      />

      {images.length > 0 ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {images.map((attachment) => {
            const resolving = attachment.resolving === true;
            const unavailable = attachment.unavailable === true;
            const blockedAttachment = blocked(attachment);
            return (
            <div
              key={attachment.path}
              aria-busy={resolving}
              data-unavailable={unavailable ? "true" : undefined}
              data-disabled={blockedAttachment ? "true" : undefined}
              className={cn(
                "group relative aspect-[4/3] overflow-hidden rounded-lg border border-line/70 bg-elevated/60",
                (unavailable || blockedAttachment) && "opacity-60",
              )}
            >
              <button
                type="button"
                disabled={resolving || unavailable || blockedAttachment}
                onClick={() =>
                  onViewImage(
                    images.findIndex((entry) => entry.path === attachment.path),
                  )
                }
                className="block h-full w-full text-left disabled:cursor-wait"
              >
                {unavailable ? (
                  <span className="grid h-full w-full place-items-center gap-2 text-muted">
                    <AlertTriangle className="h-7 w-7" />
                    <span className="text-[9px] uppercase tracking-wider">
                      Unavailable
                    </span>
                  </span>
                ) : resolving ? (
                  <span className="grid h-full w-full place-items-center gap-2 text-muted">
                    <LoaderCircle className="h-7 w-7 animate-spin" />
                    <span className="text-[9px] uppercase tracking-wider">
                      Loading…
                    </span>
                  </span>
                ) : (
                  <MediaThumbnail
                    kind="image"
                    thumbnailUrl={attachment.locked ? null : attachment.thumbnailUrl}
                    mediaUrl={attachment.locked ? null : attachment.url}
                    localPath={attachment.localPath}
                    className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                  />
                )}
                {!unavailable && attachment.locked ? (
                  <span className="absolute left-2 top-2 z-10 inline-flex items-center gap-1 rounded border border-favorite/40 bg-black/75 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-favorite">
                    <Lock className="h-3 w-3" /> Locked
                  </span>
                ) : null}
                <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-2.5 pb-2 pt-6">
                  <span className="block truncate text-[10px] text-white/80">
                    {attachment.name}
                  </span>
                  <AttachmentMeta
                    attachment={attachment}
                    className="text-white/45"
                  />
                </span>
              </button>
              {!resolving && !unavailable && !blockedAttachment ? (
                <div className="touch-visible absolute right-2 top-2 flex gap-1 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100">
                  <IconButton
                    label={`Add ${attachment.name} to playlist`}
                    icon={ListPlus}
                    size="sm"
                    className="bg-black/60 text-white hover:bg-accent hover:text-black"
                    onClick={() => onAddToPlaylist(attachment)}
                  />
                  {!attachment.previewOnly ? (
                    <IconButton
                      label={`Download ${attachment.name}`}
                      icon={Download}
                      size="sm"
                      className="bg-black/60 text-white hover:bg-accent hover:text-black"
                      onClick={() => onDownload(attachment)}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
            );
          })}
        </div>
      ) : null}

      {playable.length > 0 ? (
        <div className="mt-3 space-y-2">
          {playable.map((attachment) => {
            const resolving = attachment.resolving === true;
            const unavailable = attachment.unavailable === true;
            const blockedAttachment = blocked(attachment);
            const Icon = unavailable
              ? AlertTriangle
              : resolving
                ? LoaderCircle
                : attachment.locked
                  ? Lock
                  : iconForMediaKind(attachment.kind);
            return (
              <div
                key={attachment.path}
                aria-busy={resolving}
                data-unavailable={unavailable ? "true" : undefined}
                data-disabled={blockedAttachment ? "true" : undefined}
                className={cn(
                  "group flex w-full items-center gap-3 rounded-lg border border-line/70 bg-base/20 px-3 py-2.5 transition hover:border-accent/30 hover:bg-base/40",
                  (unavailable || blockedAttachment) && "opacity-60",
                )}
              >
                <button
                  type="button"
                  disabled={resolving || unavailable || blockedAttachment}
                  onClick={() => onPlay(attachment)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-wait"
                >
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent">
                    <Icon className={cn("h-4 w-4", resolving && "animate-spin")} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-xs font-bold text-ink">
                        {attachment.name}
                      </span>
                      {unavailable ? (
                        <Badge tone="danger" className="shrink-0 gap-1">
                          <AlertTriangle className="h-3 w-3" /> Unavailable
                        </Badge>
                      ) : attachment.locked ? (
                        <Badge tone="warning" className="shrink-0 gap-1">
                          <Lock className="h-3 w-3" /> Locked
                        </Badge>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block text-[9px] uppercase tracking-wider text-muted">
                      {unavailable
                        ? "file unavailable"
                        : resolving
                          ? "loading provider info…"
                          : attachment.locked
                            ? "password protected"
                            : attachment.kind}
                      {attachment.previewOnly ? " · preview only" : ""}
                    </span>
                    <AttachmentMeta attachment={attachment} />
                  </span>
                </button>
                <div className="flex items-center gap-0.5">
                  {blockedAttachment ? null : unavailable ? null : resolving ? (
                    <span className="px-2 text-[9px] text-muted">Loading…</span>
                  ) : attachment.locked ? (
                    <IconButton
                      label="Unlock link"
                      icon={Lock}
                      size="sm"
                      onClick={() => onUnlock(attachment)}
                    />
                  ) : (
                    <>
                      <IconButton
                        label="Add to queue"
                        icon={ListMusic}
                        size="sm"
                        onClick={() => onQueue(attachment)}
                      />
                      <IconButton
                        label="Add to playlist"
                        icon={ListPlus}
                        size="sm"
                        onClick={() => onAddToPlaylist(attachment)}
                      />
                      {!attachment.previewOnly ? (
                        <IconButton
                          label="Download"
                          icon={Download}
                          size="sm"
                          onClick={() => onDownload(attachment)}
                        />
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {documents.length > 0 ? (
        <div className="mt-3 space-y-2">
          {documents.map((attachment) => {
            const resolving = attachment.resolving === true;
            const unavailable = attachment.unavailable === true;
            const blockedAttachment = blocked(attachment);
            return (
              <div
                key={attachment.path}
                aria-busy={resolving}
                data-unavailable={unavailable ? "true" : undefined}
                data-disabled={blockedAttachment ? "true" : undefined}
                className={cn(
                  "flex w-full items-center gap-3 rounded-lg border border-line/70 bg-base/20 px-3 py-2.5 transition hover:border-accent/30 hover:bg-base/40",
                  (unavailable || blockedAttachment) && "opacity-60",
                )}
              >
                <button
                  type="button"
                  disabled={resolving || unavailable || blockedAttachment}
                  onClick={() => onOpenFile(attachment)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-wait"
                >
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-white/5 text-muted">
                    {unavailable ? (
                      <AlertTriangle className="h-4 w-4" />
                    ) : resolving ? (
                      <LoaderCircle className="h-4 w-4 animate-spin" />
                    ) : attachment.locked ? (
                      <Lock className="h-4 w-4" />
                    ) : (
                      <FileText className="h-4 w-4" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-xs font-bold text-ink">
                        {attachment.name}
                      </span>
                      {unavailable ? (
                        <Badge tone="danger" className="shrink-0 gap-1">
                          <AlertTriangle className="h-3 w-3" /> Unavailable
                        </Badge>
                      ) : attachment.locked ? (
                        <Badge tone="warning" className="shrink-0 gap-1">
                          <Lock className="h-3 w-3" /> Locked
                        </Badge>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block text-[9px] uppercase tracking-wider text-muted">
                      {unavailable
                        ? "file unavailable"
                        : resolving
                          ? "loading provider info…"
                          : attachment.locked
                            ? "password protected"
                            : attachment.kind}
                    </span>
                    <AttachmentMeta attachment={attachment} />
                  </span>
                  {unavailable ? (
                    <AlertTriangle className="h-3.5 w-3.5 text-muted" />
                  ) : resolving ? (
                    <LoaderCircle className="h-3.5 w-3.5 animate-spin text-muted" />
                  ) : attachment.locked ? (
                    <Lock className="h-3.5 w-3.5 text-favorite" />
                  ) : (
                    <ExternalLink className="h-3.5 w-3.5 text-muted" />
                  )}
                </button>
                {blockedAttachment ? null : unavailable ? null : resolving ? null : attachment.locked ? (
                  <IconButton
                    label="Unlock link"
                    icon={Lock}
                    size="sm"
                    onClick={() => onUnlock(attachment)}
                  />
                ) : !attachment.previewOnly ? (
                  <IconButton
                    label="Download"
                    icon={Download}
                    size="sm"
                    onClick={() => onDownload(attachment)}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
