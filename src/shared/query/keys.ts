/**
 * Central query-key factories. The arrays are intentionally identical to the
 * literals they replace so existing cache and invalidation behavior does not
 * change during the refactor.
 */
export const queryKeys = {
  account: () => ["account"] as const,
  canTranscode: () => ["can-transcode"] as const,
  downloadConcurrency: () => ["download-concurrency"] as const,
  offlineLibrary: () => ["downloads", "offline"] as const,
  downloads: () => ["downloads"] as const,
  archive: (downloadId: string) => ["downloads", "archive", downloadId] as const,
  autoExtractArchives: () => ["auto-extract-archives"] as const,
  playlists: () => ["playlists"] as const,
  playlist: (playlistId: number) => ["playlist", playlistId] as const,
  playlistItems: (playlistId?: number) =>
    playlistId == null
      ? (["playlist-items"] as const)
      : (["playlist-items", playlistId] as const),
  postsAll: () => ["posts"] as const,
  postsDiscover: () => ["posts", "discover"] as const,
  postsPopular: () => ["posts", "popular"] as const,
  post: (service: string, creatorId: string, postId: string) =>
    ["post", service, creatorId, postId] as const,
  postAll: () => ["post"] as const,
  postAttachments: (
    service: string,
    creatorId: string,
    postId: string,
    signature: string,
  ) => ["post-attachments", service, creatorId, postId, signature] as const,
  postAttachmentsAll: () => ["post-attachments"] as const,
  postSummary: (service: string, creatorId: string, postId: string) =>
    ["post-summary", service, creatorId, postId] as const,
  resolvedPostSummary: (service: string, creatorId: string, postId: string) =>
    ["post-summary", service, creatorId, postId, "resolved"] as const,
  comments: (service: string, creatorId: string, postId: string) =>
    ["comments", service, creatorId, postId] as const,
  revisions: (service: string, creatorId: string, postId: string) =>
    ["revisions", service, creatorId, postId] as const,
  creator: (service: string, creatorId: string) =>
    ["creator", service, creatorId] as const,
  creatorAll: () => ["creator"] as const,
  creatorProfile: (service: string, creatorId: string) =>
    ["creator-profile", service, creatorId] as const,
  creatorLinks: (service: string, creatorId: string) =>
    ["creator-links", service, creatorId] as const,
  creatorAnnouncements: (service: string, creatorId: string) =>
    ["creator-announcements", service, creatorId] as const,
  creatorSimilar: (service: string, creatorId: string) =>
    ["creator-similar", service, creatorId] as const,
  creatorSimilarAll: () => ["creator-similar"] as const,
  favoriteUpdate: (service: string, id: string, updated?: number | null) =>
    ["creator-posts", service, id, "favorite-update", updated] as const,
  creatorPosts: (
    service: string,
    creatorId: string,
    query: string,
    sort: "newest" | "oldest" = "newest",
  ) =>
    sort === "newest"
      ? (["creator-posts", service, creatorId, query] as const)
      : (["creator-posts", service, creatorId, query, sort] as const),
  creatorPostsAll: () => ["creator-posts"] as const,
  creators: () => ["creators"] as const,
  creatorsDiscover: (service: string, sort: string) =>
    ["creators", "discover", service, sort] as const,
  creatorsDirectory: (query: string, service: string, sort: string) =>
    ["creators", "directory", query, service, sort] as const,
  creatorsSearch: (query: string, service: string, sort: string) =>
    ["creators", "search", query, service, sort] as const,
  creatorPicker: (query: string) =>
    ["creators", "picker", query] as const,
  favoritesCreators: () => ["favorites", "creators"] as const,
  search: (query: string, service: string, media: readonly string[], sort: string) =>
    ["search", query, service, media, sort] as const,
  searchAll: () => ["search"] as const,
} as const;
