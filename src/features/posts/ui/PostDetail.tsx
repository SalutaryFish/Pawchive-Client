import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  Download,
  ExternalLink,
  Play,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../shared/api";
import { errorMessage, isAppError, serviceLabel } from "../../../shared/lib/constants";
import {
  formatDate,
  formatDateTime,
  formatRelative,
} from "../../../shared/lib/format";
import { goBack, navigate, replaceRoute } from "../../../shared/lib/router";
import { useAppStore } from "../../../app/store";
import { usePlayerStore } from "../../player/model/store";
import {
  CreatorAvatar,
  NotImportedBadge,
  ServiceBadge,
} from "../../creators/ui/CreatorVisuals";
import { ImageViewer } from "../../media/ui/ImageViewer";
import { PlaylistPicker } from "../../playlists/ui/PlaylistPicker";
import { SanitizedHtml } from "../../../shared/SanitizedHtml";
import { BlockedCreatorRedirect } from "../../creators/ui/BlockedCreatorRedirect";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import {
  autoComicModeForCreator,
  firstImageOnlyForCreator,
} from "../../../shared/lib/creatorFilters";
import {
  availableImages,
  imageMedia,
  isArchiveAttachmentBlocked,
  isUnimportedPreview,
  loadPostMedia,
  playableMedia,
} from "../model/postMedia";
import { usePostMedia } from "../model/usePostMedia";
import { PostAttachments } from "./PostAttachments";
import { PostDiscussion } from "./PostDiscussion";
import {
  activeFeedHasMore,
  neighborForPost,
  nextPostsInActiveFeed,
  postMayHaveImages,
  previousPostsInActiveFeed,
} from "../model/postNavigation";
import { withProviderPassword } from "../../../shared/lib/providerPasswords";
import { useDownloadActions } from "../../downloads/model/useDownloadActions";
import { queueItemFromAttachment } from "../../player/model/queue";
import { Badge, Button, EmptyState, Spinner } from "../../../shared/ui";
import type { Attachment, PlaylistItemInput } from "../../../shared/types";

// Sticky for the session: once comic mode is enabled it stays on while the
// user moves between posts.
let savedComicMode = false;

type ComicAnchor = { service: string; creatorId: string; postId: string };

export function PostDetailPage({
  service,
  creatorId,
  postId,
}: {
  service: string;
  creatorId: string;
  postId: string;
}) {
  const blocked = useAppStore((state) =>
    isCreatorBlocked(state.settings.blockedCreators ?? [], service, creatorId),
  );
  if (blocked) {
    return <BlockedCreatorRedirect service={service} creatorId={creatorId} />;
  }
  return (
    <PostDetailContent
      service={service}
      creatorId={creatorId}
      postId={postId}
    />
  );
}

