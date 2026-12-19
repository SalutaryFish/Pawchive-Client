import type { DownloadRecord } from "../../../shared/types";

/** Completed downloads grouped by creator and post for the Library view. */

export type LibraryFilter = "all" | "image" | "video" | "audio" | "archive" | "file";
export type LibrarySort = "recent" | "name" | "size";

export interface PostGroup {
  key: string;
  postId: string;
  title: string;
  files: DownloadRecord[];
  bytes: number;
  latest: number;
}

export interface CreatorGroup {
  key: string;
  service: string;
  creatorId: string;
  name: string;
  posts: PostGroup[];
  fileCount: number;
  bytes: number;
  latest: number;
  /** A few images for the creator card preview. */
  preview: DownloadRecord[];
}

const ARCHIVE = /\.(zip|cbz)$/i;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function isArchive(record: Pick<DownloadRecord, "fileName">): boolean {
  return ARCHIVE.test(record.fileName);
}

export function recordBytes(record: DownloadRecord): number {
  return record.totalBytes ?? record.downloadedBytes ?? 0;
}

export function matchesLibraryFilter(record: DownloadRecord, filter: LibraryFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "archive":
      return isArchive(record);
    case "file":
      return (
        !isArchive(record) &&
        (record.mediaKind === "document" || record.mediaKind === "other")
      );
    default:
      return record.mediaKind === filter;
  }
}

/** Natural order for names such as page_2 and page_10. */
export function compareNames(left: string, right: string): number {
  return collator.compare(left, right);
}

export function creatorKey(service: string, creatorId: string): string {
  return `${service}:${creatorId}`;
}

function creatorIdentity(record: DownloadRecord): { service: string; creatorId: string } {
  if (record.creatorId) return { service: record.service, creatorId: record.creatorId };
  // Playlist and direct downloads without a creator stay together.
  return { service: record.service || "other", creatorId: "" };
}

export function buildLibrary(
  records: DownloadRecord[],
  {
    sort = "recent",
    query = "",
    isBlocked = () => false,
  }: {
    sort?: LibrarySort;
    query?: string;
    isBlocked?: (service: string, creatorId: string) => boolean;
  } = {},
): CreatorGroup[] {
  const search = query.trim().toLowerCase();
  const creators = new Map<string, CreatorGroup>();
  const posts = new Map<string, PostGroup>();

  for (const record of records) {
    if (record.status !== "completed") continue;
    const { service, creatorId } = creatorIdentity(record);
    if (creatorId && isBlocked(service, creatorId)) continue;
    if (
      search &&
      ![record.creatorName, record.title, record.fileName].some((value) =>
        value?.toLowerCase().includes(search),
      )
    ) {
      continue;
    }
    const key = creatorKey(service, creatorId);
    let creator = creators.get(key);
    if (!creator) {
      creator = {
        key,
        service,
        creatorId,
        name: record.creatorName || (creatorId ? creatorId : "Other downloads"),
        posts: [],
        fileCount: 0,
        bytes: 0,
        latest: 0,
        preview: [],
      };
      creators.set(key, creator);
    }
    const postId = record.postId || "";
    const postKey = `${key}:${postId || `file:${record.id}`}`;
    let post = posts.get(postKey);
    if (!post) {
      post = {
        key: postKey,
        postId,
        title: record.title || record.fileName,
        files: [],
        bytes: 0,
        latest: 0,
      };
      posts.set(postKey, post);
      creator.posts.push(post);
    }
    const bytes = recordBytes(record);
    post.files.push(record);
    post.bytes += bytes;
    post.latest = Math.max(post.latest, record.createdAt);
    creator.fileCount += 1;
    creator.bytes += bytes;
    creator.latest = Math.max(creator.latest, record.createdAt);
  }

  const result = [...creators.values()];
  for (const creator of result) {
    for (const post of creator.posts) {
      post.files.sort(
        (left, right) =>
          left.createdAt - right.createdAt || compareNames(left.fileName, right.fileName),
      );
    }
    creator.posts.sort((left, right) => right.latest - left.latest);
    creator.preview = creator.posts
      .flatMap((post) => post.files)
      .filter((file) => file.mediaKind === "image")
      .slice(0, 4);
  }
  result.sort((left, right) => {
    if (sort === "name") return compareNames(left.name, right.name);
    if (sort === "size") return right.bytes - left.bytes;
    return right.latest - left.latest;
  });
  return result;
}

/** Posts of one creator with only files that match `filter`. */
export function filterPosts(posts: PostGroup[], filter: LibraryFilter): PostGroup[] {
  if (filter === "all") return posts;
  return posts
    .map((post) => ({ ...post, files: post.files.filter((file) => matchesLibraryFilter(file, filter)) }))
    .filter((post) => post.files.length > 0);
}

/**
 * Every image of the given posts in reading order, with the post it belongs
 * to, so the viewer can continue from one post into the next.
 */
export function imagesAcrossPosts(posts: PostGroup[]): Array<{ record: DownloadRecord; post: PostGroup }> {
  return posts.flatMap((post) =>
    post.files
      .filter((file) => file.mediaKind === "image")
      .map((record) => ({ record, post })),
  );
}
