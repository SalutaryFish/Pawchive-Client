import type {
  Attachment,
  MediaKind,
  PlaylistItem,
  QueueItem,
} from "../../../shared/types";
import { providerForUrl } from "../../media/model/providers";

export {
  isMegaFileUrl,
  needsMediaResolution,
  providerForUrl,
} from "../../media/model/providers";

/** Only audio and video belong in the player; images use the image viewer. */
export function isPlayableMediaKind(kind: MediaKind): boolean {
  return kind === "audio" || kind === "video";
}

/**
 * Stable key for resume positions. The same media can be opened from a post,
 * a playlist or the Downloads page, where `filePath` may be relative, absolute
 * or a URL. Using the archive-relative media path keeps those entries in sync.
 */
export function playbackProgressKey(item: Pick<QueueItem, "url" | "filePath">): string {
  const storedPath = item.filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const absolutePath =
    /^(?:Users|var|private|home|tmp|Volumes|mnt|storage|sdcard|data\/(?:user|data|media))\//i.test(storedPath) ||
    /^[a-z]:\//i.test(storedPath);
  if (storedPath && !absolutePath && !/^https?:\/\//i.test(storedPath)) {
    return storedPath;
  }
  try {
    const url = new URL(item.url);
    const path = decodeURIComponent(url.pathname)
      .replace(/^\/data\/?/, "")
      .replace(/^\/+/, "");
    if (path) {
      if (url.hostname === "drive.proton.me") {
        // Every file in a Proton share uses the same `/urls/<token>` path, so
        // the child node query is what keeps their resume positions distinct.
        return `${url.hostname}${url.pathname}${url.search}`;
      }
      if (providerForUrl(item.url) === "nextcloud") {
        // Nextcloud child links keep the same share path and differ by the
        // `path` query, so the query must stay in the resume key.
        return `${url.hostname}${url.pathname}${url.search}`;
      }
      if (
        /^(?:www\.)?mega\.(?:nz|co\.nz|io)$/i.test(url.hostname) &&
        url.hash.startsWith("#P!")
      ) {
        // Password-protected MEGA links have no path identity; the encrypted
        // payload in the fragment is what distinguishes them.
        return `${url.hostname}${url.pathname}${url.hash}`;
      }
      return url.hostname.endsWith("pawchive.pw")
        ? path
        : `${url.hostname}/${path}`;
    }
  } catch {
    // Local or malformed URLs fall back to the stored file path.
  }
  return item.filePath.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function queueItemFromAttachment(
  attachment: Attachment,
  context: {
    title: string;
    creatorName: string;
    artwork: string | null;
    service: string;
    creatorId: string;
    postId: string;
  },
): QueueItem {
  return {
    id: `${context.service}:${context.creatorId}:${context.postId}:${attachment.path}`,
    url: attachment.url,
    downloadUrl: attachment.downloadUrl ?? attachment.url,
    localPath: attachment.localPath ?? null,
    filePath: attachment.path,
    fileName: attachment.name,
    mediaKind: attachment.kind,
    title: context.title,
    creatorName: context.creatorName,
    artwork: attachment.thumbnailUrl ?? context.artwork,
    service: context.service,
    creatorId: context.creatorId,
    postId: context.postId,
  };
}

export function queueItemFromPlaylistItem(item: PlaylistItem): QueueItem {
  return {
    id: `${item.service}:${item.creatorId}:${item.postId}:${item.mediaPath}`,
    url: item.mediaUrl,
    downloadUrl: null,
    localPath: item.localPath ?? null,
    filePath: item.mediaPath,
    fileName: item.mediaPath.split("/").pop() ?? item.title,
    mediaKind: item.mediaKind,
    title: item.title,
    creatorName: item.creatorName,
    artwork:
      item.thumbnailUrl ??
      (item.mediaKind === "image" ? item.mediaUrl : null),
    service: item.service,
    creatorId: item.creatorId,
    postId: item.postId,
  };
}
