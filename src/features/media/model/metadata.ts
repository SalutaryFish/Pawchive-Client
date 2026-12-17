import { isMobile } from "../../../shared/lib/platform";

type Dimensions = { width: number; height: number };
const dimensions = new Map<string, Dimensions>();
const sizes = new Map<string, number>();

function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.set(key, value);
  if (cache.size > 512) cache.delete(cache.keys().next().value!);
}

export function rememberDimensions(key: string, width: number, height: number) {
  if (width > 0 && height > 0) remember(dimensions, key, { width, height });
}

export function rememberSize(key: string, size: number) {
  if (size > 0) remember(sizes, key, size);
}

export const knownDimensions = (key: string) => dimensions.get(key);
export const knownSize = (key: string) => sizes.get(key);

const waiting = new Set<() => void>();
let active = 0;

function drain() {
  while (waiting.size && active < (isMobile ? 2 : 4)) {
    const next = waiting.values().next().value!;
    waiting.delete(next);
    next();
  }
}

// Each attachment runs its probes sequentially. Remove queued work immediately
// on navigation and keep the slot until any in-flight cancellation settles.
export function scheduleMetadata(run: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController();
  const start = () => {
    active++;
    void run(controller.signal).catch(() => undefined).finally(() => {
      active--;
      drain();
    });
  };
  waiting.add(start);
  drain();
  return () => {
    waiting.delete(start);
    controller.abort();
  };
}
