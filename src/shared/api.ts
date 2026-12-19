import { invoke } from "@tauri-apps/api/core";
import type {
  Announcement,
  ArchiveListing,
  AccountState,
  Attachment,
  AppSettings,
  Comment,
  DownloadRecord,
  CreatorDownloadRequest,
  CreatorDownloadResult,
  CreatorFilter,
  CreatorIndexStatus,
  CreatorPage,
  CreatorPostSort,
  CreatorProfile,
  CreatorSummary,
  FavoriteCreatorSnapshot,
  PawchiveConfig,
  PlaybackProgress,
  Playlist,
  PlaylistItem,
  PlaylistItemInput,
  PostDetail,
  PostPage,
  PostSummary,
  ResolvedMedia,
  Revision,
  SearchPage,
  LibraryBackup,
  SettingsBundle,
  UpdateInfo,
} from "./types";

const call = <T>(command: string, args?: Record<string, unknown>) =>
  invoke<T>(command, args);

// The local media server URL only changes when the app restarts. Reuse the
// token so thumbnails, the player and image viewer do not each pay for a Tauri
// round-trip and create a new token for the same file.
const LOCAL_MEDIA_URL_LIMIT = 512;
const localMediaUrls = new Map<string, Promise<string>>();

function rememberLocalMediaUrl(path: string, pending: Promise<string>) {
  localMediaUrls.set(path, pending);
  while (localMediaUrls.size > LOCAL_MEDIA_URL_LIMIT) {
    const first = localMediaUrls.keys().next().value;
    if (first === undefined || first === path) break;
    localMediaUrls.delete(first);
  }
}

/** Drop cached loopback URLs after the media server rebinds on a new port. */
export function clearLocalMediaUrlCache(): void {
  localMediaUrls.clear();
}

function newRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Tauri invocations cannot be aborted directly. Every cancellable backend
 * command accepts a request id, so aborting the query signal asks the Rust
 * client to cancel the in-flight HTTP request.
 */
