import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import type { DownloadRecord } from "../../../shared/types";
import { DOWNLOAD_SCHEDULES_KEY } from "../model/downloadSchedules";
import { DownloadsPage } from "./Downloads";

vi.mock("../../../shared/api", () => ({
  api: {
    pauseDownload: vi.fn(),
    prioritizeDownload: vi.fn(),
    downloadConcurrency: vi.fn().mockResolvedValue(1),
    listDownloads: vi.fn(),
    getCreator: vi.fn(),
    localMediaUrl: vi.fn(),
    setActiveMedia: vi.fn().mockResolvedValue(undefined),
    openDownloadsFolder: vi.fn(),
    clearCompletedDownloads: vi.fn(),
    clearAllDownloads: vi.fn(),
    retryDownload: vi.fn(),
    listCreators: vi.fn(),
    listFavoriteCreators: vi.fn(),
    getCreatorDownloadPosts: vi.fn(),
    downloadCreatorPosts: vi.fn(),
  },
}));

function record(overrides: Partial<DownloadRecord>): DownloadRecord {
  return {
    id: "a",
    url: "https://file.pawchive.pw/data/aa/bb/clip.mp4",
    filePath: "/tmp/clip.mp4",
    fileName: "clip.mp4",
    mediaKind: "video",
    title: "Active video",
    creatorName: "Ada",
    service: "patreon",
    creatorId: "1",
    postId: "2",
    playlistId: null,
    thumbnailUrl: null,
    totalBytes: 100,
    downloadedBytes: 50,
    status: "downloading",
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function wrapper(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

describe("downloads page", () => {
  beforeEach(() => {

    vi.clearAllMocks();
    window.localStorage.clear();
    // These tests cover the transfer list; the Library has its own tests.
    window.sessionStorage.setItem("pawchive-downloads-view", "transfers");
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, showOfflineLibrary: true },
      toasts: [],
    });
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "active", title: "Active video", createdAt: 3 }),
      record({
        id: "done",
        title: "Done audio",
        mediaKind: "audio",
        fileName: "done.mp3",
        status: "completed",
        downloadedBytes: 100,
        createdAt: 2,
      }),
      record({
        id: "failed",
        title: "Failed file",
        mediaKind: "document",
        fileName: "failed.pdf",
        status: "failed",
        error: "expired",
        createdAt: 1,
      }),
    ]);
    vi.mocked(api.localMediaUrl).mockResolvedValue("http://127.0.0.1/media");
    vi.mocked(api.openDownloadsFolder).mockResolvedValue(undefined);
    vi.mocked(api.clearCompletedDownloads).mockResolvedValue(1);
    vi.mocked(api.clearAllDownloads).mockResolvedValue(3);
    vi.mocked(api.retryDownload).mockResolvedValue(record({}));
    vi.mocked(api.listCreators).mockResolvedValue({
      items: [
        {
          id: "42",
          name: "Ada",
          service: "patreon",
          public_id: "ada",
          indexed: 1,
          updated: 2,
          favorited: 10,
          is_favorite: false,
          ever_imported: true,
        },
      ],
      offset: 0,
      total: 1,
      hasMore: false,
      synced: true,
    });
    vi.mocked(api.listFavoriteCreators).mockResolvedValue([]);
    vi.mocked(api.getCreatorDownloadPosts).mockResolvedValue({
      items: [],
      offset: 0,
      hasMore: false,
    });
    vi.mocked(api.downloadCreatorPosts).mockResolvedValue({
      posts: 0,
      queued: 0,
      skipped: 0,
      locked: 0,
      failed: 0,
      folder: "Ada",
    });
  });

  it("opens a local library of completed posts without online enrichment", async () => {
    wrapper(<DownloadsPage />);
    expect(screen.queryByLabelText("Simultaneous downloads")).toBeNull();
    expect(api.downloadConcurrency).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    expect(await screen.findByText("Done audio")).toBeInTheDocument();
    expect(api.listDownloads).toHaveBeenCalledWith(true);
    expect(screen.queryByText("Active video")).toBeNull();
    expect(screen.queryByText("Failed file")).toBeNull();
  });

  it("remembers each offline grouping across remounts and ignores invalid values", async () => {
    localStorage.setItem("pawchive-offline-grouping", "invalid");
    let view = wrapper(<DownloadsPage />);
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
      return screen.getByLabelText("Group by");
    };
    let select = await open();
    expect(select).toHaveValue("post");
    for (const value of ["creator", "none", "post"]) {
      fireEvent.change(select, { target: { value } });
      view.unmount();
      view = wrapper(<DownloadsPage />);
      select = await open();
      expect(select).toHaveValue(value);
    }
  });

  it("browses ungrouped offline images across posts in filtered sort order", async () => {
    const photo = (id: string, title: string, createdAt: number) => record({
      id, title, createdAt, creatorId: id, postId: id, mediaKind: "image",
      fileName: id + ".jpg", filePath: "/tmp/" + id + ".jpg", status: "completed",
    });
    vi.mocked(api.listDownloads).mockResolvedValue([
      photo("c", "Trip three", 5), photo("b", "Trip two", 2),
      record({ id: "video", title: "Trip video", status: "completed", createdAt: 3 }),
      photo("hidden", "Other", 4), photo("a", "Trip one", 1),
    ]);
    vi.mocked(api.localMediaUrl).mockImplementation(async path => "http://127.0.0.1/media" + path);
    localStorage.setItem("pawchive-offline-grouping", "none");
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    fireEvent.change(screen.getByLabelText("Search offline library"), { target: { value: "Trip" } });
    fireEvent.change(screen.getByLabelText("Sort downloads"), { target: { value: "oldest" } });
    fireEvent.click((await screen.findAllByRole("button", { name: "View image" }))[1]);
    await waitFor(() => expect(screen.getByAltText("Trip two")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/b.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    await waitFor(() => expect(screen.getByAltText("Trip three")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/c.jpg"));
    fireEvent.error(screen.getByAltText("Trip three"));
    expect(screen.getByText("This image could not be loaded")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    await waitFor(() => expect(screen.getByAltText("Trip two")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/b.jpg"));
  });

  it("browses completed downloaded images from the main list by swipe", async () => {
    const photo = (id: string, title: string, createdAt: number) => record({
      id, title, createdAt, mediaKind: "image", fileName: id + ".jpg",
      filePath: "/tmp/" + id + ".jpg", status: "completed", downloadedBytes: 100,
    });
    vi.mocked(api.listDownloads).mockResolvedValue([
      photo("new", "Newest photo", 5),
      record({ id: "pending", title: "Pending photo", mediaKind: "image", createdAt: 4 }),
      photo("mid", "Middle photo", 3),
      photo("old", "Oldest photo", 1),
    ]);
    vi.mocked(api.localMediaUrl).mockImplementation(async path => "http://127.0.0.1/media" + path);
    wrapper(<DownloadsPage />);
    const view = await screen.findByRole("button", { name: "View Middle photo" });
    // The list viewer resolves files itself. Only the four row thumbnails
    // look up a local URL; rows do not add a second lookup per image.
    expect(api.localMediaUrl).toHaveBeenCalledTimes(4);
    fireEvent.click(view);
    const viewer = await screen.findByRole("dialog", { name: "Image viewer" });
    await waitFor(() => expect(screen.getByAltText("Middle photo")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/mid.jpg"));
    expect(within(viewer).getByText("2 / 3")).toBeInTheDocument();
    fireEvent.touchStart(viewer, { touches: [{ clientX: 300, clientY: 200 }] });
    fireEvent.touchMove(viewer, { touches: [{ clientX: 200, clientY: 205 }] });
    fireEvent.touchEnd(viewer, { touches: [], changedTouches: [{ clientX: 180, clientY: 205 }] });
    await waitFor(() => expect(screen.getByAltText("Oldest photo")).toHaveAttribute("src", "http://127.0.0.1/media/tmp/old.jpg"));
    expect(within(viewer).getByText("3 / 3")).toBeInTheDocument();
  });

  it("groups offline files by service and creator, or filters and sorts a flat list", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "1", title: "Clip", status: "completed", createdAt: 3 }),
      record({ id: "2", title: "Song", postId: "3", status: "completed", mediaKind: "audio", createdAt: 2 }),
      record({ id: "3", title: "Other service", service: "fanbox", status: "completed" }),
      record({ id: "4", title: "Pending" }),
    ]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Offline library" }));
    await screen.findByText("Song");
    expect(document.querySelectorAll("summary")).toHaveLength(3);
    const grouping = screen.getByLabelText("Group by");
    fireEvent.change(grouping, { target: { value: "creator" } });
    expect(document.querySelectorAll("summary")).toHaveLength(2);
    fireEvent.click(screen.getByText(/patreon · 2 files/));
    expect(screen.getByText("Song")).toBeInTheDocument();
    fireEvent.change(grouping, { target: { value: "none" } });
    expect(document.querySelector("summary")).toBeNull();
    expect(screen.queryByText("Pending")).toBeNull();
    fireEvent.change(screen.getByLabelText("Sort downloads"), { target: { value: "oldest" } });
    expect(screen.getByText("Other service").compareDocumentPosition(screen.getByText("Clip")) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Filter by media type"), { target: { value: "audio" } });
    expect(screen.queryByText("Clip")).toBeNull();
    expect(screen.getByText("Song")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search offline library"), { target: { value: "clip title" } });
    expect(screen.getByText("No downloaded files match.")).toBeInTheDocument();
  });

  it("routes queue controls to the selected transfer", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "later", status: "queued" }),
      record({ id: "held", status: "paused" }),
    ]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByLabelText("Move to front of queue"));
    await waitFor(() => expect(api.prioritizeDownload).toHaveBeenCalledWith("later"));
    fireEvent.click(screen.getByLabelText("Resume download"));
    await waitFor(() => expect(api.retryDownload).toHaveBeenCalledWith("held"));
    fireEvent.click(screen.getByLabelText("Pause download"));
    await waitFor(() => expect(api.pauseDownload).toHaveBeenCalledWith("later"));
  });

  it("shows stats and filters by search and status", async () => {
    wrapper(<DownloadsPage />);

    expect(await screen.findByText("Active video")).toBeInTheDocument();
    expect(screen.getByText("Done audio")).toBeInTheDocument();
    expect(screen.getByText("Failed file")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Search downloads…"), {
      target: { value: "done" },
    });
    expect(screen.getByText("Done audio")).toBeInTheDocument();
    expect(screen.queryByText("Active video")).not.toBeInTheDocument();
    expect(screen.queryByText("Failed file")).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Search downloads…"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Completed 1" }));
    expect(screen.getByText("Done audio")).toBeInTheDocument();
    expect(screen.queryByText("Active video")).not.toBeInTheDocument();
    expect(screen.queryByText("Failed file")).not.toBeInTheDocument();
  });

  it("hides service labels in download rows when source tags are hidden", async () => {
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, hideSourceTags: true },
      toasts: [],
    });

    wrapper(<DownloadsPage />);

    expect(await screen.findByText("Active video")).toBeInTheDocument();
    expect(screen.queryByText(/Patreon/)).not.toBeInTheDocument();
    expect(screen.getByText(/clip\.mp4/)).toBeInTheDocument();
  });

  it("shows scheduled creator downloads", async () => {
    window.localStorage.setItem(
      DOWNLOAD_SCHEDULES_KEY,
      JSON.stringify([
        {
          id: "scheduled",
          creator: { service: "patreon", id: "42", name: "Ada" },
          filters: {
            fromDate: "",
            toDate: "",
            maxPosts: 50,
            keywords: [],
            mediaKinds: ["image", "video", "audio"],
            skipUnavailable: false,
            skipExisting: true,
            order: "newest",
          },
          frequency: "daily",
          time: "09:00",
          weekday: 1,
          enabled: true,
          createdAt: Date.now(),
          lastRunAt: null,
          nextRunAt: Date.now() + 3_600_000,
        },
      ]),
    );

    wrapper(<DownloadsPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Scheduled downloads" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Scheduled downloads",
    });
    expect(within(dialog).getByText("Ada")).toBeInTheDocument();
    expect(within(dialog).getByText(/Daily at 09:00/)).toBeInTheDocument();
  });

  it("leaves cancelled downloads alone when retrying failures", async () => {
    vi.mocked(api.listDownloads).mockResolvedValue([
      record({ id: "cancel", status: "cancelled" }),
      record({ id: "error", status: "failed" }),
    ]);
    wrapper(<DownloadsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry failed" }));
    await waitFor(() => expect(api.retryDownload).toHaveBeenCalledWith("error"));
    expect(api.retryDownload).not.toHaveBeenCalledWith("cancel");
  });

  it("retries all failed downloads and no longer shows Clear completed", async () => {
    wrapper(<DownloadsPage />);
    expect(await screen.findByText("Failed file")).toBeInTheDocument();

    expect(
      screen.queryByRole("button", { name: "Clear completed" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry failed" }));

    await waitFor(() =>
      expect(api.retryDownload).toHaveBeenCalledWith("failed"),
    );
  });

  it("explains that clearing downloads keeps the media files", async () => {
    wrapper(<DownloadsPage />);
    await screen.findByText("Active video");

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));

    expect(
      await screen.findByText(/Files already downloaded stay on disk/),
    ).toBeInTheDocument();
  });

  it("edits a scheduled creator download from its settings", async () => {
    window.localStorage.setItem(
      DOWNLOAD_SCHEDULES_KEY,
      JSON.stringify([
        {
          id: "scheduled",
          creator: { service: "patreon", id: "42", name: "Ada" },
          filters: {
            fromDate: "",
            toDate: "",
            maxPosts: 50,
            keywords: [],
            mediaKinds: ["image", "video", "audio"],
            skipUnavailable: false,
            skipExisting: true,
            order: "newest",
          },
          frequency: "daily",
          time: "09:00",
          weekday: 1,
          enabled: true,
          createdAt: Date.now(),
          lastRunAt: null,
          nextRunAt: Date.now() + 3_600_000,
        },
      ]),
    );

    wrapper(<DownloadsPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Scheduled downloads" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Schedule settings" }),
    );

    fireEvent.change(screen.getByLabelText("Time"), {
      target: { value: "18:30" },
    });
    fireEvent.click(
      screen.getByRole("switch", { name: "Skip already downloaded" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      const stored = JSON.parse(
        window.localStorage.getItem(DOWNLOAD_SCHEDULES_KEY) ?? "[]",
      );
      expect(stored[0].time).toBe("18:30");
      expect(stored[0].filters.skipExisting).toBe(false);
    });
  });

  it("includes today exactly once in creator date presets", async () => {
    wrapper(<DownloadsPage />);
    await screen.findByText("Active video");
    fireEvent.click(screen.getByRole("button", { name: "Choose creator" }));
    fireEvent.click(await screen.findByText("Ada"));
    for (const days of [30, 90]) {
      fireEvent.click(await screen.findByRole("button", { name: `Last ${days} days` }));
      const start = screen.getByLabelText("From date") as HTMLInputElement;
      const end = screen.getByLabelText("To date") as HTMLInputElement;
      // Date inputs expose UTC midnight for each selected calendar date.
      expect((end.valueAsNumber - start.valueAsNumber) / 86_400_000 + 1).toBe(days);
    }
  });

  it("opens the creator download dialog", async () => {
    wrapper(<DownloadsPage />);
    await screen.findByText("Active video");

    fireEvent.click(screen.getByRole("button", { name: "Choose creator" }));

    await waitFor(() =>
      expect(screen.getByText("Download from creator")).toBeInTheDocument(),
    );
    expect(
      screen.getByPlaceholderText("Search creators by name…"),
    ).toBeInTheDocument();
    expect(await screen.findByText("Ada")).toBeInTheDocument();
  });
});
