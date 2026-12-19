import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import type { Attachment } from "../../../shared/types";
import { clearImagePrefetchCache } from "../model/imagePrefetch";
import { Modal } from "../../../shared/ui";
import { ImageViewer } from "./ImageViewer";

vi.mock("../../../shared/api", () => ({
  api: {
    setActiveMedia: vi.fn().mockResolvedValue(undefined),
    cacheMedia: vi
      .fn()
      .mockResolvedValue("http://127.0.0.1:1/media/cached.jpg"),
  },
}));

vi.mock("../model/useImageViewerSource", () => ({
  useImageViewerSource: () => ({
    displaySrc: "https://example.com/page.jpg",
    progress: null,
    failed: false,
    handleImageError: vi.fn(),
  }),
}));

function image(name: string): Attachment {
  return {
    name,
    path: `/${name}`,
    url: `https://example.com/${name}`,
    thumbnailUrl: `https://example.com/thumb-${name}`,
    downloadUrl: `https://example.com/${name}`,
    kind: "image",
    provider: "pawchive",
    ext: "jpg",
    previewOnly: false,
  };
}

describe("image viewer comic mode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    act(() => useAppStore.setState({ settings: DEFAULT_SETTINGS }));
    clearImagePrefetchCache();
  });

  it("leaves arrow keys to a dialog above the viewer", async () => {
    const change = vi.fn();
    render(
      <>
        <ImageViewer
          images={[image("one.jpg"), image("two.jpg")]}
          index={0}
          onIndexChange={change}
          onClose={vi.fn()}
        />
        <Modal open title="Prompt" onClose={vi.fn()}>
          <input aria-label="Password" />
        </Modal>
      </>,
    );
    await screen.findByAltText("one.jpg");
    fireEvent.keyDown(screen.getByLabelText("Password"), { key: "ArrowRight" });
    expect(change).not.toHaveBeenCalled();
  });

  it("shows a loading overlay until the image decodes", () => {
    render(
      <ImageViewer
        images={[image("one.jpg")]}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText("Loading image…")).toBeInTheDocument();
    fireEvent.load(screen.getByAltText("one.jpg"));
    expect(screen.queryByText("Loading image…")).not.toBeInTheDocument();
  });

  it("prefetches the next two images when enabled", () => {    const sources: string[] = [];
    class FakeImage {
      decoding = "";
      set src(value: string) {
        sources.push(value);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg"), image("three.jpg")]}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={() => undefined}
        prefetchCount={2}
      />,
    );

    expect(sources).toEqual([
      "https://example.com/two.jpg",
      "https://example.com/three.jpg",
    ]);
  });

  it("prefetches previous images when the reading direction is previous", () => {
    const sources: string[] = [];
    class FakeImage {
      decoding = "";
      set src(value: string) {
        sources.push(value);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg"), image("three.jpg")]}
        index={2}
        onIndexChange={() => undefined}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={() => undefined}
        prefetchCount={2}
        prefetchDirection="previous"
      />,
    );

    expect(sources).toEqual([
      "https://example.com/two.jpg",
      "https://example.com/one.jpg",
    ]);
  });

  it("prefetches through the media cache when caching is enabled", async () => {
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, cacheMedia: true },
    });

    await act(async () => {
      render(
        <ImageViewer
          images={[image("one.jpg"), image("two.jpg"), image("three.jpg")]}
          index={0}
          onIndexChange={() => undefined}
          onClose={() => undefined}
          comicMode
          onToggleComicMode={() => undefined}
          onNextPost={() => undefined}
          prefetchCount={2}
        />,
      );
    });

    expect(api.cacheMedia).toHaveBeenCalledWith("https://example.com/two.jpg");
    expect(api.cacheMedia).toHaveBeenCalledWith("https://example.com/three.jpg");
  });

  it("advances to the next post when the last image is reached", () => {
    const nextPost = vi.fn();
    const onIndexChange = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg")]}
        index={1}
        onIndexChange={onIndexChange}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={nextPost}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Next post" }));

    expect(nextPost).toHaveBeenCalledTimes(1);
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("moves to the previous post from the first image", () => {
    const previousPost = vi.fn();
    const onIndexChange = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg")]}
        index={0}
        onIndexChange={onIndexChange}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={() => undefined}
        onPreviousPost={previousPost}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous post" }));

    expect(previousPost).toHaveBeenCalledTimes(1);
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("still advances within the current post before loading the next one", () => {
    const nextPost = vi.fn();
    const onIndexChange = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg")]}
        index={0}
        onIndexChange={onIndexChange}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={() => undefined}
        onNextPost={nextPost}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Next image" }));

    expect(onIndexChange).toHaveBeenCalledWith(1);
    expect(nextPost).not.toHaveBeenCalled();
  });

  it("toggles comic mode from the viewer controls", () => {
    const toggle = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg")]}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => undefined}
        comicMode
        onToggleComicMode={toggle}
        onNextPost={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Comic mode on" }));
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("changes image with a trackpad swipe or a mouse drag, not a short drag", () => {
    // jsdom has no PointerEvent; give mouse drags their pointer fields.
    class FakePointerEvent extends MouseEvent {
      pointerType: string;
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? "";
        this.pointerId = init.pointerId ?? 0;
      }
    }
    vi.stubGlobal("PointerEvent", FakePointerEvent);
    const onIndexChange = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg"), image("three.jpg")]}
        index={1}
        onIndexChange={onIndexChange}
        onClose={() => undefined}
      />,
    );
    const viewer = screen.getByRole("dialog", { name: "Image viewer" });

    fireEvent.wheel(viewer, { deltaX: 60, deltaY: 2 });
    fireEvent.wheel(viewer, { deltaX: 60, deltaY: 0 });
    fireEvent.wheel(viewer, { deltaX: 60, deltaY: 0 });
    expect(onIndexChange).toHaveBeenCalledTimes(1);
    expect(onIndexChange).toHaveBeenLastCalledWith(2);

    const mouse = { pointerType: "mouse", pointerId: 1, button: 0 };
    fireEvent.pointerDown(viewer, { ...mouse, clientX: 300, clientY: 200 });
    fireEvent.pointerMove(viewer, { ...mouse, clientX: 290, clientY: 200 });
    fireEvent.pointerUp(viewer, { ...mouse, clientX: 290, clientY: 200 });
    expect(onIndexChange).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(viewer, { ...mouse, clientX: 200, clientY: 200 });
    fireEvent.pointerMove(viewer, { ...mouse, clientX: 300, clientY: 210 });
    fireEvent.pointerUp(viewer, { ...mouse, clientX: 320, clientY: 210 });
    expect(onIndexChange).toHaveBeenCalledTimes(2);
    expect(onIndexChange).toHaveBeenLastCalledWith(0);
  });

  it("puts the controls at the bottom within thumb reach on phones", () => {
    const close = vi.fn();
    render(
      <ImageViewer
        images={[image("one.jpg"), image("two.jpg")]}
        index={0}
        onIndexChange={() => undefined}
        onClose={close}
        subtitle="Summer sketches"
        controlsPlacement="bottom"
      />,
    );
    const button = screen.getByRole("button", { name: "Close viewer" });
    const bar = button.closest("[data-viewer-controls]");
    expect(bar).toHaveAttribute("data-viewer-controls", "bottom");
    expect(bar).toHaveClass("bottom-0");
    expect(bar).not.toHaveClass("top-0");
    expect(screen.getByText("Summer sketches")).toBeInTheDocument();
    fireEvent.click(button);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
