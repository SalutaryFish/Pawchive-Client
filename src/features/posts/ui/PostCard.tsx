import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FileText,
  Film,
  Headphones,
  Layers,
  LoaderCircle,
  Play,
} from "lucide-react";
import { memo, useEffect, useRef, useState, type RefObject } from "react";
import { queryKeys } from "../../../shared/query/keys";
import { cn, formatDate } from "../../../shared/lib/format";
import { activate } from "../../../shared/lib/a11y";
import { useInView } from "../../../shared/lib/useInView";
import { navigate } from "../../../shared/lib/router";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import { usePlayerStore } from "../../player/model/store";
import { iconForMediaKind } from "../../../shared/lib/mediaOptions";
import { queueItemFromAttachment } from "../../player/model/queue";
import {
  actionableMedia,
  imageMedia,
  loadPostMedia,
} from "../model/postMedia";
import type { PostSummary } from "../../../shared/types";
import { Skeleton } from "../../../shared/ui";
import {
  NotImportedBadge,
  ServiceBadge,
} from "../../creators/ui/CreatorVisuals";
import { ExceedsLimitBadge } from "./PostVisuals";

/**
 * Normal cards never create an IntersectionObserver or a query observer.
 * Popular cards and cloud-drive-info cards use the in-view enrichment child,
 * so a feed can render every known post before provider metadata arrives.
 */
// Card instances share one player, so only the latest request may start playback.
let latestPlayRequest: AbortController | undefined;

export const PostCard = memo(function PostCard({
  post,
  enrichMedia = false,
  resolveDriveInfo = false,
}: {
  post: PostSummary;
  enrichMedia?: boolean;
  resolveDriveInfo?: boolean;
}) {
  const needsEnrichment =
    post.attachmentCount > 0 &&
    ((enrichMedia && (post.mediaKinds?.length ?? 0) === 0) ||
      (resolveDriveInfo && post.mediaPending === true));
  return needsEnrichment ? (
    <EnrichedPostCard post={post} resolveDriveInfo={resolveDriveInfo} />
  ) : (
    <PostCardBody post={post} />
  );
});

function EnrichedPostCard({
  post,
  resolveDriveInfo,
}: {
  post: PostSummary;
  resolveDriveInfo: boolean;
}) {
  const hideUnavailable = useAppStore(
    (state) => state.settings.hideUnavailablePosts,
  );
  const { ref: cardRef, inView } = useInView<HTMLElement>();
  const mediaInfo = useQuery({
    queryKey: resolveDriveInfo
      ? queryKeys.resolvedPostSummary(post.service, post.user, post.id)
      : queryKeys.postSummary(post.service, post.user, post.id),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api.getPostSummary({
        signal,
        service: post.service,
        creatorId: post.user,
        postId: post.id,
        resolveDriveInfo,
      }),
    enabled: inView,
    staleTime: resolveDriveInfo ? 600_000 : 300_000,
  });
  if (hideUnavailable && mediaInfo.data?.unavailable) {
    // The Popular page now returns before enriching every card; hide the
    // unavailable ones as their summaries resolve instead of blocking the page.
    return null;
  }
  const displayPost = mediaInfo.data
    ? {
        ...post,
        mediaKinds: mediaInfo.data.mediaKinds,
        attachmentCount: mediaInfo.data.attachmentCount,
        mediaPending: mediaInfo.data.mediaPending,
        hasCloudLinks: mediaInfo.data.hasCloudLinks ?? post.hasCloudLinks,
      }
    : post;
  return <PostCardBody post={displayPost} cardRef={cardRef} />;
}

