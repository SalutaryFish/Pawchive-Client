import type {
  ThumbnailReply,
  ThumbnailRequest,
} from "./localThumbnails.worker";

/**
 * Small thumbnails for downloaded images.
 *
 * A downloaded image's thumbnail used to be the full file. A list of
 * multi-megapixel photos then kept full-size decodes alive and rescaled them
 * on every repaint, which made scrolling the Downloads page stutter, most of
 * all in WebKit (macOS, iOS and Linux). Each file is now decoded once near
 * the viewport, drawn in a worker at the size it is shown at and kept as a small blob URL.
 * Any failure falls back to the original file.
 */

export type LocalThumbnail = {
  /** Small blob URL, or null when the original should be shown. */
  url: string | null;
  /** Natural size of the original image, for the metadata cache. */
  width: number;
  height: number;
};

export type ThumbnailRenderer = (
  source: string,
  size: number,
  type: string,
) => Promise<{ blob: Blob | null; width: number; height: number }>;

const BUCKET = 64;
const MIN_SIZE = 96;
const MAX_SIZE = 1024;

/** Round a device-pixel size up to a shared bucket so cache entries are reused. */
export function thumbnailBucket(devicePixels: number): number {
  const size = Math.ceil(Math.max(devicePixels, 1) / BUCKET) * BUCKET;
  return Math.min(MAX_SIZE, Math.max(MIN_SIZE, size));
}

const LOSSLESS = /\.(png|gif|webp|avif|bmp|ico)$/i;

export function thumbnailType(path: string): string {
  return LOSSLESS.test(path) ? "image/png" : "image/jpeg";
}

export function createThumbnailStore({
  render,
  limit = 800,
  concurrency = 2,
  failureLimit = 4,
  createUrl = (blob: Blob) => URL.createObjectURL(blob),
  revokeUrl = (url: string) => URL.revokeObjectURL(url),
}: {
  render: ThumbnailRenderer;
  limit?: number;
  concurrency?: number;
  /**
   * Failures before any success after which thumbnails stop being made.
   * A webview that cannot run the worker or reach the loopback server then
   * shows originals at once instead of failing for every image.
   */
  failureLimit?: number;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
}) {
  const entries = new Map<string, Promise<LocalThumbnail | null>>();
  const queue: Array<() => void> = [];
  let running = 0;
  let succeeded = false;
  let failures = 0;

  const pump = () => {
    while (running < concurrency && queue.length > 0) {
      running += 1;
      queue.shift()?.();
    }
  };

  const schedule = <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      queue.push(() => {
        task()
          .then(resolve, reject)
          .finally(() => {
            running -= 1;
            pump();
          });
      });
      pump();
    });

  const evict = () => {
    while (entries.size > limit) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      const pending = entries.get(oldest);
      entries.delete(oldest);
      void pending?.then((result) => {
        if (result?.url) revokeUrl(result.url);
      });
    }
  };

  return {
    /**
     * A thumbnail of `source` (a URL for the file at `path`) about
     * `devicePixels` on its longest shown side.
     */
    get(path: string, source: string, devicePixels: number) {
      const size = thumbnailBucket(devicePixels);
      const key = `${path}@${size}`;
      const existing = entries.get(key);
      if (existing) {
        // Refresh recency.
        entries.delete(key);
        entries.set(key, existing);
        return existing;
      }
      const pending = schedule(() => render(source, size, thumbnailType(path)))
        .then(({ blob, width, height }) => {
          succeeded = true;
          return { url: blob ? createUrl(blob) : null, width, height };
        })
        .catch(() => {
          failures += 1;
          return null;
        });
      entries.set(key, pending);
      evict();
      return pending;
    },
    get size() {
      return entries.size;
    },
    get disabled() {
      return !succeeded && failures >= failureLimit;
    },
  };
}

let supported: boolean | null = null;

/**
 * Whether this webview can make thumbnails in a worker. Without
 * OffscreenCanvas (older iOS) the original file is shown as before; making
 * thumbnails on the main thread cost more scrolling time than it saved.
 */
export function canDownscaleImages(): boolean {
  if (store.disabled) return false;
  if (supported !== null) return supported;
  supported =
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof createImageBitmap === "function" &&
    typeof URL.createObjectURL === "function" &&
    !/jsdom/i.test(navigator.userAgent);
  return supported;
}

let worker: Worker | null = null;
let nextRequest = 0;
const waiting = new Map<number, {
  resolve: (reply: ThumbnailReply) => void;
  reject: (error: Error) => void;
}>();

function thumbnailWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(
    new URL("./localThumbnails.worker.ts", import.meta.url),
    { type: "module" },
  );
  created.onmessage = ({ data }: MessageEvent<ThumbnailReply>) => {
    const request = waiting.get(data.id);
    if (!request) return;
    waiting.delete(data.id);
    if (data.failed) request.reject(new Error("Thumbnail failed"));
    else request.resolve(data);
  };
  created.onerror = () => {
    // A worker that cannot start or crashes disables thumbnails for the
    // session; every waiting thumbnail falls back to its original file.
    supported = false;
    worker = null;
    created.terminate();
    for (const request of waiting.values()) {
      request.reject(new Error("Thumbnail worker failed"));
    }
    waiting.clear();
  };
  worker = created;
  return created;
}

/** A stalled request shows the original instead of an empty thumbnail. */
const REQUEST_TIMEOUT_MS = 20_000;

const renderInWorker: ThumbnailRenderer = (source, size, type) =>
  new Promise<ThumbnailReply>((resolve, reject) => {
    const id = ++nextRequest;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("Thumbnail timed out"));
    }, REQUEST_TIMEOUT_MS);
    waiting.set(id, {
      resolve: (reply) => {
        clearTimeout(timer);
        resolve(reply);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    const request: ThumbnailRequest = { id, source, size, type };
    try {
      thumbnailWorker().postMessage(request);
    } catch (error) {
      waiting.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      waiting.delete(id);
    }
  });

const store = createThumbnailStore({ render: renderInWorker });

export function localThumbnail(
  path: string,
  source: string,
  devicePixels: number,
): Promise<LocalThumbnail | null> {
  if (store.disabled) return Promise.resolve(null);
  return store.get(path, source, devicePixels);
}
