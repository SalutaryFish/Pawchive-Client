export type MediaKind = "image" | "video" | "audio" | "document" | "other";
export type MediaProvider =
  | "pawchive"
  | "mega"
  | "proton"
  | "googleDrive"
  | "dropbox"
  | "gofile"
  | "nextcloud"
  | "external";
export type Service = "patreon" | "fanbox" | "discord" | string;

export interface FileRef {
  name: string;
  path: string;
  preview_only?: boolean | null;
  node?: number | null;
  [key: string]: unknown;
}

export interface ApiPost {
  id: string;
  user: string;
  service: Service;
  title: string;
  content: string;
  embed: unknown;
  shared_file: boolean;
  added: number | null;
  published: number | null;
  edited: number | null;
  file: FileRef | null;
  attachments: FileRef[];
  substring?: string | null;
  preview_state?: string | null;
  has_full?: boolean | null;
  origin?: string | null;
  next?: string | null;
  prev?: string | null;
  poll?: unknown;
  captions?: unknown;
  [key: string]: unknown;
}

export interface CreatorSummary {
  id: string;
  name: string;
  service: Service;
  public_id?: string | null;
  indexed?: number | null;
  updated?: number | null;
  favorited?: number | null;
  is_favorite?: boolean;
  /** False when the archive has indexed the creator but never imported posts. */
  ever_imported?: boolean | null;
}

export interface CreatorProfile {
  id: string;
  name: string;
  service: Service;
  public_id?: string | null;
  indexed?: number | null;
  updated?: number | null;
  ever_imported?: boolean | null;
  relation_id?: string | null;
  description?: string | null;
  banner?: string | null;
}

export interface Attachment {
  name: string;
  path: string;
  url: string;
  downloadUrl?: string | null;
  thumbnailUrl: string | null;
  kind: MediaKind;
  provider: MediaProvider;
  ext: string;
  previewOnly: boolean;
  /** Provider link needs a password before it can be resolved. */
  locked?: boolean;
  /** External provider metadata is still loading. */
  resolving?: boolean;
  /** The cloud file was removed, expired, or is no longer available. */
  unavailable?: boolean;
  /** Completed local download for this attachment, when one exists. */
  localPath?: string | null;
}

export interface ResolvedMedia {
  /** Loopback URL that streams the file with Range support. */
  url: string;
  name: string;
  size: number;
  kind: MediaKind;
  provider: MediaProvider;
}

export interface PostSummary {
  id: string;
  service: Service;
  user: string;
  creatorName: string | null;
  title: string;
  excerpt: string;
  published: number | null;
  added: number | null;
  thumbnailUrl: string | null;
  attachmentCount: number;
  mediaKinds: MediaKind[];
  /** True while a provider link's real media type is still being resolved. */
  mediaPending?: boolean;
  /** True when any attachment is a cloud-drive link. Cards show a marker
   * without contacting the provider; metadata loads when the post opens. */
  hasCloudLinks?: boolean;
  previewState: string | null;
  hasFull: boolean | null;
  /** False for Kemono previews the archive has not imported yet. */
  imported: boolean;
  /** True when imported files were dropped for exceeding the archive limit. */
  exceedsLimit: boolean;
  /** True when the unavailable-post filter should hide this post. */
  unavailable: boolean;
  /** True when a content filter matched but the post is shown grayed. */
  filteredOut?: boolean;
}

export interface PostDetail {
  post: ApiPost;
  attachments: Attachment[];
  creator: CreatorSummary | null;
  next: string | null;
  prev: string | null;
}

export interface PostPage {
  items: PostSummary[];
  offset: number;
  hasMore: boolean;
}

export type CreatorPostSort = "newest" | "oldest";

export interface CreatorPage {
  items: CreatorSummary[];
  offset: number;
  total: number;
  hasMore: boolean;
  synced: boolean;
}

export interface CreatorIndexStatus {
  count: number;
  syncedAt: number | null;
}

export interface SearchPage {
  posts: PostSummary[];
  creators: CreatorSummary[];
  offset: number;
  hasMore: boolean;
  query: string;
  limitations: string[];
}

export interface CommentRevision {
  id: number;
  content: string;
  added: number | null;
}

export interface Comment {
  id: string;
  parent_id: string | null;
  commenter: string;
  commenter_name: string | null;
  content: string;
  published: number | null;
  revisions: CommentRevision[];
  [key: string]: unknown;
}