async function cancellable<T>(
  signal: AbortSignal | undefined,
  run: (requestId: string) => Promise<T>,
): Promise<T> {
  const requestId = newRequestId();
  const abort = () => {
    void call<boolean>("cancel_request", { requestId }).catch(() => undefined);
  };
  if (signal?.aborted) {
    abort();
    throw new DOMException("The request was cancelled.", "AbortError");
  }
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await run(requestId);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export const api = {
  getSettings: () => call<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) =>
    call<AppSettings>("save_settings", { settings }),
  exportSettingsBundle: (params: {
    settings: AppSettings;
    creatorFilters: Record<string, CreatorFilter>;
    includeCreatorFilters?: boolean;
    includeFavorites: boolean;
    librarySchedules?: LibraryBackup["schedules"];
    /** Desktop save-dialog path. Mobile passes null and gets the downloads folder. */
    path?: string | null;
  }) =>
    call<string>("export_settings_bundle", {
      settings: params.settings,
      creatorFilters: params.creatorFilters,
      includeCreatorFilters: params.includeCreatorFilters,
      includeFavorites: params.includeFavorites,
      librarySchedules: params.librarySchedules,
      path: params.path ?? null,
    }),
  parseSettingsBundle: (contents: string) =>
    call<SettingsBundle>("parse_settings_bundle", { contents }),
  restoreLibraryBackup: (library: LibraryBackup) =>
    call<{ playlists: number; progress: number; downloads: number }>(
      "restore_library_backup", { library },
    ),
  restoreFavoriteCreators: (favorites: FavoriteCreatorSnapshot[]) =>
    call<number>("restore_favorite_creators", { favorites }),
  getConfig: () => call<PawchiveConfig>("get_config"),
  checkForUpdate: () => call<UpdateInfo>("check_for_update"),
  openExternal: (url: string) => call<void>("open_external", { url }),
  requestNotificationPermission: () =>
    call<void>("request_notification_permission"),
  setStatusBarHidden: (hidden: boolean) =>
    call<void>("set_status_bar_hidden", { hidden }),

  syncCreators: (signal?: AbortSignal) =>
    cancellable(signal, (requestId) =>
      call<number>("sync_creators", { requestId }),
    ),
  getCreatorCount: () => call<number>("get_creator_count"),
  getCreatorIndexStatus: () =>
    call<CreatorIndexStatus>("get_creator_index_status"),
  listCreators: (params: {
    query?: string;
    service?: string;
    sort?: string;
    offset?: number;
    limit?: number;
  }) => call<CreatorPage>("list_creators", params),
  getCreator: (service: string, creatorId: string) =>
    call<CreatorSummary | null>("get_creator", { service, creatorId }),
  getCreatorProfile: (
    service: string,
    creatorId: string,
    signal?: AbortSignal,
  ) =>
    cancellable(signal, (requestId) =>
      call<CreatorProfile>("get_creator_profile", {
        service,
        creatorId,
        requestId,
      }),
    ),
  getCreatorLinks: (
    service: string,
    creatorId: string,
    signal?: AbortSignal,
  ) =>
    cancellable(signal, (requestId) =>
      call<CreatorProfile[]>("get_creator_links", {
        service,
        creatorId,
        requestId,
      }),
    ),
  getCreatorAnnouncements: (
    service: string,
    creatorId: string,
    signal?: AbortSignal,
  ) =>
    cancellable(signal, (requestId) =>
      call<Announcement[]>("get_creator_announcements", {
        service,
        creatorId,
        requestId,
      }),
    ),
  getCreatorPosts: (params: {
    service: string;
    creatorId: string;
    offset?: number;
    query?: string;
    sort?: CreatorPostSort;
    signal?: AbortSignal;
  }) =>
    cancellable(params.signal, (requestId) =>
      call<PostPage>("get_creator_posts", {
        service: params.service,
        creatorId: params.creatorId,
        offset: params.offset,
        query: params.query,
        sort: params.sort,
        requestId,
      }),
    ),
  getCreatorDownloadPosts: (params: {
    service: string;
    creatorId: string;
    offset?: number;
    signal?: AbortSignal;
  }) =>
    cancellable(params.signal, (requestId) =>
      call<PostPage>("get_creator_download_posts", {
        service: params.service,
        creatorId: params.creatorId,
        offset: params.offset,
        requestId,
      }),
    ),
  getSimilarCreators: (
    service: string,
    creatorId: string,
    signal?: AbortSignal,
  ) =>
    cancellable(signal, (requestId) =>
      call<CreatorSummary[]>("get_similar_creators", {
        service,
        creatorId,
        requestId,
      }),
    ),

  getRecentPosts: (params: { offset?: number; signal?: AbortSignal }) =>
    cancellable(params.signal, (requestId) =>
      call<PostPage>("get_recent_posts", {
        offset: params.offset,
        requestId,
      }),
    ),
  getPopularPosts: (params: { offset?: number; signal?: AbortSignal }) =>
    cancellable(params.signal, (requestId) =>
      call<PostPage>("get_popular_posts", {
        offset: params.offset,
        requestId,
      }),
    ),
  getPostSummary: (params: {
    service: string;
    creatorId: string;
    postId: string;
    resolveDriveInfo?: boolean;
    signal?: AbortSignal;
  }) =>
    cancellable(params.signal, (requestId) => call<PostSummary>("get_post_summary", {
      requestId,
      service: params.service,
      creatorId: params.creatorId,
      postId: params.postId,
      resolveDriveInfo: params.resolveDriveInfo,
    })),
  getPost: (params: {
    service: string;
    creatorId: string;
    postId: string;
    signal?: AbortSignal;
  }) =>
    cancellable(params.signal, (requestId) =>
      call<PostDetail>("get_post", {
        service: params.service,
        creatorId: params.creatorId,
        postId: params.postId,
        requestId,
      }),
    ),
  resolvePostAttachments: (
    attachments: Attachment[],
    post?: { service: string; creatorId: string; postId: string; signal?: AbortSignal },
  ) =>
    cancellable(post?.signal, (requestId) => call<Attachment[]>("resolve_post_attachments", {
      requestId,
      attachments,
      service: post?.service,
      creatorId: post?.creatorId,
      postId: post?.postId,
    })),
  getPostComments: (params: {
    service: string;
    creatorId: string;
    postId: string;
    signal?: AbortSignal;
  }) =>
    cancellable(params.signal, (requestId) =>
      call<Comment[]>("get_post_comments", {
        service: params.service,
        creatorId: params.creatorId,
        postId: params.postId,
        requestId,
      }),
    ),
  getPostRevisions: (params: {
    service: string;
    creatorId: string;
    postId: string;
    signal?: AbortSignal;
  }) =>
    cancellable(params.signal, (requestId) =>
      call<Revision[]>("get_post_revisions", {
        service: params.service,
        creatorId: params.creatorId,
        postId: params.postId,
        requestId,
      }),
    ),
  searchAll: (params: {
    query: string;
    offset?: number;
    service?: string;
    media?: string[];
    sort?: string;
    signal?: AbortSignal;
  }) =>
    cancellable(params.signal, (requestId) =>
      call<SearchPage>("search_all", {
        query: params.query,
        offset: params.offset,
        service: params.service,
        media: params.media,
        sort: params.sort,
        requestId,
      }),
    ),
  cancelRequest: (requestId: string) =>
    call<boolean>("cancel_request", { requestId }),

  listFavoriteCreators: () => call<CreatorSummary[]>("list_favorite_creators"),
  setFavoriteCreator: (params: {
    service: string;
    creatorId: string;
    name: string;
    publicId?: string | null;
    favorited: boolean;
  }) => call<boolean>("set_favorite_creator", params),

  listPlaylists: () => call<Playlist[]>("list_playlists"),
  getPlaylist: (id: number) => call<Playlist>("get_playlist", { id }),
  createPlaylist: (name: string, description?: string) =>
    call<Playlist>("create_playlist", { name, description }),
  renamePlaylist: (id: number, name: string, description?: string) =>
    call<void>("rename_playlist", { id, name, description }),
  deletePlaylist: (id: number) => call<void>("delete_playlist", { id }),
  listPlaylistItems: (playlistId: number) =>
    call<PlaylistItem[]>("list_playlist_items", { playlistId }),
  addPlaylistItem: (playlistId: number, item: PlaylistItemInput) =>
    call<PlaylistItem>("add_playlist_item", { playlistId, ...item }),
  removePlaylistItem: (id: number) =>
    call<void>("remove_playlist_item", { id }),
  reorderPlaylistItems: (playlistId: number, itemIds: number[]) =>
    call<void>("reorder_playlist_items", { playlistId, itemIds }),

  startDownload: (request: {
    url: string;
    fileName?: string;
    title?: string;
    creatorName?: string;
    service?: string;
    creatorId?: string;
    postId?: string;
    playlistId?: number | null;
    thumbnailUrl?: string | null;
    mediaKind?: string;
    folder?: string | null;
  }) => call<DownloadRecord>("start_download", { request }),
  downloadPost: (service: string, creatorId: string, postId: string) =>
    call<number>("download_post", { service, creatorId, postId }),
  downloadCreatorPosts: (request: CreatorDownloadRequest) =>
    call<CreatorDownloadResult>("download_creator_posts", { request }),
  downloadPlaylist: (playlistId: number) =>
    call<number>("download_playlist", { playlistId }),
  armDownloadWake: (at: number | null) => call<void>("arm_download_wake", { at }),
  pauseDownload: (id: string) => call<void>("pause_download", { id }),
  prioritizeDownload: (id: string) => call<void>("prioritize_download", { id }),
  downloadConcurrency: (limit?: number) => call<number>("download_concurrency", { limit }),
  cancelDownload: (id: string) => call<void>("cancel_download", { id }),
  deleteDownload: (id: string) => call<void>("delete_download", { id }),
  retryDownload: (id: string) => call<DownloadRecord>("retry_download", { id }),
  clearCompletedDownloads: () => call<number>("clear_completed_downloads"),
  clearAllDownloads: () => call<number>("clear_all_downloads"),
  listDownloads: (offline = false, activeOnly = false) =>
    call<DownloadRecord[]>("list_downloads", { offline, activeOnly }),
  openDownloadsFolder: () => call<void>("open_downloads_folder"),
  listArchive: (id: string) => call<ArchiveListing>("list_archive", { id }),
  extractArchive: (id: string) =>
    call<ArchiveListing>("extract_archive", { id }),
  autoExtractArchives: (enabled?: boolean) =>
    call<boolean>("auto_extract_archives", { enabled }),

  getAccountState: () => call<AccountState>("get_account_state"),
  login: (username: string, password: string, remember: boolean) =>
    call<AccountState>("login", { username, password, remember }),
  logout: () => call<AccountState>("logout"),
  syncAccountFavorites: () => call<number>("sync_account_favorites"),

  saveProgress: (progress: PlaybackProgress) =>
    call<void>("save_progress", { progress }),
  getProgress: (filePath: string) =>
    call<PlaybackProgress | null>("get_progress", { filePath }),
  openInVlc: (url: string, localPath: string | null, audio: boolean) =>
    call<void>("open_in_vlc", { url, localPath, audio }),
  validateMedia: (url: string) => call<string>("validate_media", { url }),
  setProviderPassword: (url: string, password: string, remember: boolean) =>
    call<void>("set_provider_password", { url, password, remember }),
  forgetProviderPassword: (url: string) =>
    call<void>("forget_provider_password", { url }),
  unlockProviderLink: (url: string) =>
    call<void>("unlock_provider_link", { url }),
  resolveMedia: (url: string, refresh = false, signal?: AbortSignal, cachePlayback = false) =>
    cancellable(signal, (requestId) => call<ResolvedMedia>("resolve_media", { url, refresh, requestId, cachePlayback })),
  getMediaSize: (url: string, signal?: AbortSignal) =>
    cancellable(signal, (requestId) => call<number | null>("get_media_size", { url, requestId })),
  getImageDimensions: (url: string, signal?: AbortSignal, localPath?: string) =>
    cancellable(signal, (requestId) => call<{ width: number; height: number } | null>(
      "get_image_dimensions", { url, requestId, localPath },
    )),
  getCachedMediaUrl: (url: string) =>
    call<string | null>("get_cached_media_url", { url }),
  cacheMedia: (url: string, requestId?: string) =>
    call<string>("cache_media", { url, requestId }),
  reportMediaBuffer: (url: string, seconds: number) => call<void>("report_media_buffer", { url, seconds }),
  setActiveMedia: (urls: string[]) => call<void>("set_active_media", { urls }),
  clearMediaCache: () => call<number>("clear_media_cache"),
  canTranscode: () => call<boolean>("can_transcode"),
  transcodeMedia: (url: string, requestId?: string) =>
    call<string>("transcode_media", { url, requestId }),
  localMediaUrl: (path: string, options?: { fresh?: boolean }) => {
    // The backend mints a new loopback token on every call. `fresh` only
    // bypasses this module-level promise cache, so a retry after a transient
    // webview failure gets a brand-new URL instead of the errored one.
    if (options?.fresh) {
      const pending = call<string>("local_media_url", { path });
      rememberLocalMediaUrl(path, pending);
      pending.catch(() => localMediaUrls.delete(path));
      return pending;
    }
    const cached = localMediaUrls.get(path);
    if (cached) return cached;
    const pending = call<string>("local_media_url", { path });
    rememberLocalMediaUrl(path, pending);
    pending.catch(() => localMediaUrls.delete(path));
    return pending;
  },
  readSubtitle: (path: string) => call<string>("read_subtitle", { path }),
};
