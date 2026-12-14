const PREFETCH_LIMIT = 256;
const prefetchedImages = new Set<string>();
// Resolve older prefetches through cacheMedia again before the backend's
// 30-second handoff window closes. A disk hit mints a fresh URL.
const cachedImages = new Map<string, { localUrl: string; created: number }>();
const pendingCachedImages = new Map<string, Promise<string>>();

function trim<T>(values: {
  size: number;
  keys(): IterableIterator<T>;
  delete(key: T): unknown;
}) {
  while (values.size > PREFETCH_LIMIT) {
    const first = values.keys().next().value;
    if (first === undefined) break;
    values.delete(first);
  }
}

/** Mark a full image as loaded and ready for the viewer's image element. */
export function markImagePrefetched(url: string): void {
  prefetchedImages.add(url);
  trim(prefetchedImages);
}

export function isImagePrefetched(url: string): boolean {
  return prefetchedImages.has(url);
}

/** Drop an optimistic prefetch after the image failed to load. */
export function forgetImagePrefetched(url: string): void {
  prefetchedImages.delete(url);
}

/** Record a completed media-cache prefetch and its loopback URL. */
export function markCachedImagePrefetched(
  url: string,
  localUrl: string,
): void {
  cachedImages.set(url, { localUrl, created: Date.now() });
  trim(cachedImages);
}

export function cachedImagePrefetched(url: string): string | null {
  const cached = cachedImages.get(url);
  if (!cached) return null;
  const age = Date.now() - cached.created;
  if (age >= 0 && age < 20_000) return cached.localUrl;
  cachedImages.delete(url);
  return null;
}

export function forgetCachedImage(url: string, localUrl: string): void {
  if (cachedImages.get(url)?.localUrl === localUrl) cachedImages.delete(url);
}

export function pendingCachedImagePrefetch(
  url: string,
): Promise<string> | null {
  return pendingCachedImages.get(url) ?? null;
}

/**
 * Track a media-cache download started ahead of time. The viewer reuses the
 * same promise instead of starting a second download when the image opens.
 */
export function trackCachedImagePrefetch(
  url: string,
  promise: Promise<string>,
): void {
  if (cachedImagePrefetched(url) || pendingCachedImages.has(url)) return;
  pendingCachedImages.set(url, promise);
  trim(pendingCachedImages);
  void promise
    .then((localUrl) => {
      markCachedImagePrefetched(url, localUrl);
      pendingCachedImages.delete(url);
    })
    .catch(() => {
      pendingCachedImages.delete(url);
    });
}

/** Used by tests; the maps only hold session state. */
export function clearImagePrefetchCache(): void {
  prefetchedImages.clear();
  cachedImages.clear();
  pendingCachedImages.clear();
}
