/**
 * Decode and shrink a downloaded image off the main thread. Drawing a
 * multi-megapixel photo into a canvas on the main thread cost tens of
 * milliseconds per thumbnail and stalled scrolling while thumbnails were made.
 */

export type ThumbnailRequest = {
  id: number;
  source: string;
  size: number;
  type: string;
};

export type ThumbnailReply = {
  id: number;
  blob: Blob | null;
  width: number;
  height: number;
  failed?: boolean;
};

/** Skip the work when the original is already near the shown size. */
const WORTHWHILE_SCALE = 0.75;

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ThumbnailRequest>) => void) | null;
  postMessage(message: ThumbnailReply): void;
};

scope.onmessage = async ({ data }) => {
  const { id, source, size, type } = data;
  try {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bitmap = await createImageBitmap(await response.blob());
    const { width, height } = bitmap;
    try {
      // Thumbnails use object-cover, so the short side must fill the box.
      const scale = size / Math.min(width, height);
      if (!width || !height || scale >= WORTHWHILE_SCALE) {
        scope.postMessage({ id, blob: null, width, height });
        return;
      }
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(width * scale)),
        Math.max(1, Math.round(height * scale)),
      );
      const context = canvas.getContext("2d");
      if (!context) throw new Error("No 2D context");
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await canvas.convertToBlob({ type, quality: 0.86 });
      scope.postMessage({ id, blob, width, height });
    } finally {
      bitmap.close();
    }
  } catch {
    scope.postMessage({ id, blob: null, width: 0, height: 0, failed: true });
  }
};
