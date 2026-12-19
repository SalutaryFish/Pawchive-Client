import { api } from "../../../shared/api";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaThumbnail } from "./MediaThumbnail";
import * as localThumbnails from "../model/localThumbnails";

describe("media thumbnail", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves provider images only near the viewport and refreshes once", async () => {
    const mediaUrl = "https://www.dropbox.com/s/abc/photo.jpg";
    const media = { name: "photo.jpg", size: 1024, kind: "image" as const, provider: "dropbox" as const };
    const resolve = vi.spyOn(api, "resolveMedia")
      .mockResolvedValueOnce({ ...media, url: "http://127.0.0.1/media/first" })
      .mockResolvedValueOnce({ ...media, url: "http://127.0.0.1/media/second" });
    let visible!: () => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: (entries: {isIntersecting: boolean}[]) => void) {
        visible = () => cb([{isIntersecting: true}]);
      }
      observe() {}
      disconnect() {}
    });
    try {
      const view = render(<MediaThumbnail kind="image" mediaUrl={mediaUrl} />);
      expect(resolve).not.toHaveBeenCalled();
      expect(view.container.querySelector("img")).toBeNull();
      act(visible);
      const image = () => view.container.querySelector("img")!;
      await waitFor(() => expect(image().src).toContain("/first"));
      fireEvent.error(image());
      await waitFor(() => expect(image().src).toContain("/second"));
      fireEvent.error(image());
      await waitFor(() => expect(image()).toBeNull());
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("only registers the visible ends of a 300-image provider gallery", async () => {
    const urls = Array.from({ length: 300 }, (_, i) => `https://www.dropbox.com/s/abc/${i}.jpg`);
    const resolve = vi.spyOn(api, "resolveMedia").mockResolvedValue({
      name: "photo.jpg", size: 1024, kind: "image", provider: "dropbox", url: "http://127.0.0.1/media/token",
    });
    const show: (() => void)[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        show.push(() => cb([{ isIntersecting: true }]));
      }
      observe() {}
      disconnect() {}
    });
    try {
      const view = render(<>{urls.map(url => <MediaThumbnail key={url} kind="image" mediaUrl={url} />)}</>);
      expect(resolve).not.toHaveBeenCalled();
      act(() => { show[0](); show[299](); });
      await waitFor(() => expect(view.container.querySelectorAll("img")).toHaveLength(2));
      expect(resolve.mock.calls.map(([url]) => url)).toEqual([urls[0], urls[299]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows an image that is already cached", () => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(
      true,
    );

    const { container } = render(
      <MediaThumbnail
        kind="image"
        thumbnailUrl="https://img.pawchive.pw/thumbnail/data/aa/bb/image.jpg"
        mediaUrl="https://file.pawchive.pw/data/aa/bb/image.jpg"
      />,
    );

    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(image).toHaveClass("opacity-100");
  });

  it("falls back to the thumbnail if refreshing a missing local image fails", async () => {
    vi.spyOn(api, "localMediaUrl").mockResolvedValueOnce("local.jpg")
      .mockRejectedValueOnce(new Error("missing"));
    const { container } = render(
      <MediaThumbnail kind="image" localPath="/tmp/a.jpg" thumbnailUrl="preview.jpg" />,
    );
    const image = container.querySelector("img")!;
    await waitFor(() => expect(image).toHaveAttribute("src", "local.jpg"));
    fireEvent.error(image);
    await waitFor(() => expect(image).toHaveAttribute("src", "preview.jpg"));
  });

  it("shows a small copy of a downloaded image instead of the full file", async () => {
    vi.spyOn(localThumbnails, "canDownscaleImages").mockReturnValue(true);
    const thumbnail = vi.spyOn(localThumbnails, "localThumbnail")
      .mockResolvedValue({ url: "blob:small", width: 3000, height: 2000 });
    vi.spyOn(api, "localMediaUrl").mockResolvedValue("http://127.0.0.1/full.jpg");
    const { container } = render(
      <MediaThumbnail kind="image" localPath="/tmp/photo.jpg" className="h-14 w-14" />,
    );
    const image = () => container.querySelector("img")!;
    await waitFor(() => expect(image()).toHaveAttribute("src", "blob:small"));
    expect(thumbnail).toHaveBeenCalledWith(
      "/tmp/photo.jpg",
      "http://127.0.0.1/full.jpg",
      expect.any(Number),
    );
  });

  it("falls back to the full downloaded image when no small copy is made", async () => {
    vi.spyOn(localThumbnails, "canDownscaleImages").mockReturnValue(true);
    vi.spyOn(localThumbnails, "localThumbnail").mockResolvedValue(null);
    vi.spyOn(api, "localMediaUrl").mockResolvedValue("http://127.0.0.1/full.jpg");
    const { container } = render(
      <MediaThumbnail kind="image" localPath="/tmp/photo.jpg" />,
    );
    await waitFor(() =>
      expect(container.querySelector("img")).toHaveAttribute("src", "http://127.0.0.1/full.jpg"),
    );
  });

  it("watches the viewport for thumbnails outside the main scroll area", async () => {
    vi.spyOn(localThumbnails, "canDownscaleImages").mockReturnValue(true);
    vi.spyOn(localThumbnails, "localThumbnail")
      .mockResolvedValue({ url: "blob:small", width: 3000, height: 2000 });
    vi.spyOn(api, "localMediaUrl").mockResolvedValue("http://127.0.0.1/full.jpg");
    const roots: Array<Element | Document | null | undefined> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options?: IntersectionObserverInit) {
        roots.push(options?.root);
        queueMicrotask(() => callback([{ isIntersecting: true }]));
      }
      observe() {}
      disconnect() {}
    });
    const main = document.createElement("div");
    main.id = "main-scroll";
    document.body.appendChild(main);
    try {
      const { container } = render(<MediaThumbnail kind="image" localPath="/tmp/in-a-sheet.jpg" />);
      await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "blob:small"));
      // The sheet is not inside #main-scroll, so the observer must use the viewport.
      expect(roots).toContain(null);
      expect(roots).not.toContain(main);
    } finally {
      main.remove();
      vi.unstubAllGlobals();
    }
  });
});