export interface Revision {
  revision_id: number;
  [key: string]: unknown;
}

export interface Announcement {
  service: Service;
  user_id: string;
  hash: string;
  content: string;
  added: number | null;
}

export interface PlaybackProgress {
  filePath: string;
  position: number;
  duration: number;
  updatedAt: number;
}

export type PostCardSize = "small" | "medium" | "large";

export interface BlockedCreator {
  service: string;
  id: string;
  name: string;
}

export type MediaFilter = "all" | "filesAndPictures" | "filesOnly";

/** How eagerly feed cards resolve cloud-drive file metadata. */
export type DriveInfoFetch = "off" | "general" | "creatorOnly";

/** Where posts hidden by content filters remain visible as grayed cards. */
export type FilteredPostDisplay = "off" | "general" | "creatorOnly";

export interface CreatorFilter {
  audioOnly: boolean;
  mediaFilter: MediaFilter;
  hideUnavailable: boolean;
  /** undefined = use the main Settings media filter. */
  mediaFilterOverride?: boolean;
  /** undefined = use the main Hide unavailable posts setting. */
  hideUnavailableOverride?: boolean;
  /** undefined = use the main Show filtered posts setting. */
  showFilteredPosts?: boolean;
  overrideGlobalKeywords: boolean;
  /** undefined = use the main comic setting. */
  firstImageOnly?: boolean;
  /** undefined = use the main comic setting. */
  autoComicMode?: boolean;
  keywords: string[];
  /** undefined = use the main setting, true = on, false = off. */
  fetchDriveInfo?: boolean;
  /** undefined = auto-detect, true = manually tagged, false = manually rejected. */
  asmr?: boolean;
}

export interface AppSettings {
  sidebarVisible: boolean;
  volume: number;
  playbackSpeed: number;
  skipSeconds: number;
  downloadDir: string;
  backgroundDownloads: boolean;
  notifyDownloadsComplete: boolean;
  hiddenKeywords: string[];
  hideAiPosts: boolean;
  postCardSize: PostCardSize;
  autoplayNext: boolean;
  resumePlayback: boolean;
  reduceMotion: boolean;
  accentColor: string;
  mediaFilter: MediaFilter;
  /** Legacy boolean kept for old settings files. */
  hideNoMedia: boolean;
  hideUnavailablePosts: boolean;
  /** Keep posts hidden by filters visible as grayed cards. */
  showFilteredPosts: FilteredPostDisplay;
  /** Resolve cloud-drive metadata in feeds instead of waiting for a post to open. */
  fetchDriveInfo: DriveInfoFetch;
  autoDetectAsmr: boolean;
  autoSyncFavorites: boolean;
  cacheSizeMb: number;
  mediaCacheSizeMb: number;
  cacheMedia: boolean;
  showVlcButton: boolean;
  transcodeMedia: boolean;
  loadAheadPages: number;
  showNewPostTags: boolean;
  showCreatorUpdated: boolean;
  showOfflineLibrary: boolean;
  hideFileTags: boolean;
  hideSourceTags: boolean;
  hidePostPlayButton: boolean;
  /** Comic mode loads only the first image when it moves to another post. */
  comicFirstImageOnly: boolean;
  /** Number of upcoming images to preload while reading in comic mode. */
  comicPrefetchCount: number;
  /** Start comic mode automatically when opening an image from a feed. */
  comicAutoEnable: boolean;
  autoCheckUpdates: boolean;
  /** Release version the user dismissed; newer versions show the prompt again. */
  dismissedUpdateVersion: string;
  blockedCreators: BlockedCreator[];
}

export interface FavoriteCreatorSnapshot {
  service: string;
  creatorId: string;
  name: string;
  publicId?: string | null;
  addedAt: number;
}

export interface ScheduleBackup {
  id: string;
  creator: { service: string; id: string; name: string };
  frequency: "daily" | "weekly";
  time: string;
  weekday: number;
  filters: {
    fromDate: string;
    toDate: string;
    mediaKinds: MediaKind[];
    keywords: string[];
    maxPosts: number;
    order: "newest" | "oldest";
    skipExisting: boolean;
    skipUnavailable: boolean;
  };
}