function PostCardBody({
  post,
  cardRef,
}: {
  post: PostSummary;
  cardRef?: RefObject<HTMLElement | null>;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);
  const cardSize = useAppStore((state) => state.settings.postCardSize);
  const hideFileTags = useAppStore((state) => state.settings.hideFileTags);
  const hideSourceTags = useAppStore((state) => state.settings.hideSourceTags);
  const hidePostPlayButton = useAppStore(
    (state) => state.settings.hidePostPlayButton,
  );
  const queryClient = useQueryClient();
  const enqueue = usePlayerStore((state) => state.enqueue);
  const toast = useAppStore((state) => state.toast);
  const reportError = useAppStore((state) => state.reportError);
  const [startingPlayback, setStartingPlayback] = useState(false);

  const kinds = post.mediaKinds ?? [];
  const attachmentCount = post.attachmentCount;
  const hasCloudLinks = post.hasCloudLinks === true;
  const filteredOut = post.filteredOut === true;

  useEffect(() => {
    setImageLoaded(false);
    setImageFailed(false);
  }, [post.thumbnailUrl]);

  useEffect(() => {
    // A cached image can finish before React attaches onLoad.
    if (imageRef.current?.complete) setImageLoaded(true);
  }, [post.thumbnailUrl]);
  const open = () =>
    navigate({
      name: "post",
      service: post.service,
      creatorId: post.user,
      postId: post.id,
    });

  const thumbnail = (
    <>
      {post.thumbnailUrl && !imageFailed ? (
        <img
          ref={imageRef}
          src={post.thumbnailUrl}
          alt=""
          loading="lazy"
          decoding="async"
          className={cn(
            "h-full w-full object-cover transition duration-500 group-hover:scale-[1.03]",
            imageLoaded ? "opacity-100" : "opacity-0",
          )}
          onLoad={() => setImageLoaded(true)}
          onError={() => setImageFailed(true)}
        />
      ) : (
        <div className="grid h-full w-full place-items-center bg-[radial-gradient(circle_at_30%_20%,rgb(var(--accent)/0.18),transparent_55%)]">
          {kinds.includes("video") ? (
            <Film className="h-8 w-8 text-accent/50" />
          ) : kinds.includes("audio") ? (
            <Headphones className="h-8 w-8 text-accent/50" />
          ) : (
            <FileText className="h-8 w-8 text-accent/50" />
          )}
        </div>
      )}
      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/10 to-transparent" />
    </>
  );

  const playPost = async () => {
    if (startingPlayback) return;
    latestPlayRequest?.abort();
    const request = new AbortController();
    latestPlayRequest = request;
    setStartingPlayback(true);
    try {
      const detail = await loadPostMedia({
        queryClient,
        signal: request.signal,
        service: post.service,
        creatorId: post.user,
        postId: post.id,
      });
      if (request !== latestPlayRequest) return;
      const playable = actionableMedia(detail.attachments);
      if (playable.length === 0) {
        if (detail.attachments.some((attachment) => attachment.unavailable)) {
          toast(
            "error",
            "File unavailable",
            "This cloud file was removed or is no longer available.",
          );
          return;
        }
        if (detail.attachments.some((attachment) => attachment.locked)) {
          toast(
            "info",
            "Password required",
            "Open the post to unlock this media.",
          );
          navigate({
            name: "post",
            service: post.service,
            creatorId: post.user,
            postId: post.id,
          });
          return;
        }
        toast("info", "Nothing to play", "This post has no playable media.");
        return;
      }
      const images = imageMedia(detail.attachments);
      const creatorName =
        detail.creator?.name ?? post.creatorName ?? post.user;
      enqueue(
        playable.map((attachment) =>
          queueItemFromAttachment(attachment, {
            title: detail.post.title || attachment.name,
            creatorName,
            artwork: images[0]?.thumbnailUrl ?? null,
            service: post.service,
            creatorId: post.user,
            postId: post.id,
          }),
        ),
        true,
      );
    } catch (error) {
      if (request === latestPlayRequest) reportError(error, "Could not play post");
    } finally {
      if (request === latestPlayRequest) latestPlayRequest = undefined;
      setStartingPlayback(false);
    }
  };

  const canPlay = kinds.some((kind) => kind === "audio" || kind === "video");

  const playControl = canPlay && !hidePostPlayButton ? (
    <button
      type="button"
      aria-label={`Play ${post.title || "post"}`}
      title="Play now"
      disabled={startingPlayback}
      onClick={(event) => {
        event.stopPropagation();
        void playPost();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      className="grid h-7 w-7 place-items-center rounded-full border border-white/10 bg-black/70 text-white/85 shadow-lg transition hover:bg-accent hover:text-black focus-visible:ring-2 focus-visible:ring-accent/70 disabled:opacity-60"
    >
      {startingPlayback ? (
        <LoaderCircle className="h-3 w-3 animate-spin" />
      ) : (
        <Play className="h-3 w-3" fill="currentColor" />
      )}
    </button>
  ) : null;

  const mediaBadges = hideFileTags ? null : (
    <div className="flex items-center gap-1.5">
      {kinds.length > 0 ? (
        kinds.slice(0, 3).map((kind) => {
          const Icon = iconForMediaKind(kind);
          return (
            <span
              key={kind}
              className="grid h-6 w-6 place-items-center rounded bg-black/70 text-white/80"
              title={kind}
            >
              <Icon className="h-3 w-3" />
            </span>
          );
        })
      ) : attachmentCount > 0 ? (
        <span
          className="grid h-6 w-6 place-items-center rounded bg-black/70 text-white/80"
          title="files"
        >
          <FileText className="h-3 w-3" />
        </span>
      ) : null}
      {hasCloudLinks && !kinds.includes("other") ? (
        <span
          className="grid h-6 w-6 place-items-center rounded bg-black/70 text-white/80"
          title="cloud drive"
        >
          <Layers className="h-3 w-3" />
        </span>
      ) : null}
      {attachmentCount > 0 ? (
        <span className="rounded bg-black/70 px-1.5 py-1 text-[10px] font-medium text-white/80">
          {attachmentCount}
        </span>
      ) : null}
    </div>
  );

  if (cardSize === "small") {
    return (
      <article
        ref={cardRef}
        role="link"
        tabIndex={0}
        aria-label={`Open ${post.title}`}
        data-card-size={cardSize}
        data-filtered-out={filteredOut ? "true" : undefined}
        title={filteredOut ? "Hidden by content filters" : undefined}
        onClick={open}
        onKeyDown={(event) => activate(event, open)}
        className={cn(
          "site-card group relative aspect-square h-full cursor-pointer overflow-hidden rounded-xl2 border border-line/80 bg-card",
          filteredOut && "opacity-50 grayscale",
        )}
      >
        <div className="absolute inset-0 overflow-hidden">{thumbnail}</div>
        <div className="absolute inset-x-2 top-2 flex items-start justify-between gap-2">
          {hideSourceTags ? null : <ServiceBadge service={post.service} />}
          <div className="flex items-center gap-1">
            {mediaBadges}
            {playControl}
          </div>
        </div>
        <div className="absolute inset-x-0 bottom-0 p-2.5">
          <h3 className="line-clamp-2 text-xs font-bold leading-snug text-white drop-shadow">
            {post.title || "Untitled post"}
          </h3>
          <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[9px] text-white/65">
            <span className="truncate">
              {post.creatorName ?? "Unknown creator"}
            </span>
            {post.imported === false ? (
              <NotImportedBadge className="shrink-0 px-1 py-0 text-[8px]" />
            ) : null}
            {post.exceedsLimit ? (
              <ExceedsLimitBadge className="shrink-0 px-1 py-0 text-[8px]" />
            ) : null}
          </div>
        </div>
      </article>
    );
  }

  return (
    <article
      ref={cardRef}
      role="link"
      tabIndex={0}
      aria-label={`Open ${post.title}`}
      data-card-size={cardSize}
      data-filtered-out={filteredOut ? "true" : undefined}
      title={filteredOut ? "Hidden by content filters" : undefined}
      onClick={open}
      onKeyDown={(event) => activate(event, open)}
      className={cn(
        "site-card group relative flex h-full cursor-pointer flex-col overflow-hidden rounded-xl2 border border-line/80 bg-card",
        filteredOut && "opacity-50 grayscale",
      )}
    >
      <div
        className={cn(
          "relative shrink-0 overflow-hidden",
          cardSize === "large" ? "aspect-[16/9]" : "aspect-[16/10]",
        )}
      >
        {thumbnail}
        <div className="absolute bottom-2 left-2">{mediaBadges}</div>
        {playControl ? (
          <div className="absolute right-2 top-2 z-10">{playControl}</div>
        ) : null}
      </div>
      <div
        className={cn(
          "relative flex flex-1 flex-col",
          cardSize === "large" ? "p-4" : "p-3.5",
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          {hideSourceTags ? null : <ServiceBadge service={post.service} />}
          <span className="text-[10px] text-muted">
            {formatDate(post.published ?? post.added)}
          </span>
          {post.imported === false ? (
            <NotImportedBadge className="px-1 py-0 text-[8px]" />
          ) : null}
          {post.exceedsLimit ? (
            <ExceedsLimitBadge className="px-1 py-0 text-[8px]" />
          ) : null}
        </div>
        <h3
          className={cn(
            "mt-2 line-clamp-2 font-bold leading-snug text-ink",
            cardSize === "large" ? "text-sm" : "text-[13px]",
          )}
        >
          {post.title || "Untitled post"}
        </h3>
        {post.excerpt ? (
          <p
            className={cn(
              "mt-1.5 leading-relaxed text-muted",
              cardSize === "large"
                ? "line-clamp-3 text-[12px]"
                : "line-clamp-2 text-[11px]",
            )}
          >
            {post.excerpt}
          </p>
        ) : null}
        <div className="mt-auto flex items-center gap-2 pt-3 text-[11px] text-muted">
          <span className="truncate">{post.creatorName ?? "Unknown creator"}</span>
        </div>
      </div>
    </article>
  );
}

export function PostCardSkeleton() {
  const cardSize = useAppStore((state) => state.settings.postCardSize);
  if (cardSize === "small") {
    return <Skeleton className="aspect-square h-full w-full rounded-xl2" />;
  }
  return (
    <div className="h-full overflow-hidden rounded-xl2 border border-line/70 bg-card">
      <Skeleton className="aspect-[16/10] w-full" />
      <div className="space-y-2 p-4">
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    </div>
  );
}

