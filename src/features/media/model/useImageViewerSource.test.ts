import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import type { Attachment } from "../../../shared/types";
import {
  cachedImagePrefetched,
  clearImagePrefetchCache,
  markCachedImagePrefetched,
  markImagePrefetched,
  trackCachedImagePrefetch,
} from "./imagePrefetch";
import { useImageViewerSource } from "./useImageViewerSource";

const image: Attachment = {
  name: "full.jpeg",
  path: "/24/aa/full.jpeg",
  url: "https://file.pawchive.pw/data/24/aa/full.jpeg",
  thumbnailUrl: "https://img.pawchive.pw/thumbnail/data/4/aa/full.jpeg",
  downloadUrl: "https://file.pawchive.pw/data/24/aa/full.jpeg",
  kind: "image",
  provider: "pawchive",
  ext: "jpeg",
  previewOnly: false,
};

describe("image viewer source", () => {
  beforeEach(() => {
    vi.spyOn(api, "setActiveMedia").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearImagePrefetchCache();
  });

  it("uses a downloaded local image without fetching the remote file", async () => {
    const localImage: Attachment = {
      ...image,
      localPath: "/tmp/Downloads/Ada/full.jpeg",
    };
    const localMediaUrl = vi
      .spyOn(api, "localMediaUrl")
      .mockResolvedValue("http://127.0.0.1/media/local");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useImageViewerSource({ image: localImage, cacheMedia: false }),
    );

    expect(result.current.displaySrc).toBe(image.thumbnailUrl);
    await waitFor(() =>
      expect(result.current.displaySrc).toBe("http://127.0.0.1/media/local"),
    );
    expect(localMediaUrl).toHaveBeenCalledWith(localImage.localPath);
    expect(fetchMock).not.toHaveBeenCalled();
    localMediaUrl.mockRestore();
  });

  it("opens a prefetched image at full resolution without the thumbnail", () => {
    markImagePrefetched(image.url);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useImageViewerSource({ image, cacheMedia: false }),
    );

    expect(result.current.displaySrc).toBe(image.url);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens a media-cache prefetched image at the cached URL", async () => {
    const cached = "http://127.0.0.1:1/media/cached.jpg";
    markCachedImagePrefetched(image.url, cached);
    const cacheMedia = vi.spyOn(api, "cacheMedia");

    const { result } = renderHook(() =>
      useImageViewerSource({ image, cacheMedia: true }),
    );

    expect(result.current.displaySrc).toBe(cached);
    await waitFor(() => expect(api.setActiveMedia).toHaveBeenCalledWith([cached]));
    expect(result.current.progress).toBeNull();
    expect(cacheMedia).not.toHaveBeenCalled();
    cacheMedia.mockRestore();
  });

  it("does not reuse an expired or released image link", () => {
    const cached = "http://127.0.0.1:1/media/prefetch";
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      markCachedImagePrefetched(image.url, cached);
      clock.mockReturnValue(32000);
      expect(cachedImagePrefetched(image.url)).toBeNull();
      markCachedImagePrefetched(image.url, cached);
      const view = renderHook(() => useImageViewerSource({ image, cacheMedia: true }));
      expect(view.result.current.displaySrc).toBe(cached);
      view.unmount();
      expect(cachedImagePrefetched(image.url)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("reuses an in-flight media-cache prefetch", async () => {
    const cached = "http://127.0.0.1:1/media/cached.jpg";
    let resolve!: (url: string) => void;
    const pending = new Promise<string>((done) => {
      resolve = done;
    });
    trackCachedImagePrefetch(image.url, pending);
    const cacheMedia = vi.spyOn(api, "cacheMedia");

    const { result } = renderHook(() =>
      useImageViewerSource({ image, cacheMedia: true }),
    );

    expect(result.current.displaySrc).toBe(image.thumbnailUrl);
    act(() => resolve(cached));
    await waitFor(() => expect(result.current.displaySrc).toBe(cached));
    expect(cacheMedia).not.toHaveBeenCalled();
    cacheMedia.mockRestore();
  });

  it("lets the image element stream the original across equal rerenders", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { result, rerender } = renderHook(
      ({ current }) => useImageViewerSource({ image: current, cacheMedia: false }),
      { initialProps: { current: image } },
    );
    expect(result.current.displaySrc).toBe(image.url);
    rerender({ current: { ...image } });
    expect(result.current.displaySrc).toBe(image.url);
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => result.current.handleImageError());
    expect(result.current.displaySrc).toBe(image.thumbnailUrl);
    act(() => result.current.handleImageError());
    expect(result.current.failed).toBe(true);
  });

  it("falls back to native loading after a failed cache request", async () => {
    const cache = vi.spyOn(api, "cacheMedia").mockRejectedValue(new Error("unavailable"));
    const { result } = renderHook(() => useImageViewerSource({ image, cacheMedia: true }));
    await waitFor(() => expect(result.current.displaySrc).toBe(image.url));
    cache.mockRestore();
  });
});