export interface LibraryBackup {
  playlists: (Pick<Playlist, "name" | "description" | "createdAt" | "updatedAt"> & {
    items: PlaylistItem[];
  })[];
  progress: PlaybackProgress[];
  downloads: (Pick<DownloadRecord, "url" | "mediaKind" | "title" | "creatorName" |
    "service" | "creatorId" | "postId" | "createdAt"> & { relativePath: string; bytes: number })[];
  schedules: ScheduleBackup[];
  skipped: number;
}

/** Portable backup written by Settings → Backup. */
export interface SettingsBundle {
  format: "pawchive-settings";
  version: number;
  exportedAt: string;
  appVersion: string;
  settings: AppSettings;
  library?: LibraryBackup;
  creatorFiltersIncluded?: boolean;
  favoritesIncluded?: boolean;
  creatorFilters: Record<string, CreatorFilter>;
  favorites: FavoriteCreatorSnapshot[];
}

export interface PawchiveConfig {
  apiBase: string;
  staticBase: string;
  imageBase: string;
  fileBase: string;
  appName: string;
  appVersion: string;
  userAgent: string;
  defaultTimeoutSecs: number;
  defaultConcurrency: number;
  defaultRetries: number;
  cacheTtlSecs: number;
  pageSize: number;
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  url: string;
  releaseName: string | null;
}

export interface Playlist {
  id: number;
  name: string;
  description: string;
  itemCount: number;
  coverUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PlaylistItem {
  id: number;
  playlistId: number;
  service: Service;
  creatorId: string;
  postId: string;
  mediaPath: string;
  mediaUrl: string;
  title: string;
  creatorName: string;
  thumbnailUrl: string | null;
  mediaKind: MediaKind;
  addedAt: number;
  localPath?: string | null;
}

export interface PlaylistItemInput {
  service: Service;
  creatorId: string;
  postId: string;
  mediaPath: string;
  mediaUrl: string;
  title: string;
  creatorName: string;
  thumbnailUrl: string | null;
  mediaKind: MediaKind;
}

export interface CreatorDownloadRequest {
  service: string;
  creatorId: string;
  postIds: string[];
  mediaKinds: MediaKind[];
  skipExisting: boolean;
}

export interface CreatorDownloadResult {
  posts: number;
  queued: number;
  skipped: number;
  locked: number;
  failed: number;
  folder: string;
}

/** A file inside a downloaded zip archive. */
export interface ArchiveEntry {
  /** Path inside the archive, with `/` separators. */
  relativePath: string;
  name: string;
  size: number;
  mediaKind: MediaKind;
  /** Extracted file on disk, once the archive has been extracted. */
  path: string | null;
}

export interface ArchiveListing {
  extracted: boolean;
  folder: string | null;
  entries: ArchiveEntry[];
  totalBytes: number;
  /** Entries left out because they were unsafe, links or system files. */
  skipped: number;
}

export interface DownloadRecord {
  id: string;
  url: string;
  filePath: string;
  fileName: string;
  mediaKind: MediaKind;
  title: string;
  creatorName: string;
  service: Service;
  creatorId: string;
  postId: string;
  playlistId: number | null;
  thumbnailUrl: string | null;
  totalBytes: number | null;
  downloadedBytes: number;
  status: "queued" | "paused" | "downloading" | "completed" | "failed" | "cancelled";
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AccountState {
  loggedIn: boolean;
  username: string | null;
}

export interface QueueItem {
  offlineOnly?: boolean;
  id: string;
  url: string;
  downloadUrl?: string | null;
  localPath?: string | null;
  filePath: string;
  fileName: string;
  mediaKind: MediaKind;
  title: string;
  creatorName: string;
  artwork: string | null;
  service: Service;
  creatorId: string;
  postId: string;
}

export type PageName =
  | "home"
  | "discover"
  | "creators"
  | "creator"
  | "post"
  | "search"
  | "playlist"
  | "downloads"
  | "settings";

export type TabName = "home" | "discover" | "search" | "downloads" | "settings";

export interface Route {
  name: PageName;
  service?: string;
  creatorId?: string;
  postId?: string;
  query?: string;
  playlistId?: number;
}

export interface AppErrorShape {
  code: string;
  message: string;
  retryable: boolean;
  provider?: string;
  url?: string;
  rejected?: boolean;
}

export interface LibraryArtwork {
  playlistId: number | null;
  ids: string[];
  service: string;
  creatorId: string;
  postId: string;
  thumbnailUrl: string;
}