function PostDetailContent({
  service,
  creatorId,
  postId,
}: {
  service: string;
  creatorId: string;
  postId: string;
}) {
  const toast = useAppStore((state) => state.toast);
  const reportError = useAppStore((state) => state.reportError);
  const config = useAppStore((state) => state.config);
  const hideSourceTags = useAppStore((state) => state.settings.hideSourceTags);
  const comicFirstImageOnly = useAppStore(
    (state) => state.settings.comicFirstImageOnly,
  );
  const comicPrefetchCount = useAppStore(
    (state) => state.settings.comicPrefetchCount,
  );
  const comicAutoEnable = useAppStore(
    (state) => state.settings.comicAutoEnable,
  );
  const previousRoute = useAppStore((state) => state.previousRoute);
  const enqueue = usePlayerStore((state) => state.enqueue);
  const { startDownload, downloadPost: startPostDownload } =
    useDownloadActions();
  const queryClient = useQueryClient();
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [viewerImages, setViewerImages] = useState<Attachment[]>([]);
  const [comicMode, setComicModeState] = useState(savedComicMode);
  const [comicLoading, setComicLoading] = useState(false);
  const [comicPreviousLoading, setComicPreviousLoading] = useState(false);
  const [comicDirection, setComicDirection] = useState<"next" | "previous">(
    "next",
  );
  const comicBusy = useRef(false);
  const comicRequest = useRef(0);
  const comicController = useRef<AbortController | null>(null);
  useEffect(() => () => {
    comicRequest.current += 1;
    comicController.current?.abort();
  }, []);
  const comicAnchor = useRef<ComicAnchor>({ service, creatorId, postId });
  const comicScanAnchor = useRef<ComicAnchor>({ service, creatorId, postId });
  const comicPreviousScanAnchor = useRef<ComicAnchor>({
    service,
    creatorId,
    postId,
  });
  const comicImageAnchors = useRef<ComicAnchor[]>([]);
  const comicPrefetchKey = useRef<string | null>(null);
  const [playlistItem, setPlaylistItem] = useState<PlaylistItemInput | null>(null);
  const [navigating, setNavigating] = useState(false);

  const setComicMode = (value: boolean) => {
    savedComicMode = value;
    setComicModeState(value);
  };

  const {
    detail,
    error: postError,
    isLoading: postLoading,
    isError: postIsError,
    refetchPost,
    refetchAttachments,
  } = usePostMedia(service, creatorId, postId);
  const isNotImportedPost = isUnimportedPreview(detail);
  const pawchiveAttachmentBlocked = useCallback(
    (attachment: Attachment) => isArchiveAttachmentBlocked(detail, attachment),
    [detail],
  );
  const images = useMemo(
    () => imageMedia(detail?.attachments ?? []),
    [detail],
  );
  const downloadable = useMemo(
    () =>
      detail?.attachments.filter(
        (attachment) =>
          !attachment.previewOnly &&
          !attachment.unavailable &&
          !pawchiveAttachmentBlocked(attachment),
      ) ?? [],
    [detail, pawchiveAttachmentBlocked],
  );
  const playable = useMemo(
    () => playableMedia(detail?.attachments ?? []),
    [detail],
  );
  const actionPlayable = useMemo(
    () => playable.filter((attachment) => !pawchiveAttachmentBlocked(attachment)),
    [playable, pawchiveAttachmentBlocked],
  );
  const documents = useMemo(
    () =>
      detail?.attachments.filter(
        (attachment) =>
          attachment.kind === "document" || attachment.kind === "other",
      ) ?? [],
    [detail],
  );
  const creatorName = detail?.creator?.name ?? creatorId;
  const backLabel =
    previousRoute?.name === "discover"
      ? "Back to discover"
      : previousRoute?.name === "search"
        ? "Back to search"
        : previousRoute?.name === "home"
          ? "Back to playlists"
          : previousRoute?.name === "creators"
            ? "Back to creators"
            : previousRoute?.name === "playlist"
              ? "Back to playlist"
              : previousRoute?.name === "post"
                ? "Back to post"
                : `Back to ${creatorName}`;

  const openPost = (nextPostId: string) => {
    setNavigating(true);
    // Previous/Next should replace the current post so the original back
    // context and label survive post-to-post browsing.
    replaceRoute({
      name: "post",
      service,
      creatorId,
      postId: nextPostId,
    });
  };

  const unlockAttachment = async (attachment: Attachment) => {
    try {
      await withProviderPassword(attachment.url, () =>
        api.unlockProviderLink(attachment.url),
      );
      await refetchAttachments();
      toast(
        "success",
        "Link unlocked",
        "Attachments were refreshed with the unlocked metadata.",
      );
    } catch (error) {
      reportError(error, "Could not unlock this link");
    }
  };

  const unavailableToast = () =>
    toast(
      "error",
      "File unavailable",
      "This cloud file was removed or is no longer available.",
    );

  /** Shared precondition for every attachment action. */
  const guardAttachment = (attachment: Attachment): boolean => {
    if (pawchiveAttachmentBlocked(attachment)) {
      toast(
        "error",
        "File unavailable",
        "This archive file was not imported. Use the importer or open the original cloud link.",
      );
      return false;
    }
    if (attachment.unavailable) {
      unavailableToast();
      return false;
    }
    if (attachment.resolving) {
      toast("info", "Still loading", "Waiting for the provider attachment info.");
      return false;
    }
    if (attachment.locked) {
      void unlockAttachment(attachment);
      return false;
    }
    return true;
  };

  const queueItemFor = (attachment: Attachment) =>
    queueItemFromAttachment(attachment, {
      title: detail?.post.title || attachment.name,
      creatorName,
      artwork: images[0]?.thumbnailUrl ?? null,
      service,
      creatorId,
      postId,
    });

  const playPost = (attachment: Attachment) => {
    if (!detail || !guardAttachment(attachment)) return;
    const entries = actionPlayable.filter(
      (entry) => !entry.locked && !entry.unavailable,
    );
    if (entries.length === 0 && playable.some((entry) => entry.unavailable)) {
      toast(
        "error",
        "File unavailable",
        "This cloud file was removed or is no longer available.",
      );
      return;
    }
    enqueue(entries.map(queueItemFor), true);
  };

  const playAttachment = (attachment: Attachment) => {
    if (!detail || !guardAttachment(attachment)) return;
    // Playing one attachment must not replace the queue the user built from
    // other posts or playlists.
    enqueue([queueItemFor(attachment)], true);
  };

  const queueAttachment = (attachment: Attachment) => {
    if (!detail || !guardAttachment(attachment)) return;
    enqueue([queueItemFor(attachment)]);
  };

  const addToPlaylist = (attachment: Attachment) => {
    if (!detail || !guardAttachment(attachment)) return;
    setPlaylistItem({
      service,
      creatorId,
      postId,
      mediaPath: attachment.path,
      mediaUrl: attachment.downloadUrl ?? attachment.url,
      title: detail.post.title || attachment.name,
      creatorName,
      thumbnailUrl:
        attachment.thumbnailUrl ?? images[0]?.thumbnailUrl ?? null,
      mediaKind: attachment.kind,
    });
  };

  const downloadAttachment = async (attachment: Attachment) => {
    if (!detail) return;
    if (attachment.localPath) {
      toast("info", "Already downloaded", attachment.name);
      return;
    }
    if (!guardAttachment(attachment)) return;
    if (attachment.previewOnly) {
      toast(
        "info",
        "Preview only",
        "The full file is not available on the archive; open the post on Pawchive to download it.",
      );
      return;
    }
    try {
      await startDownload({
        url: attachment.downloadUrl ?? attachment.url,
        fileName: attachment.name,
        title: detail.post.title || attachment.name,
        creatorName,
        service,
        creatorId,
        postId,
        thumbnailUrl: attachment.thumbnailUrl ?? images[0]?.thumbnailUrl ?? null,
        mediaKind: attachment.kind,
      });
      toast("success", "Download started", attachment.name);
    } catch (error) {
      reportError(error, "Could not start download");
    }
  };

  const downloadPost = async () => {
    try {
      const count = await startPostDownload(service, creatorId, postId);
      if (count === 0) {
        toast("info", "Already downloaded", "No new files to queue.");
        return;
      }
      toast("success", "Download started", `${count} file${count === 1 ? "" : "s"} queued.`);
    } catch (error) {
      reportError(error, "Could not download post");
    }
  };

  const openFile = async (attachment: Attachment) => {
    if (!guardAttachment(attachment)) return;
    try {
      await api.openExternal(attachment.downloadUrl ?? attachment.url);
    } catch (error) {
      reportError(error, "Could not open this file");
    }
  };

  const openImporter = async () => {
    try {
      await api.openExternal(
        `${config.staticBase.replace(/\/$/, "")}/importer`,
      );
    } catch (error) {
      reportError(error, "Could not open the importer");
    }
  };

  const previousPostId = detail
    ? neighborForPost({
        service,
        creatorId,
        postId,
        direction: -1,
        fallbackId: detail.prev ?? null,
      })
    : null;
  const nextPostId = detail
    ? neighborForPost({
        service,
        creatorId,
        postId,
        direction: 1,
        fallbackId: detail.next ?? null,
      })
    : null;

  const hasNextComicPost =
    nextPostsInActiveFeed({ service, creatorId, postId }).length > 0;
  const hasPreviousComicPost =
    previousPostsInActiveFeed({ service, creatorId, postId }).length > 0;
  const comicContext =
    Boolean(detail) &&
    (previousRoute?.name === "discover" ||
      previousRoute?.name === "search" ||
      previousRoute?.name === "creator") &&
    (hasNextComicPost || hasPreviousComicPost);

  const openImage = (index: number) => {
    const anchor = { service, creatorId, postId };
    comicAnchor.current = anchor;
    comicScanAnchor.current = anchor;
    comicPreviousScanAnchor.current = anchor;
    comicImageAnchors.current = images.map(() => anchor);
    comicPrefetchKey.current = null;
    setComicDirection("next");
    if (autoComicModeForCreator(service, creatorId, comicAutoEnable)) {
      setComicMode(true);
    }
    setViewerImages(images);
    setViewerIndex(index);
  };

  const changeViewerIndex = useCallback(
    (next: number) => {
      if (viewerIndex !== null && next !== viewerIndex) {
        setComicDirection(next > viewerIndex ? "next" : "previous");
      }
      setViewerIndex(next);
      const anchor = comicImageAnchors.current[next];
      if (anchor) comicAnchor.current = anchor;
    },
    [viewerIndex],
  );

  const closeViewer = () => {
    comicController.current?.abort();
    comicRequest.current += 1;
    comicBusy.current = false;
    const anchor = { service, creatorId, postId };
    comicAnchor.current = anchor;
    comicScanAnchor.current = anchor;
    comicPreviousScanAnchor.current = anchor;
    comicImageAnchors.current = [];
    comicPrefetchKey.current = null;
    setComicDirection("next");
    setComicLoading(false);
    setComicPreviousLoading(false);
    setViewerIndex(null);
    setViewerImages([]);
  };

  const loadNextComicPost = useCallback(async (advance = true, notify = true) => {
    if (advance) setComicDirection("next");
    if (comicBusy.current || !detail) return;
    const candidates = nextPostsInActiveFeed(comicScanAnchor.current);
    if (candidates.length === 0) {
      if (notify) {
        toast(
          "info",
          "End of loaded feed",
          activeFeedHasMore()
            ? "Scroll the feed to load more posts."
            : "No later posts in this feed.",
        );
      }
      return;
    }
    const batch = candidates.slice(0, 8);
    if (batch.length === 0) {
      if (notify) {
        toast(
          "info",
          "End of loaded feed",
          activeFeedHasMore()
            ? "Scroll the feed to load more posts."
            : "No later posts in this feed.",
        );
      }
      return;
    }

    const request = ++comicRequest.current;
    const controller = new AbortController();
    comicController.current = controller;
    comicBusy.current = true;
    setComicLoading(true);
    try {
      for (const candidate of batch) {
        if (comicRequest.current !== request) return;
        if (!postMayHaveImages(candidate)) continue;
        try {
          const nextDetail = await loadPostMedia({
            queryClient,
            signal: controller.signal,
            service: candidate.service,
            creatorId: candidate.user,
            postId: candidate.id,
          });
          if (comicRequest.current !== request) return;
          const nextImages = availableImages(nextDetail.attachments);
          const imagesToAppend = firstImageOnlyForCreator(
            candidate.service,
            candidate.user,
            comicFirstImageOnly,
          )
            ? nextImages.slice(0, 1)
            : nextImages;
          if (imagesToAppend.length > 0) {
            const anchor = {
              service: candidate.service,
              creatorId: candidate.user,
              postId: candidate.id,
            };
            comicImageAnchors.current = [
              ...comicImageAnchors.current,
              ...imagesToAppend.map(() => anchor),
            ];
            comicScanAnchor.current = anchor;
            const startIndex = viewerImages.length;
            setViewerImages((current) => [...current, ...imagesToAppend]);
            if (advance) {
              setViewerIndex(startIndex);
              comicAnchor.current = anchor;
              comicPrefetchKey.current = null;
            }
            return;
          }
        } catch {
          // Skip a post that cannot be opened and try the next visible one.
        }
      }
      const lastScanned = batch[batch.length - 1];
      comicScanAnchor.current = {
        service: lastScanned.service,
        creatorId: lastScanned.user,
        postId: lastScanned.id,
      };
      if (notify) {
        toast(
          "info",
          "No images nearby",
          activeFeedHasMore()
            ? "Scroll the feed to load more posts."
            : "The next visible posts have no images.",
        );
      }
    } finally {
      if (comicRequest.current === request) {
        comicBusy.current = false;
        setComicLoading(false);
      }
    }
  }, [
    comicFirstImageOnly,
    detail,
    queryClient,
    toast,
    viewerImages.length,
  ]);

  const loadPreviousComicPost = useCallback(
    async (advance = true, notify = true) => {
      if (advance) setComicDirection("previous");
      if (comicBusy.current || !detail) return;
      const candidates = previousPostsInActiveFeed(
        comicPreviousScanAnchor.current,
      );
      if (candidates.length === 0) {
        if (notify) {
          toast(
            "info",
            "Start of loaded feed",
            "No earlier posts in this feed.",
          );
        }
        return;
      }
      const batch = candidates.slice(-8);
      const request = ++comicRequest.current;
      const controller = new AbortController();
      comicController.current = controller;
      comicBusy.current = true;
      setComicPreviousLoading(true);
      try {
        for (let cursor = batch.length - 1; cursor >= 0; cursor -= 1) {
          const candidate = batch[cursor];
          if (comicRequest.current !== request) return;
          if (!postMayHaveImages(candidate)) continue;
          try {
            const previousDetail = await loadPostMedia({
              queryClient,
              signal: controller.signal,
              service: candidate.service,
              creatorId: candidate.user,
              postId: candidate.id,
            });
            if (comicRequest.current !== request) return;
            const previousImages = availableImages(previousDetail.attachments);
            const imagesToShow = firstImageOnlyForCreator(
              candidate.service,
              candidate.user,
              comicFirstImageOnly,
            )
              ? previousImages.slice(0, 1)
              : previousImages;
            if (imagesToShow.length > 0) {
              const anchor = {
                service: candidate.service,
                creatorId: candidate.user,
                postId: candidate.id,
              };
              comicImageAnchors.current = [
                ...imagesToShow.map(() => anchor),
                ...comicImageAnchors.current,
              ];
              comicPreviousScanAnchor.current = anchor;
              setViewerImages((current) => [...imagesToShow, ...current]);
              if (advance) {
                comicAnchor.current = anchor;
                comicPrefetchKey.current = null;
                setViewerIndex(imagesToShow.length - 1);
              } else {
                setViewerIndex((current) =>
                  current === null ? current : current + imagesToShow.length,
                );
              }
              return;
            }
          } catch {
            // Skip a post that cannot be opened and try the one before it.
          }
        }
        const earliest = batch[0];
        if (earliest) {
          comicPreviousScanAnchor.current = {
            service: earliest.service,
            creatorId: earliest.user,
            postId: earliest.id,
          };
        }
        if (notify) {
          toast(
            "info",
            "No images nearby",
            "The previous visible posts have no images.",
          );
        }
      } finally {
        if (comicRequest.current === request) {
          comicBusy.current = false;
          setComicPreviousLoading(false);
        }
      }
    },
    [comicFirstImageOnly, detail, queryClient, toast],
  );

  useEffect(() => {
    if (!comicContext || !comicMode || comicPrefetchCount <= 0) return;
    if (viewerIndex === null) return;
    const key = `${comicDirection}:${viewerIndex}:${viewerImages.length}`;
    if (comicPrefetchKey.current === key) return;
    if (comicDirection === "previous") {
      if (viewerIndex > 1) return;
      if (
        previousPostsInActiveFeed(comicPreviousScanAnchor.current).length === 0
      ) {
        return;
      }
      comicPrefetchKey.current = key;
      void loadPreviousComicPost(false, false);
      return;
    }
    if (viewerIndex < viewerImages.length - 2) return;
    if (nextPostsInActiveFeed(comicScanAnchor.current).length === 0) return;
    comicPrefetchKey.current = key;
    void loadNextComicPost(false, false);
  }, [
    comicContext,
    comicDirection,
    comicMode,
    comicPrefetchCount,
    loadNextComicPost,
    loadPreviousComicPost,
    viewerImages.length,
    viewerIndex,
  ]);

  const postNotFound = isAppError(postError) && postError.code === "not_found";
  const exceedsLimit = Boolean(
    detail && !isNotImportedPost && detail.post.has_full === false,
  );

  if (navigating || postLoading) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-muted">
        <Spinner />
        <p className="text-xs">Loading post…</p>
      </div>
    );
  }

  if (postIsError || !detail) {
    if (postNotFound) {
      return (
        <div className="pb-10">
          <button
            type="button"
            onClick={() => goBack({ name: "creator", service, creatorId })}
            className="mb-4 inline-flex items-center gap-1.5 text-[11px] text-muted transition hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> {backLabel}
          </button>
          <EmptyState
            icon={AlertTriangle}
            title="This post hasn't been archived yet"
            message="haven't archived this post yet. have a subscription? use the importer!"
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="primary" onClick={() => void openImporter()}>
                  <ExternalLink className="h-3.5 w-3.5" /> Open importer
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => goBack({ name: "creator", service, creatorId })}
                >
                  {backLabel}
                </Button>
              </div>
            }
          />
        </div>
      );
    }
    return (
      <EmptyState
        icon={AlertTriangle}
        title="Could not open this post"
        message={errorMessage(postError)}
        action={
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => void refetchPost()}>
              Try again
            </Button>
            <Button
              variant="ghost"
              onClick={() =>
                goBack({ name: "creator", service, creatorId })
              }
            >
              {backLabel}
            </Button>
          </div>
        }
      />
    );
  }

  return (
    <div className="pb-10">
      <button
        type="button"
        onClick={() => goBack({ name: "creator", service, creatorId })}
        className="mb-4 inline-flex items-center gap-1.5 text-[11px] text-muted transition hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> {backLabel}
      </button>

      {nextPostId || previousPostId ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          {previousPostId ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => openPost(previousPostId)}
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Previous post
            </Button>
          ) : (
            <span />
          )}
          {nextPostId ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => openPost(nextPostId)}
            >
              Next post <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          ) : null}
        </div>
      ) : null}

      <article className="rounded-2xl border border-line/70 bg-surface/45 p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          {hideSourceTags ? null : <ServiceBadge service={service} />}
          <span className="inline-flex items-center gap-1 text-[10px] text-muted">
            <CalendarDays className="h-3 w-3" />{" "}
            {formatDateTime(detail.post.published ?? detail.post.added)}
          </span>
          {detail.post.edited ? (
            <span className="text-[10px] text-muted">
              Edited {formatRelative(detail.post.edited)}
            </span>
          ) : null}
          {detail.post.shared_file ? <Badge>Shared file</Badge> : null}
        </div>

        <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 sm:flex-1">
            <h1 className="break-words text-xl font-semibold leading-tight tracking-tight text-ink [overflow-wrap:anywhere] sm:text-2xl">
              {detail.post.title || "Untitled post"}
            </h1>
            <button
              type="button"
              onClick={() => navigate({ name: "creator", service, creatorId })}
              className="mt-2 inline-flex items-center gap-2 text-xs text-muted transition hover:text-ink"
            >
              <CreatorAvatar
                service={service}
                id={creatorId}
                name={creatorName}
                size="xs"
              />
              {creatorName}
              {detail.creator?.ever_imported === false ? (
                <NotImportedBadge creator />
              ) : null}
            </button>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
            {actionPlayable.length > 0 ? (
              <Button
                variant="primary"
                onClick={() =>
                  playPost(
                    actionPlayable.find(
                      (attachment) =>
                        !attachment.locked &&
                        !attachment.unavailable &&
                        !attachment.resolving,
                    ) ?? actionPlayable[0],
                  )
                }
              >
                <Play className="h-4 w-4" fill="currentColor" /> Play media
              </Button>
            ) : null}
            {downloadable.length > 0 ? (
              <Button variant="secondary" onClick={() => void downloadPost()}>
                <Download className="h-4 w-4" /> Download post
              </Button>
            ) : null}
          </div>
        </div>

        {isNotImportedPost ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-line/70 bg-base/30 px-4 py-3 text-xs text-muted">
            <AlertTriangle className="h-4 w-4 shrink-0 text-favorite" />
            <span>
              haven't archived this post yet. have a subscription? use the{" "}
              <button
                type="button"
                onClick={() => void openImporter()}
                className="font-semibold text-accent underline underline-offset-2 transition hover:text-ink"
              >
                importer
              </button>
              !
            </span>
          </div>
        ) : null}

        {exceedsLimit ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-[#e0483d]/35 bg-[#e0483d]/10 px-4 py-3 text-xs text-[#e0483d]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              Some files exceed the archive size limit and weren't saved
            </span>
          </div>
        ) : null}

        <div className="mt-5 grid gap-6 xl:grid-cols-[minmax(0,1fr)_280px]">
          <div className="min-w-0">
            {detail.post.content ? (
              <SanitizedHtml
                html={detail.post.content}
                className="max-w-none text-sm leading-7 text-muted"
              />
            ) : (
              <p className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-xs text-muted">
                This post has no written description.
              </p>
            )}

            <PostAttachments
              count={detail.attachments.length}
              images={images}
              playable={playable}
              documents={documents}
              disabled={false}
              isAttachmentDisabled={pawchiveAttachmentBlocked}
              onViewImage={openImage}
              onPlay={playAttachment}
              onQueue={queueAttachment}
              onAddToPlaylist={addToPlaylist}
              onDownload={(attachment) => void downloadAttachment(attachment)}
              onOpenFile={(attachment) => void openFile(attachment)}
              onUnlock={(attachment) => void unlockAttachment(attachment)}
            />

            <PostDiscussion
              service={service}
              creatorId={creatorId}
              postId={postId}
            />
          </div>

          <aside className="space-y-3">
            <div className="rounded-xl border border-line/70 bg-base/25 p-4 text-[10px] text-muted">
              <p className="mb-2 text-[9px] font-semibold uppercase tracking-[0.18em]">
                Post details
              </p>
              <dl className="space-y-1.5">
                <div className="flex justify-between gap-3">
                  <dt>Published</dt>
                  <dd className="text-ink">
                    {formatDate(detail.post.published ?? detail.post.added)}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt>Attachments</dt>
                  <dd className="text-ink">{detail.attachments.length}</dd>
                </div>
                {hideSourceTags ? null : (
                  <div className="flex justify-between gap-3">
                    <dt>Service</dt>
                    <dd className="text-ink">{serviceLabel(service)}</dd>
                  </div>
                )}
                <div className="flex justify-between gap-3">
                  <dt>Post ID</dt>
                  <dd className="max-w-32 truncate text-ink">{detail.post.id}</dd>
                </div>
              </dl>
            </div>
          </aside>
        </div>
      </article>

      {viewerIndex !== null && viewerImages.length > 0 ? (
        <ImageViewer
          images={viewerImages}
          index={viewerIndex}
          onIndexChange={changeViewerIndex}
          onClose={closeViewer}
          comicMode={comicMode && comicContext}
          onToggleComicMode={
            comicContext ? () => setComicMode(!comicMode) : undefined
          }
          onNextPost={
            comicMode && comicContext ? loadNextComicPost : undefined
          }
          onPreviousPost={
            comicMode && comicContext ? loadPreviousComicPost : undefined
          }
          comicLoading={comicLoading}
          comicPreviousLoading={comicPreviousLoading}
          prefetchCount={comicMode ? comicPrefetchCount : 0}
          prefetchDirection={comicDirection}
        />
      ) : null}

      {playlistItem ? (
        <PlaylistPicker
          open
          item={playlistItem}
          onClose={() => setPlaylistItem(null)}
        />
      ) : null}
    </div>
  );
}
