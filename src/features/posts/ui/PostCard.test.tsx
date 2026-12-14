import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { usePlayerStore } from "../../player/model/store";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import { useAppStore } from "../../../app/store";
import type { PostSummary } from "../../../shared/types";
import { PostCard } from "./PostCard";

vi.mock("../../../shared/api", () => ({
  api: {
    getPost: vi.fn(),
    getPostSummary: vi.fn(),
  },
}));

const basePost: PostSummary = {
  id: "176606992",
  service: "patreon",
  user: "7825680",
  creatorName: "FUGTRUP",
  title: "Poster",
  excerpt: "",
  published: 1,
  added: 1,
  thumbnailUrl: null,
  attachmentCount: 2,
  mediaKinds: ["image"],
  mediaPending: true,
  hasCloudLinks: true,
  previewState: null,
  hasFull: true,
  imported: true,
  exceedsLimit: false,
  unavailable: false,
};

function renderCard(
  post: PostSummary,
  enrichMedia = false,
  resolveDriveInfo = false,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PostCard
        post={post}
        enrichMedia={enrichMedia}
        resolveDriveInfo={resolveDriveInfo}
      />
    </QueryClientProvider>,
  );
}

describe("post card media state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, postCardSize: "medium" },
      toasts: [],
    });
  });

  it("marks cloud links without fetching provider metadata", () => {
    renderCard(basePost);

    expect(api.getPostSummary).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Play/ })).toBeNull();
    expect(screen.getByTitle("image")).toBeInTheDocument();
    expect(screen.getByTitle("cloud drive")).toBeInTheDocument();
  });

  it("offers play when the post already has a playable kind", () => {
    renderCard({
      ...basePost,
      attachmentCount: 1,
      mediaKinds: ["video"],
      mediaPending: true,
    });

    expect(
      screen.getByRole("button", { name: "Play Poster" }),
    ).toBeInTheDocument();
    expect(screen.getByTitle("cloud drive")).toBeInTheDocument();
    expect(api.getPostSummary).not.toHaveBeenCalled();
  });

  it("grays out filtered cards without disabling them", () => {
    renderCard({ ...basePost, filteredOut: true });

    const card = screen.getByRole("link", { name: "Open Poster" });
    expect(card).toHaveAttribute("data-filtered-out", "true");
    expect(card).toHaveClass("opacity-50");
    expect(card).toHaveClass("grayscale");
  });

  it("does not create an observer for ordinary cards", () => {
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = observe;
        disconnect = vi.fn();
        unobserve = vi.fn();
      },
    );
    try {
      renderCard(basePost);
      expect(observe).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("creates the enrichment observer only for unresolved popular cards", () => {
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = observe;
        disconnect = vi.fn();
        unobserve = vi.fn();
      },
    );
    try {
      renderCard({ ...basePost, attachmentCount: 1, mediaKinds: [] }, true);
      expect(observe).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves a pending card in view when drive info is enabled", async () => {
    let callback: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(next: IntersectionObserverCallback) {
          callback = next;
        }
        observe = vi.fn();
        disconnect = vi.fn();
        unobserve = vi.fn();
      },
    );
    vi.mocked(api.getPostSummary).mockResolvedValue({
      ...basePost,
      attachmentCount: 1,
      mediaKinds: ["audio"],
      mediaPending: false,
    });
    try {
      renderCard(
        { ...basePost, attachmentCount: 1, mediaKinds: [], mediaPending: true },
        false,
        true,
      );
      expect(api.getPostSummary).not.toHaveBeenCalled();

      act(() =>
        callback?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        ),
      );

      await waitFor(() =>
        expect(api.getPostSummary).toHaveBeenCalledWith(
          expect.objectContaining({ resolveDriveInfo: true }),
        ),
      );
      expect(await screen.findByTitle("audio")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hides an unavailable popular card once its summary resolves", async () => {
    let callback: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(next: IntersectionObserverCallback) {
          callback = next;
        }
        observe = vi.fn();
        disconnect = vi.fn();
        unobserve = vi.fn();
      },
    );
    vi.mocked(api.getPostSummary).mockResolvedValue({
      ...basePost,
      unavailable: true,
    });
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, hideUnavailablePosts: true },
    });
    try {
      const { container } = renderCard(
        { ...basePost, attachmentCount: 1, mediaKinds: [] },
        true,
      );
      expect(container.querySelector("article")).not.toBeNull();
      act(() =>
        callback?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        ),
      );
      await waitFor(() =>
        expect(container.querySelector("article")).toBeNull(),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores the older play request when two cards resolve out of order", async () => {
    const detail = (id: string) => ({
      post: { ...basePost, id, content: "", embed: null, shared_file: false,
        edited: null, file: null, attachments: [] },
      attachments: [{
        url: "https://file.pawchive.pw/data/" + id, name: id, path: id,
        kind: "video" as const, provider: "pawchive" as const, thumbnailUrl: null,
        ext: "mp4", previewOnly: false,
      }],
      creator: null, next: null, prev: null,
    });
    let finish!: () => void;
    vi.mocked(api.getPost)
      .mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve(detail("first"));
      }))
      .mockResolvedValueOnce(detail("second"));
    for (const id of ["first", "second"]) {
      renderCard({ ...basePost, title: id, id, mediaKinds: ["video"] });
      fireEvent.click(screen.getByLabelText("Play " + id));
    }
    const current = () => {
      const { queue, currentId } = usePlayerStore.getState();
      return queue.find((entry) => entry.id === currentId)?.postId;
    };
    await waitFor(() => expect(current()).toBe("second"));
    await act(async () => finish());
    expect(current()).toBe("second");
  });
});
