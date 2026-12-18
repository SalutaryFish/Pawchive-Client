import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import type { QueueItem } from "../../../shared/types";
import { Player } from "./Player";
import { clearProgressCache, rememberProgress } from "../model/progress";
import { usePlayerStore } from "../model/store";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => undefined),
}));

const device = vi.hoisted(() => ({ mobile: false, ios: false }));
vi.mock("../../../shared/lib/platform", async (original) => ({
  ...await original<typeof import("../../../shared/lib/platform")>(),
  get isIos() { return device.ios; },
  get isMobile() { return device.mobile; },
}));

vi.mock("../../../shared/api", () => ({
  api: {
    cacheMedia: vi.fn().mockResolvedValue(""),
    validateMedia: vi.fn(),
    openInVlc: vi.fn(),
    reportMediaBuffer: vi.fn().mockResolvedValue(undefined),
    setActiveMedia: vi.fn().mockResolvedValue(undefined),
    getProgress: vi.fn(),
    getCachedMediaUrl: vi.fn().mockResolvedValue(null),
    saveProgress: vi.fn(),
    transcodeMedia: vi.fn(),
    resolveMedia: vi.fn(),
    localMediaUrl: vi.fn(),
    readSubtitle: vi.fn(),
    openExternal: vi.fn(),
    setStatusBarHidden: vi.fn().mockResolvedValue(undefined),
  },
}));

const providerItem: QueueItem = {
  id: "patreon:1:3:https://cloud.example.com/s/abcdef123456",
  url: "https://cloud.example.com/s/abcdef123456",
  filePath: "https://cloud.example.com/s/abcdef123456",
  fileName: "share.mp4",
  mediaKind: "video",
  title: "A remote video",
  creatorName: "Ada",
  artwork: null,
  service: "patreon",
  creatorId: "1",
  postId: "3",
};

const item: QueueItem = {
  id: "patreon:1:2:/aa/bb/clip.mp4",
  url: "https://file.pawchive.pw/data/aa/bb/clip.mp4",
  filePath: "/aa/bb/clip.mp4",
  fileName: "clip.mp4",
  mediaKind: "video",
  title: "A video",
  creatorName: "Ada",
  artwork: null,
  service: "patreon",
  creatorId: "1",
  postId: "2",
};

const localItem: QueueItem = {
  ...item,
  id: "patreon:1:2:local:/downloads/clip.mp4",
  localPath: "/downloads/clip.mp4",
};

