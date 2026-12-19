import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import type { ArchiveListing, DownloadRecord } from "../../../shared/types";
import { usePlayerStore } from "../../player/model/store";
import { DownloadsPage } from "./Downloads";

vi.mock("../../../shared/api", () => ({
  api: {
    listDownloads: vi.fn(),
    localMediaUrl: vi.fn(),
    setActiveMedia: vi.fn().mockResolvedValue(undefined),
    deleteDownload: vi.fn(),
    listArchive: vi.fn(),
    extractArchive: vi.fn(),
    getCreator: vi.fn(),
    listCreators: vi.fn(),
    listFavoriteCreators: vi.fn(),
    getCreatorDownloadPosts: vi.fn(),
    downloadCreatorPosts: vi.fn(),
  },
}));

function file(overrides: Partial<DownloadRecord>): DownloadRecord {
  return {
    id: "id",
    url: "https://file.example.org/data/x",
    filePath: "/downloads/Ada/x.jpg",
    fileName: "x.jpg",
    mediaKind: "image",
    title: "Post",
    creatorName: "Ada",
    service: "patreon",
    creatorId: "1",
    postId: "p1",
    playlistId: null,
    thumbnailUrl: null,
    totalBytes: 1024,
    downloadedBytes: 1024,
    status: "completed",
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const records = [
  file({ id: "c1", fileName: "page_1.jpg", filePath: "/downloads/Ada/page_1.jpg", title: "Comic", postId: "p1", createdAt: 10 }),
  file({ id: "c2", fileName: "page_2.jpg", filePath: "/downloads/Ada/page_2.jpg", title: "Comic", postId: "p1", createdAt: 10 }),
  file({ id: "s1", fileName: "sketch.png", filePath: "/downloads/Ada/sketch.png", title: "Sketches", postId: "p2", createdAt: 5 }),
  file({ id: "v1", fileName: "clip.mp4", filePath: "/downloads/Ada/clip.mp4", mediaKind: "video", title: "Sketches", postId: "p2", createdAt: 5 }),
  file({ id: "z1", fileName: "pack.zip", filePath: "/downloads/Ada/pack.zip", mediaKind: "document", title: "Sketches", postId: "p2", createdAt: 5 }),
  file({ id: "b1", creatorId: "2", creatorName: "Bea", fileName: "b.jpg", title: "Bea post", postId: "q1", createdAt: 3 }),
];

function wrapper(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("downloads library", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    window.location.hash = "";
    useAppStore.setState({ settings: DEFAULT_SETTINGS, toasts: [] });
    usePlayerStore.setState({ queue: [], currentId: null, playing: false });
    vi.mocked(api.listDownloads).mockResolvedValue(records);
    vi.mocked(api.localMediaUrl).mockImplementation(async (path) => "http://127.0.0.1/media" + path);
    vi.mocked(api.deleteDownload).mockResolvedValue(undefined);
  });

  it("opens on the library grouped by creator and opens a creator", async () => {
    wrapper(<DownloadsPage />);
    const ada = await screen.findByRole("button", { name: "Open Ada" });
    expect(api.listDownloads).toHaveBeenCalledWith(true);
    expect(within(ada).getByText(/2 posts · 5 files/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Bea" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Library" })).toHaveAttribute("aria-selected", "true");

    fireEvent.change(screen.getByLabelText("Search library"), { target: { value: "bea post" } });
    expect(screen.queryByRole("button", { name: "Open Ada" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Search library"), { target: { value: "" } });

    fireEvent.click(screen.getByRole("button", { name: "Open Ada" }));
    expect(window.location.hash).toBe("#/downloads/patreon/1");
  });

  it("groups a creator's files by post and the viewer continues into the next post", async () => {
    wrapper(<DownloadsPage creator={{ service: "patreon", creatorId: "1" }} />);
    const comic = await screen.findByRole("region", { name: "Comic" });
    expect(within(comic).getAllByRole("button", { name: /^View / })).toHaveLength(2);
    expect(screen.getByRole("region", { name: "Sketches" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Bea post" })).toBeNull();

    fireEvent.click(within(comic).getByRole("button", { name: "View page_2.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "Image viewer" });
    expect(within(viewer).getByText("Comic")).toBeInTheDocument();
    expect(within(viewer).getByText("2 / 3")).toBeInTheDocument();
    fireEvent.click(within(viewer).getByRole("button", { name: "Next image" }));
    await waitFor(() => expect(within(viewer).getByText("Sketches")).toBeInTheDocument());
    expect(within(viewer).getByText("3 / 3")).toBeInTheDocument();
  });

  it("filters kinds, shows all media and plays a post", async () => {
    wrapper(<DownloadsPage creator={{ service: "patreon", creatorId: "1" }} />);
    await screen.findByRole("region", { name: "Comic" });
    fireEvent.click(screen.getByRole("button", { name: "Videos 1" }));
    expect(screen.queryByRole("region", { name: "Comic" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All 5" }));

    fireEvent.click(screen.getByRole("tab", { name: "All media" }));
    expect(screen.getAllByRole("button", { name: /^(View|Play) / })).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "Open pack.zip" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Posts" }));

    fireEvent.click(screen.getByRole("button", { name: "Play all from Sketches" }));
    expect(usePlayerStore.getState().currentId).toBe("v1");
  });

  it("extracts a zip and browses its images", async () => {
    const before: ArchiveListing = {
      extracted: false,
      folder: null,
      totalBytes: 2048,
      skipped: 0,
      entries: [
        { relativePath: "art/02.png", name: "02.png", size: 1024, mediaKind: "image", path: null },
        { relativePath: "art/01.png", name: "01.png", size: 1024, mediaKind: "image", path: null },
      ],
    };
    const after: ArchiveListing = {
      ...before,
      extracted: true,
      folder: "/downloads/Ada/pack",
      entries: before.entries.map((entry) => ({ ...entry, path: "/downloads/Ada/pack/" + entry.relativePath })),
    };
    vi.mocked(api.listArchive).mockResolvedValue(before);
    vi.mocked(api.extractArchive).mockResolvedValue(after);
    wrapper(<DownloadsPage creator={{ service: "patreon", creatorId: "1" }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open pack.zip" }));
    expect(await screen.findByText("art/01.png")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Extract to browse/ }));
    await waitFor(() => expect(api.extractArchive).toHaveBeenCalledWith("z1"));
    const first = await screen.findByRole("button", { name: "View 01.png" });
    fireEvent.click(first);
    const viewer = await screen.findByRole("dialog", { name: "Image viewer" });
    expect(within(viewer).getByText("1 / 2")).toBeInTheDocument();
    expect(within(viewer).getByText("pack.zip")).toBeInTheDocument();
  });

  it("deletes every file of a post after confirming", async () => {
    wrapper(<DownloadsPage creator={{ service: "patreon", creatorId: "1" }} />);
    await screen.findByRole("region", { name: "Comic" });
    fireEvent.click(screen.getByRole("button", { name: "Delete Comic" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.deleteDownload).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.deleteDownload).mock.calls.map(([id]) => id).sort()).toEqual(["c1", "c2"]);
    await waitFor(() =>
      expect(useAppStore.getState().toasts.some((toast) => toast.title === "Deleted 2 files")).toBe(true),
    );
  });
});
