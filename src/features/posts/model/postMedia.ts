import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api } from "../../../shared/api";
import { queryKeys } from "../../../shared/query/keys";
import type { Attachment, PostDetail } from "../../../shared/types";

const QUERY_STALE_TIME = 120_000;

/** Cache key fragment that changes when the fast attachment set changes. */
export function attachmentSignature(
  attachments: readonly Attachment[] | undefined,
): string {
  return (
    attachments
      ?.map((attachment) => `${attachment.url}:${attachment.resolving ? 1 : 0}`)
      .join("|") ?? ""
  );
}

/** True when the fast pass still has provider links to resolve. */
export function needsEnrichment(
  attachments: readonly Attachment[] | undefined,
): boolean {
  return attachments?.some((attachment) => attachment.resolving) ?? false;
}

/**
 * Clear provider loading markers without dropping the attachments that already
 * loaded. Returns the same array when there is nothing to clear.
 */
export function clearResolving(attachments: Attachment[]): Attachment[] {
  if (!attachments.some((attachment) => attachment.resolving)) {
    return attachments;
  }
  return attachments.map((attachment) =>
    attachment.resolving ? { ...attachment, resolving: false } : attachment,
  );
}

/** Show the fast pass after an enrichment failure instead of an empty screen. */
export function degradePostMedia(detail: PostDetail): PostDetail {
  const attachments = clearResolving(detail.attachments);
  return attachments === detail.attachments
    ? detail
    : { ...detail, attachments };
}

/** Replace the fast attachment list with the enriched one. */
export function mergePostMedia(
  detail: PostDetail | undefined,
  resolved: Attachment[] | undefined,
): PostDetail | undefined {
  if (!detail || resolved === undefined) return detail;
  return { ...detail, attachments: resolved };
}

export function postDetailQuery(
  service: string,
  creatorId: string,
  postId: string,
) {
  return queryOptions({
    queryKey: queryKeys.post(service, creatorId, postId),
    queryFn: ({ signal }) =>
      api.getPost({ service, creatorId, postId, signal }),
    staleTime: QUERY_STALE_TIME,
  });
}

export function postAttachmentsQuery(
  service: string,
  creatorId: string,
  postId: string,
  fastAttachments: Attachment[],
) {
  return queryOptions({
    queryKey: queryKeys.postAttachments(
      service,
      creatorId,
      postId,
      attachmentSignature(fastAttachments),
    ),
    queryFn: () =>
      api.resolvePostAttachments(fastAttachments, {
        service,
        creatorId,
        postId,
      }),
    staleTime: QUERY_STALE_TIME,
    refetchOnWindowFocus: false,
  });
}

export interface LoadPostMediaArgs {
  queryClient: QueryClient;
  service: string;
  creatorId: string;
  postId: string;
  signal?: AbortSignal;
}

function cancelled(): DOMException {
  return new DOMException("The request was cancelled.", "AbortError");
}

/**
 * Load a post through the fast pass and, when needed, the enriched pass.
 *
 * The fast request is cancellable through the query's own signal. An external
 * signal stops the loader before it starts and between the passes; the enriched
 * command has no cancellation token of its own.
 */
export async function loadPostMedia({
  queryClient,
  service,
  creatorId,
  postId,
  signal,
}: LoadPostMediaArgs): Promise<PostDetail> {
  if (signal?.aborted) throw cancelled();

  const fast = await queryClient.fetchQuery(
    postDetailQuery(service, creatorId, postId),
  );
  if (signal?.aborted) throw cancelled();
  if (!needsEnrichment(fast.attachments)) return fast;

  const resolved = await queryClient.fetchQuery(
    postAttachmentsQuery(service, creatorId, postId, fast.attachments),
  );
  if (signal?.aborted) throw cancelled();
  return mergePostMedia(fast, resolved) ?? fast;
}

/** Audio and video attachments, including locked and unavailable ones. */
export function playableMedia(
  attachments: readonly Attachment[],
): Attachment[] {
  return attachments.filter(
    (attachment) => attachment.kind === "audio" || attachment.kind === "video",
  );
}

/** Playable attachments that can be queued right now. */
export function actionableMedia(
  attachments: readonly Attachment[],
): Attachment[] {
  return playableMedia(attachments).filter(
    (attachment) => !attachment.locked && !attachment.unavailable,
  );
}

/** Image attachments, including unavailable ones. */
export function imageMedia(attachments: readonly Attachment[]): Attachment[] {
  return attachments.filter((attachment) => attachment.kind === "image");
}

/** Image attachments that can still be opened. */
export function availableImages(
  attachments: readonly Attachment[],
): Attachment[] {
  return imageMedia(attachments).filter(
    (attachment) => !attachment.unavailable,
  );
}

/** The archive can retain the Kemono origin after importing the full post. */
export function isUnimportedPreview(detail: PostDetail | undefined): boolean {
  return (
    detail?.post.origin?.trim().toLowerCase() === "kemono" &&
    detail.post.has_full !== true
  );
}

/**
 * Unimported Kemono previews only disable Pawchive-hosted non-image files.
 * Direct URLs, cloud links and images stay usable.
 */
export function isArchiveAttachmentBlocked(
  detail: PostDetail | undefined,
  attachment: Attachment,
): boolean {
  return (
    isUnimportedPreview(detail) &&
    attachment.provider === "pawchive" &&
    attachment.kind !== "image"
  );
}