describe("player", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    device.mobile = false;
    device.ios = false;
    clearProgressCache();
    useAppStore.setState({
      toasts: [],
      route: { name: "home" },
      previousRoute: null,
    });
    usePlayerStore.setState({
      queue: [item],
      currentId: item.id,
      playing: true,
      volume: 1,
      muted: false,
      speed: 1,
      expanded: false,
      currentTime: 0,
      duration: 0,
      buffered: 0,
    });
    vi.mocked(api.validateMedia).mockResolvedValue(item.url);
    vi.mocked(api.getProgress).mockResolvedValue({
      filePath: item.filePath,
      position: 30,
      duration: 120,
      updatedAt: 1700000000,
    });
    vi.mocked(api.saveProgress).mockResolvedValue(undefined);
    vi.mocked(api.transcodeMedia).mockReset();
  });

  it("requests media data immediately only while playback is requested", async () => {
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    expect(video.preload).toBe("auto");
    act(() => usePlayerStore.getState().setPlaying(false));
    expect(video.preload).toBe("metadata");
  });

  it("does not redownload a completed video to fill the cache", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
    try {
      vi.mocked(api.resolveMedia).mockResolvedValueOnce({
        url: "http://127.0.0.1:1/media/cache", name: "clip.mp4", size: 10, kind: "video", provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.getAttribute("src")).toBeTruthy());
      fireEvent.loadedMetadata(video);
      Object.defineProperty(video, "buffered", { configurable: true, value: {
        length: 2, start: (i: number) => i ? 90 : 0, end: (i: number) => i ? 120 : 9,
      } });
      video.currentTime = 5;
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      fireEvent.progress(video);
      expect(api.reportMediaBuffer).toHaveBeenCalledWith(video.src, 4);
      fireEvent.ended(video);
      expect(api.cacheMedia).not.toHaveBeenCalled();
      expect(video.src).toContain("/media/cache");
    } finally {
      act(() => useAppStore.setState({ settings }));
    }
  });

  it("falls back to validated direct playback when cache streaming fails", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
    try {
      const url = "http://127.0.0.1:1/media/failed";
      vi.mocked(api.resolveMedia).mockResolvedValueOnce({
        url, name: "clip.mp4", size: 10, kind: "video", provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video")!;
      await waitFor(() => expect(video.src).toBe(url));
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(item.url));
      expect(api.validateMedia).toHaveBeenCalledWith(item.url);
      fireEvent.error(video);
      expect(api.resolveMedia).toHaveBeenCalledTimes(1);
    } finally {
      act(() => useAppStore.setState({ settings }));
    }
  });

  it("skips the plaintext cache lookup for Proton playback", async () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({ settings: { ...settings, cacheMedia: true } });
    try {
      const url = "https://drive.proton.me/urls/token?pawchive_node=vol~one#pass";
      const source = "http://127.0.0.1:1/media/start";
      vi.mocked(api.resolveMedia).mockResolvedValueOnce({
        url: source, name: "clip.mp4", size: 10, kind: "video", provider: "proton",
      });
      usePlayerStore.setState({ queue: [{ ...item, url, filePath: url }] });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(source));
      expect(api.getCachedMediaUrl).not.toHaveBeenCalled();
    } finally {
      act(() => useAppStore.setState({ settings }));
    }
  });

  it("keeps the external VLC action off desktop", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
  });

  it("keeps VLC out of normal controls and network errors", async () => {
    device.mobile = true;
    const url = "http://127.0.0.1:1/media/leased";
    vi.mocked(api.localMediaUrl).mockResolvedValue(url);
    usePlayerStore.setState({ queue: [localItem], currentId: localItem.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(url));
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } });
    fireEvent.error(video);
    await waitFor(() => expect(api.localMediaUrl).toHaveBeenCalledTimes(2));
    fireEvent.error(video);
    await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
  });

  it("offers VLC without loading an MKV when iOS reports no Matroska support", async () => {
    device.mobile = device.ios = true;
    const mkv = { ...item, fileName: "clip.MKV", url: item.url.replace(".mp4", ".mkv") };
    vi.mocked(api.validateMedia).mockResolvedValueOnce(mkv.url);
    usePlayerStore.setState({ queue: [mkv], expanded: true });
    render(<Player />);
    const button = await screen.findByRole("button", { name: "Open in VLC" });
    expect(document.querySelector("video")?.getAttribute("src")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(api.openInVlc).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(api.openInVlc).toHaveBeenCalledWith(mkv.url, null, false);
  });

  it("lets iOS try MKV files when the player reports support", async () => {
    device.mobile = device.ios = true;
    const canPlay = vi.spyOn(HTMLMediaElement.prototype, "canPlayType")
      .mockImplementation(type => type === "video/matroska" ? "maybe" : "");
    try {
      usePlayerStore.setState({ queue: [{ ...item, fileName: "clip.mkv" }], expanded: true });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
      expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    } finally {
      canPlay.mockRestore();
    }
  });

  it("hands a downloaded file to VLC only after a decode error", async () => {
    device.mobile = true;
    const url = "http://127.0.0.1:1/media/leased";
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce(url);
    usePlayerStore.setState({ queue: [localItem], currentId: localItem.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(url));
    Object.defineProperty(video, "error", { configurable: true, value: { code: 3 } });
    fireEvent.error(video);
    fireEvent.click(await screen.findByRole("button", { name: "Open in VLC" }));
    expect(api.localMediaUrl).toHaveBeenCalledTimes(1);
    expect(api.openInVlc).toHaveBeenCalledWith(url, localItem.localPath, false);
    expect(usePlayerStore.getState().playing).toBe(false);
  });

  it("keeps the current loopback file leased while paused and releases it on close", async () => {
    const url = "http://127.0.0.1:1/media/leased";
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce(url);
    usePlayerStore.setState({ queue: [localItem], currentId: localItem.id });
    const view = render(<Player />);
    await waitFor(() => expect(api.setActiveMedia).toHaveBeenCalledWith([url]));
    act(() => usePlayerStore.getState().setPlaying(false));
    expect(api.setActiveMedia).toHaveBeenLastCalledWith([url]);
    view.unmount();
    await waitFor(() => expect(api.setActiveMedia).toHaveBeenLastCalledWith([]));
  });

  it("saves progress before navigating to another page", async () => {
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      value: 42,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    fireEvent.loadedMetadata(video);
    window.dispatchEvent(new Event("pawchive:save-progress"));
    await waitFor(() =>
      expect(api.saveProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: "aa/bb/clip.mp4",
          position: 42,
          duration: 120,
        }),
      ),
    );
  });

  it("returns to Play after autoplay permission is denied", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new DOMException("User gesture required", "NotAllowedError"),
    );
    render(<Player />);
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
    expect(screen.getByLabelText("Play")).toBeInTheDocument();
  });

  it("forces playback when the media element is paused but the UI says playing", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    Object.defineProperty(video, "paused", {
      configurable: true,
      value: true,
    });
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    fireEvent.click(screen.getByLabelText("Pause"));
    expect(play).toHaveBeenCalled();
  });

  it.each([false, true])(
    "toggles mute with M when expanded is %s",
    async (expanded) => {
      usePlayerStore.setState({ expanded });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

      fireEvent.keyDown(window, { key: "m" });
      expect(usePlayerStore.getState().muted).toBe(true);

      fireEvent.keyDown(window, { key: "m" });
      expect(usePlayerStore.getState().muted).toBe(false);
    },
  );

  it.each([false, true])(
    "pauses with K when expanded is %s",
    async (expanded) => {
      usePlayerStore.setState({ expanded });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
      const video = document.querySelector("video") as HTMLVideoElement;
      Object.defineProperty(video, "paused", {
        configurable: true,
        value: false,
      });

      fireEvent.keyDown(window, { key: "k" });
      expect(usePlayerStore.getState().playing).toBe(false);
    },
  );

  it.each([false, true])(
    "pauses with Space when expanded is %s",
    async (expanded) => {
      usePlayerStore.setState({ expanded });
      render(<Player />);
      await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
      const video = document.querySelector("video") as HTMLVideoElement;
      Object.defineProperty(video, "paused", {
        configurable: true,
        value: false,
      });

      fireEvent.keyDown(window, { key: " " });
      expect(usePlayerStore.getState().playing).toBe(false);
    },
  );

  it("leaves Space available to focused buttons", async () => {
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    const button = screen.getByLabelText("Pause");
    button.focus();
    expect(fireEvent.keyDown(button, { key: " " })).toBe(true);
    expect(usePlayerStore.getState().playing).toBe(true);
  });

  it("expands the player with F when minimized", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

    fireEvent.keyDown(window, { key: "f" });
    expect(usePlayerStore.getState().expanded).toBe(true);
  });

  it("minimizes the player with F when expanded", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

    fireEvent.keyDown(window, { key: "f" });
    expect(usePlayerStore.getState().expanded).toBe(false);
  });

  it("ignores playback keys while typing", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();

    fireEvent.keyDown(input, { key: "m" });
    fireEvent.keyDown(input, { key: "k" });
    fireEvent.keyDown(input, { key: " " });

    expect(usePlayerStore.getState().muted).toBe(false);
    expect(usePlayerStore.getState().playing).toBe(true);
    input.remove();
  });

  it("shows the buffering animation beside the media time", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    const spinner = await screen.findByRole("status", { name: "Buffering" });
    const time = screen.getByText(/0:00 \/ 0:00/);
    expect(time.parentElement).toContainElement(spinner);
    expect(
      time.compareDocumentPosition(spinner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("opens the original post from the compact player title", async () => {
    window.location.hash = "#/home";
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    fireEvent.click(screen.getByTitle("Open original post"));
    expect(window.location.hash).toBe("#/post/patreon/1/2");
  });

  it("minimizes the player and opens the post from the expanded title", async () => {
    window.location.hash = "#/home";
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    fireEvent.click(screen.getByTitle("Open original post"));
    expect(window.location.hash).toBe("#/post/patreon/1/2");
    expect(usePlayerStore.getState().expanded).toBe(false);
  });

  it("expands the player when the compact thumbnail is clicked", async () => {
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    fireEvent.click(video);
    expect(usePlayerStore.getState().expanded).toBe(true);
  });

  it("hides and restores the player ui when the media is pressed", async () => {
    usePlayerStore.setState({ expanded: true });
    render(<Player />);
    await waitFor(() => expect(document.querySelector("video")?.src).toBe(item.url));

    const toggle = screen.getByLabelText("Toggle player controls");
    expect(screen.getByTitle("Open original post")).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.queryByTitle("Open original post")).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByTitle("Open original post")).toBeTruthy();
  });

  it("falls back to the direct download when HLS playback is unsupported", async () => {
    const hlsItem: QueueItem = {
      ...item,
      id: "patreon:1:2:/d/hash/clip.mp4",
      url: "https://t1.pawchive.pw/v/hash/master.m3u8?e=1&s=abc",
      downloadUrl: "https://t1.pawchive.pw/d/hash/clip.mp4?e=1&s=xyz",
      filePath: "/d/hash/clip.mp4",
    };
    usePlayerStore.setState({ queue: [hlsItem], currentId: hlsItem.id });
    vi.mocked(api.validateMedia).mockResolvedValue(hlsItem.url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(hlsItem.url));

    fireEvent.loadedMetadata(video);
    video.currentTime = 52;
    fireEvent.error(video);

    await waitFor(() => expect(video.src).toBe(hlsItem.downloadUrl));
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(52);
  });

  it("keeps keyboard skipping without adding skip buttons or custom PiP", async () => {
    const original = useAppStore.getState().settings;
    const view = render(<Player />);
    try {
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url));
      fireEvent.loadedMetadata(video);
      fireEvent.loadedData(video);
      act(() => usePlayerStore.setState({ currentTime: 5, duration: 40 }));
      expect(screen.queryByLabelText(/^Skip (back|forward)/)).toBeNull();
      fireEvent.click(screen.getByLabelText("Expand player"));
      act(() => useAppStore.setState({ settings: { ...original, skipSeconds: 30 } }));
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(video.currentTime).toBe(35);
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      expect(video.currentTime).toBe(5);
      expect(screen.queryByLabelText(/^Skip (back|forward)/)).toBeNull();
      expect(screen.queryByLabelText("Picture-in-picture")).toBeNull();
      expect(document.querySelector("video")).toBe(video);
    } finally {
      view.unmount();
      useAppStore.setState({ settings: original });
    }
  });

  it("shows the playing video instead of the artwork in the mini player", async () => {
    const artworkItem: QueueItem = {
      ...item,
      artwork: "https://img.pawchive.pw/thumbnail/data/aa/bb/cover.jpg",
    };
    usePlayerStore.setState({ queue: [artworkItem], currentId: artworkItem.id });
    vi.mocked(api.validateMedia).mockResolvedValue(artworkItem.url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    const stage = video.parentElement as HTMLElement;
    expect(stage.querySelector("img")).not.toBeNull();

    await waitFor(() => expect(video.src).toBe(artworkItem.url));
    fireEvent.loadedData(video);
    expect(stage.querySelector("img")).toBeNull();
  });

  it("retries direct media through the loopback proxy after a network error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 2 },
      });

      fireEvent.error(video);

      await waitFor(
        () => expect(api.resolveMedia).toHaveBeenCalledWith(item.url),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries a direct source through the proxy after a codec-style error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: false,
        },
      });
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      fireEvent.error(video);

      await waitFor(
        () => expect(api.resolveMedia).toHaveBeenCalledWith(item.url),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([3, 4])("refreshes a Proton MOV on iOS before reporting media error %i", async code => {
    device.mobile = device.ios = true;
    const url = "https://drive.proton.me/urls/token?pawchive_node=vol~one#pass";
    const mov = { ...providerItem, url, filePath: url, fileName: "IMG_3674.MOV" };
    const first = "http://127.0.0.1:1/media/original";
    const second = "http://127.0.0.1:1/media/refreshed";
    const media = { name: mov.fileName, size: 100, kind: "video" as const, provider: "proton" as const };
    vi.mocked(api.resolveMedia).mockReset()
      .mockResolvedValueOnce({ ...media, url: first })
      .mockResolvedValueOnce({ ...media, url: second });
    usePlayerStore.setState({ queue: [mov], currentId: mov.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(first));
    Object.defineProperty(video, "error", { configurable: true, value: { code } });
    fireEvent.error(video);
    // A second event for the outgoing source must not exhaust the new URL.
    fireEvent.error(video);
    await waitFor(() => expect(api.resolveMedia).toHaveBeenLastCalledWith(url, true));
    await waitFor(() => expect(video.src).toBe(second));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    fireEvent.error(video);
    await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    expect(api.resolveMedia).toHaveBeenCalledTimes(2);
  });

  it("retries a failed Drive MOV with fresh metadata and starts playback", async () => {
    device.mobile = device.ios = true;
    const url = "https://drive.google.com/file/d/example/view";
    const mov = { ...providerItem, url, filePath: url, fileName: "clip.mov" };
    const media = { name: mov.fileName, size: 100, kind: "video" as const, provider: "googleDrive" as const };
    const loopback = "http://127.0.0.1:1/media/";
    const resolve = vi.mocked(api.resolveMedia).mockReset();
    for (const id of ["old", "refresh", "retry"]) resolve.mockResolvedValueOnce({ ...media, url: loopback + id });
    usePlayerStore.setState({ queue: [mov], currentId: mov.id, expanded: true, playing: true });
    render(<Player />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });
    for (const id of ["old", "refresh"]) {
      await waitFor(() => expect(video.src).toBe(loopback + id));
      fireEvent.error(video);
    }
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(video.src).toBe(loopback + "retry"));
    expect(usePlayerStore.getState().playing).toBe(true);
    expect(resolve.mock.calls[2][1]).toBe(true);
  });

  it("re-resolves a provider source once before reporting a codec error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: false,
        },
      });
      const first = "http://127.0.0.1:1/media/first";
      const second = "http://127.0.0.1:1/media/second";
      const resolved = (url: string) => ({
        url,
        name: "share.mp4",
        size: 10,
        kind: "video" as const,
        provider: "nextcloud" as const,
      });
      vi.mocked(api.resolveMedia)
        .mockResolvedValueOnce(resolved(first))
        .mockResolvedValueOnce(resolved(second));
      usePlayerStore.setState({
        queue: [providerItem],
        currentId: providerItem.id,
      });

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(first), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      fireEvent.error(video);

      await waitFor(
        () =>
          expect(api.resolveMedia).toHaveBeenLastCalledWith(
            providerItem.url,
            true,
          ),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(second), { timeout: 3000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("transcodes unsupported media when the fallback is enabled", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: true,
        },
      });
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      const transcoded = "http://127.0.0.1:1/media/transcoded";
      vi.mocked(api.transcodeMedia).mockResolvedValue(transcoded);

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      // A direct-source codec-style error gets one proxy retry first.
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });

      // If the proxied source still reports the same error, transcode.
      fireEvent.error(video);

      await waitFor(
        () =>
          expect(api.transcodeMedia).toHaveBeenCalledWith(
            item.url,
            expect.any(String),
          ),
        { timeout: 3000 },
      );
      await waitFor(() => expect(video.src).toBe(transcoded), {
        timeout: 3000,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("surfaces an error when the transcoded source also fails", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      useAppStore.setState({
        settings: {
          ...useAppStore.getState().settings,
          transcodeMedia: true,
        },
      });
      const proxied = "http://127.0.0.1:1/media/proxy";
      vi.mocked(api.resolveMedia).mockResolvedValue({
        url: proxied,
        name: "clip.mp4",
        size: 10,
        kind: "video",
        provider: "pawchive",
      });
      const transcoded = "http://127.0.0.1:1/media/transcoded";
      vi.mocked(api.transcodeMedia).mockResolvedValue(transcoded);

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() => expect(video.src).toBe(item.url), { timeout: 3000 });
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      // Direct source fails, proxy fails, transcode runs and succeeds.
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(proxied), { timeout: 3000 });
      fireEvent.error(video);
      await waitFor(() => expect(video.src).toBe(transcoded), {
        timeout: 3000,
      });

      // The transcoded source fails the same way. An error with a retry must
      // surface instead of an endless loading spinner.
      fireEvent.error(video);
      const retry = await screen.findByRole("button", { name: "Retry" }, {
        timeout: 3000,
      });
      expect(retry).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers VLC on a decode failure and keeps retry available after a native error", async () => {
    device.mobile = true;
    const url = "http://127.0.0.1:1/media/download";
    const local = { ...localItem, offlineOnly: true };
    vi.mocked(api.localMediaUrl).mockResolvedValueOnce(url);
    vi.mocked(api.openInVlc).mockRejectedValueOnce(new Error("unplayable"));
    usePlayerStore.setState({ queue: [local], currentId: local.id, expanded: true });
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(url));
    Object.defineProperty(video, "error", { configurable: true, value: { code: 3 } });
    fireEvent.error(video);
    await screen.findByRole("button", { name: "Open in VLC" });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    const settings = useAppStore.getState().settings;
    act(() => useAppStore.setState({ settings: { ...settings, showVlcButton: false } }));
    expect(screen.queryByRole("button", { name: "Open in VLC" })).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    act(() => useAppStore.setState({ settings }));
    fireEvent.click(screen.getByRole("button", { name: "Open in VLC" }));
    await screen.findByRole("button", { name: "Retry" });
    expect(api.openInVlc).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(api.resolveMedia).not.toHaveBeenCalled();
  });

  it("retries source resolution when loading failed", async () => {
    vi.mocked(api.validateMedia)
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValue(item.url);

    render(<Player />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(retry);

    await waitFor(() => expect(api.validateMedia).toHaveBeenCalledTimes(2));
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
  });

  it("retries a downloaded file once before surfacing an error", async () => {
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_NETWORK: 2,
    });
    try {
      vi.mocked(api.localMediaUrl)
        .mockResolvedValueOnce("http://127.0.0.1:1/media/first")
        .mockResolvedValueOnce("http://127.0.0.1:1/media/second");
      usePlayerStore.setState({
        queue: [localItem],
        currentId: localItem.id,
        playing: true,
      });

      render(<Player />);
      const video = document.querySelector("video") as HTMLVideoElement;
      await waitFor(() =>
        expect(video.src).toBe("http://127.0.0.1:1/media/first"),
      );
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4 },
      });

      // A transient loopback failure must mint a fresh local URL and reload
      // instead of declaring a playable file unsupported.
      fireEvent.error(video);
      await waitFor(
        () =>
          expect(api.localMediaUrl).toHaveBeenCalledWith(localItem.localPath, {
            fresh: true,
          }),
        { timeout: 3000 },
      );
      await waitFor(() =>
        expect(video.src).toBe("http://127.0.0.1:1/media/second"),
        { timeout: 3000 },
      );
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores media errors that arrive while the item is still loading", async () => {
    let release: ((url: string) => void) | undefined;
    vi.mocked(api.localMediaUrl).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    usePlayerStore.setState({
      queue: [localItem],
      currentId: localItem.id,
      playing: true,
    });

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "error", {
      configurable: true,
      value: { code: 4 },
    });
    // The outgoing element errors while the fresh item's URL is still being
    // resolved. The queued item must not be failed by the stale error.
    fireEvent.error(video);

    await act(async () => {
      release?.("http://127.0.0.1:1/media/late");
    });
    await waitFor(() =>
      expect(video.src).toBe("http://127.0.0.1:1/media/late"),
      { timeout: 3000 },
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("restores the last playback position after metadata loads", async () => {
    render(<Player />);
    await waitFor(() =>
      expect(api.getProgress).toHaveBeenCalledWith("aa/bb/clip.mp4"),
    );
    const video = document.querySelector("video");
    expect(video).not.toBeNull();
    // The progress request and source resolution run independently. A real
    // metadata event cannot belong to this item until its URL is installed.
    await waitFor(() => expect(video?.src).toBe(item.url));
    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    fireEvent.loadedMetadata(video as HTMLVideoElement);
    await waitFor(() =>
      expect((video as HTMLVideoElement).currentTime).toBeCloseTo(30, 1),
    );
  });

  it("resumes cached progress after switching to another item", async () => {
    const next: QueueItem = {
      ...item,
      id: "patreon:1:3:/cc/dd/next.mp4",
      url: "https://file.pawchive.pw/data/cc/dd/next.mp4",
      filePath: "/cc/dd/next.mp4",
      fileName: "next.mp4",
      title: "Next video",
    };
    rememberProgress({
      filePath: "cc/dd/next.mp4",
      position: 40,
      duration: 120,
      updatedAt: 1700000000,
    });
    vi.mocked(api.validateMedia).mockImplementation(async (url) => url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);

    act(() => {
      usePlayerStore.setState({ queue: [item, next], currentId: next.id });
    });
    await waitFor(() => expect(video.src).toBe(next.url));

    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(video.currentTime).toBeCloseTo(40, 1));
  });

  it("pauses the outgoing track and ignores its metadata during a switch", async () => {
    const next = { ...item, id: "next", url: item.url + "?next", filePath: "next.mp4" };
    vi.mocked(api.getProgress).mockResolvedValue(null);
    let release!: (url: string) => void;
    vi.mocked(api.validateMedia)
      .mockResolvedValueOnce(item.url)
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);
    vi.mocked(video.pause).mockClear();
    vi.mocked(video.play).mockClear();
    act(() => usePlayerStore.setState({ queue: [item, next], currentId: next.id }));
    expect(video.pause).toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();
    Object.defineProperty(video, "duration", { configurable: true, value: 90 });
    fireEvent.loadedMetadata(video);
    expect(usePlayerStore.getState().duration).toBe(0);
    video.currentTime = 12;
    act(() => usePlayerStore.getState().seek(2));
    expect(video.currentTime).toBe(12);
    await act(async () => release(next.url));
    await waitFor(() => expect(video.src).toBe(next.url));
    Object.defineProperty(video, "currentSrc", { configurable: true, value: item.url });
    fireEvent.loadedMetadata(video);
    fireEvent.error(video);
    expect(api.resolveMedia).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().duration).toBe(0);
    Object.defineProperty(video, "currentSrc", { configurable: true, value: next.url });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(2);
    expect(usePlayerStore.getState().duration).toBe(90);
  });

  it("ignores late playback events from an outgoing queue item", async () => {
    const next: QueueItem = {
      ...item,
      id: "patreon:1:3:/cc/dd/next.mp4",
      url: "https://file.pawchive.pw/data/cc/dd/next.mp4",
      filePath: "/cc/dd/next.mp4",
      fileName: "next.mp4",
      title: "Next video",
    };
    vi.mocked(api.validateMedia).mockImplementation(async (url) => url);

    render(<Player />);
    const video = document.querySelector("video") as HTMLVideoElement;
    await waitFor(() => expect(video.src).toBe(item.url));

    act(() => {
      usePlayerStore.setState({ queue: [item, next], currentId: next.id });
    });
    await waitFor(() => expect(video.src).toBe(next.url));

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      value: 71,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    Object.defineProperty(video, "buffered", {
      configurable: true,
      value: { length: 1, end: () => 90 },
    });
    fireEvent.durationChange(video);
    fireEvent.timeUpdate(video);
    fireEvent.progress(video);

    expect(usePlayerStore.getState()).toMatchObject({
      currentTime: 0,
      duration: 0,
      buffered: 0,
    });
  });

  it("keeps a new save when a stale resume read completes", async () => {
    let finish!: () => void;
    const filePath = "aa/bb/clip.mp4";
    vi.mocked(api.getProgress).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ filePath, position: 20, duration: 120, updatedAt: 1 });
    }));
    render(<Player />);
    const video = document.querySelector("video")!;
    await waitFor(() => expect(video.src).toBe(item.url));
    fireEvent.loadedMetadata(video);
    Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
    video.currentTime = 48;
    window.dispatchEvent(new Event("pawchive:save-progress"));
    await act(async () => finish());
    expect(video.currentTime).toBe(48);
  });
});
