import type { QueueItem } from "../../../shared/types";
import { needsMediaResolution } from "./queue";

const MEDIA_ERR_ABORTED = 1;
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

const UNSUPPORTED_MEDIA =
  "This media could not be played. The file may be temporarily unavailable, or its container or codec may not be supported by this device.";
const INTERRUPTED_MEDIA =
  "The stream was interrupted. Check the connection and retry.";
const DECODE_FAILED =
  "The media stream could not be decoded. Retrying may help if the file was interrupted.";
const GENERIC_MEDIA_ERROR = "The media could not be played.";

/** Fallbacks already attempted for the active item. */
export interface TriedFallbacks {
  hls: boolean;
  local: boolean;
  provider: boolean;
  proxy: boolean;
}

export interface SourceFailure {
  code: number | undefined;
  item: QueueItem | null;
  source: string | null;
  attempts: TriedFallbacks;
  transcodeEnabled: boolean;
  cacheStream?: boolean;
}

export type RecoveryAction =
  | { type: "ignore" }
  | { type: "hls"; url: string }
  | { type: "direct"; url: string }
  | { type: "local"; localPath: string }
  | { type: "provider"; url: string }
  | { type: "proxy"; url: string; providerUrl: string }
  | { type: "transcode"; message: string }
  | { type: "fail"; message: string };

export function isHlsUrl(url: string): boolean {
  return /\.m3u8(?:$|[?#])/i.test(url);
}

function isLoopbackSource(source: string | null): boolean {
  return source?.startsWith("http://127.0.0.1") ?? false;
}

/** Network, decode or unsupported-source failures can try a fresh source. */
function isRecoverable(code: number | undefined): boolean {
  return (
    code === undefined ||
    code === 0 ||
    code === MEDIA_ERR_NETWORK ||
    code === MEDIA_ERR_DECODE ||
    code === MEDIA_ERR_SRC_NOT_SUPPORTED
  );
}

/** The direct proxy also retries an aborted stream that never started. */
function canProxyAfter(code: number | undefined): boolean {
  return code === MEDIA_ERR_ABORTED || isRecoverable(code);
}

function failureMessage(code: number | undefined): string {
  if (code === MEDIA_ERR_SRC_NOT_SUPPORTED) return UNSUPPORTED_MEDIA;
  if (code === MEDIA_ERR_NETWORK) return INTERRUPTED_MEDIA;
  if (code === MEDIA_ERR_DECODE) return DECODE_FAILED;
  return GENERIC_MEDIA_ERROR;
}

/**
 * Choose the next recovery step after a media element error.
 *
 * The order is deliberate: an HLS manifest falls back to its direct download
 * first, a downloaded loopback file is re-minted before a provider refresh, a
 * provider-backed loopback file is re-resolved fresh, a direct HTTPS source is
 * proxied once, and only then is transcoding considered.
 */
export function decideSourceRecovery({
  code,
  item,
  source,
  attempts,
  transcodeEnabled,
  cacheStream,
}: SourceFailure): RecoveryAction {
  // A queued item starts with no source while its URL is still resolving. A
  // late error from the outgoing element must not fail the incoming item.
  if (!source) return { type: "ignore" };

  if (
    item &&
    isHlsUrl(item.url) &&
    item.downloadUrl &&
    item.downloadUrl !== item.url &&
    !isHlsUrl(item.downloadUrl) &&
    !attempts.hls
  ) {
    return { type: "hls", url: item.downloadUrl };
  }

  // An opt-in cache stream has already tried the proxy. Preserve the
  // original direct playback path without cycling back to the proxy.
  if (cacheStream && item && !item.offlineOnly && !item.localPath &&
      !needsMediaResolution(item.url) && isLoopbackSource(source) &&
      !attempts.proxy && canProxyAfter(code)) {
    return { type: "direct", url: item.url };
  }

  const recoverable = isRecoverable(code);

  if (
    recoverable &&
    item?.localPath &&
    isLoopbackSource(source) &&
    !attempts.local
  ) {
    return { type: "local", localPath: item.localPath };
  }

  if (
    recoverable &&
    item &&
    isLoopbackSource(source) &&
    !item.localPath &&
    needsMediaResolution(item.url) &&
    !attempts.provider
  ) {
    return { type: "provider", url: item.url };
  }

  const message = failureMessage(code);
  const directUrl = item?.downloadUrl ?? item?.url;
  const proxyAllowed =
    Boolean(item) &&
    Boolean(directUrl?.startsWith("https://")) &&
    !item?.localPath &&
    !isHlsUrl(item?.url ?? "") &&
    !isLoopbackSource(source) &&
    canProxyAfter(code);

  if (proxyAllowed && item && directUrl && !attempts.proxy) {
    return { type: "proxy", url: directUrl, providerUrl: item.url };
  }

  if (
    transcodeEnabled &&
    item &&
    item.url.startsWith("https://") &&
    (code === MEDIA_ERR_SRC_NOT_SUPPORTED || code === MEDIA_ERR_DECODE)
  ) {
    return { type: "transcode", message };
  }

  return { type: "fail", message };
}
