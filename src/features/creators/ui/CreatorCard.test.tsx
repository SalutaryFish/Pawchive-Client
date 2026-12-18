import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CreatorSummary,
  PostDetail,
  PostSummary,
  QueueItem,
} from "../../../shared/types";
import { api } from "../../../shared/api";
import { usePlayerStore } from "../../player/model/store";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import { saveCreatorFilter } from "../../../shared/lib/creatorFilters";
import { useAppStore } from "../../../app/store";
import { acknowledgeFavorite, forgetFavorite } from "../model/favoriteUpdates";
import { CreatorCard } from "./CreatorCard";
import { PostCard } from "../../posts/ui/PostCard";

const creator: CreatorSummary = {
  id: "42",
  name: "Ada Lovelace",
  service: "patreon",
  public_id: "ada",
  indexed: 1700000000,
  updated: 1700000000,
  favorited: 1200,
};

const post: PostSummary = {
  id: "99",
  service: "fanbox",
  user: "7",
  creatorName: "Grace Hopper",
  title: "Sample post",
  excerpt: "A post excerpt",
  published: 1700000000,
  added: 1700000000,
  thumbnailUrl: null,
  attachmentCount: 2,
  mediaKinds: ["image", "video"],
  previewState: null,
  hasFull: true,
  imported: true,
  exceedsLimit: false,
  unavailable: false,
};

function wrapper(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("content cards", () => {
  it("checks changed favorites before announcing new posts", async () => {
    acknowledgeFavorite(creator.service, creator.id, 1699999999);
    const check = vi.spyOn(api, "getCreatorPosts").mockResolvedValue({
      items: [{ ...post, service: creator.service, user: creator.id, added: 1700000000 }],
      offset: 0, hasMore: false,
    });
    try {
      wrapper(<CreatorCard creator={{ ...creator, is_favorite: true }} />);
      expect(await screen.findByText("New posts")).toBeInTheDocument();
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      forgetFavorite(creator.service, creator.id);
    }
  });

  it("skips the favorite update badge and lookup when new post tags are hidden", () => {
    acknowledgeFavorite(creator.service, creator.id, 1699999999);
    const check = vi.spyOn(api, "getCreatorPosts").mockResolvedValue({
      items: [], offset: 0, hasMore: false,
    });
    try {
      useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, showNewPostTags: false } });
      wrapper(<CreatorCard creator={{ ...creator, is_favorite: true }} />);
      expect(screen.queryByText(/^(Updated|New posts)$/)).toBeNull();
      expect(check).not.toHaveBeenCalled();
    } finally {
      forgetFavorite(creator.service, creator.id);
    }
  });

  it("renders creator metadata and opens the profile", () => {
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, postCardSize: "small" },
    });
    wrapper(<CreatorCard creator={creator} />);
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("Patreon")).toBeInTheDocument();
    expect(screen.getByText("1.2k favorites")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Open Ada Lovelace"));
    expect(window.location.hash).toBe("#/creator/patreon/42");
  });

  it("shows the ASMR tag from a saved creator filter", () => {
    saveCreatorFilter("patreon", "42", {
      audioOnly: true,
      mediaFilter: "all",
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: [],
      asmr: true,
    });
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, postCardSize: "large" } });
    wrapper(<CreatorCard creator={creator} />);
    expect(screen.getByText("ASMR")).toBeInTheDocument();
    window.localStorage.removeItem("pawchive-creator-filter:patreon:42");
  });

  it("applies the selected post card size", () => {
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, postCardSize: "small" },
    });
    wrapper(<PostCard post={post} />);
    expect(document.querySelector('[data-card-size="small"]')).toBeTruthy();
    act(() => useAppStore.setState({ settings: DEFAULT_SETTINGS }));
  });

  it("renders post metadata and opens the post viewer", () => {
    wrapper(<PostCard post={post} />);
    expect(screen.getByText("Sample post")).toBeInTheDocument();
    expect(screen.getByText("Grace Hopper")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Open Sample post"));
    expect(window.location.hash).toBe("#/post/fanbox/7/99");
  });

  it("marks unimported posts and creators", () => {
    wrapper(
      <>
        <PostCard post={{ ...post, imported: false }} />
        <CreatorCard creator={{ ...creator, ever_imported: false }} />
      </>,
    );
    expect(
      screen.getByTitle("haven't archived this post yet"),
    ).toBeInTheDocument();
    expect(
      screen.getByTitle("haven't imported this creator yet"),
    ).toBeInTheDocument();
  });

  it("starts playback from the post preview play button", async () => {
    const detail = {
      post: {
        id: "99",
        user: "7",
        service: "fanbox",
        title: "Sample post",
        content: "",
        embed: {},
        attachments: [],
        file: null,
        added: 1700000000,
        published: 1700000000,
      },
      attachments: [
        {
          name: "clip.mp3",
          path: "/aa/bb/clip.mp3",
          url: "https://file.pawchive.pw/data/aa/bb/clip.mp3",
          thumbnailUrl: null,
          kind: "audio",
          provider: "pawchive",
          ext: "mp3",
          previewOnly: false,
        },
      ],
      creator: {
        id: "7",
        name: "Grace Hopper",
        service: "fanbox",
      },
      next: null,
      prev: null,
    } as unknown as PostDetail;
    const getPost = vi.spyOn(api, "getPost").mockResolvedValue(detail);
    usePlayerStore.setState({ queue: [], currentId: null, playing: false });

    wrapper(
      <PostCard post={{ ...post, mediaKinds: ["audio"], attachmentCount: 1 }} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Play Sample post" }));

    await waitFor(() => expect(usePlayerStore.getState().queue).toHaveLength(1));
    expect(getPost).toHaveBeenCalledWith(
      expect.objectContaining({ service: "fanbox", creatorId: "7", postId: "99" }),
    );
    expect(usePlayerStore.getState().queue[0]).toMatchObject({
      mediaKind: "audio",
      title: "Sample post",
      creatorName: "Grace Hopper",
    });
    usePlayerStore.setState({ queue: [], currentId: null, playing: false });
  });

  it("keeps the existing queue when the card play button is used", async () => {
    const existing: QueueItem = {
      id: "existing",
      url: "https://file.pawchive.pw/data/old/old.mp3",
      filePath: "/old/old.mp3",
      fileName: "old.mp3",
      mediaKind: "audio",
      title: "Old track",
      creatorName: "Ada",
      artwork: null,
      service: "patreon",
      creatorId: "1",
      postId: "2",
    };
    const detail = {
      post: {
        id: "99",
        user: "7",
        service: "fanbox",
        title: "Sample post",
        content: "",
        embed: {},
        attachments: [],
        file: null,
        added: 1700000000,
        published: 1700000000,
      },
      attachments: [
        {
          name: "clip.mp3",
          path: "/aa/bb/clip.mp3",
          url: "https://file.pawchive.pw/data/aa/bb/clip.mp3",
          thumbnailUrl: null,
          kind: "audio",
          provider: "pawchive",
          ext: "mp3",
          previewOnly: false,
        },
      ],
      creator: { id: "7", name: "Grace Hopper", service: "fanbox" },
      next: null,
      prev: null,
    } as unknown as PostDetail;
    vi.spyOn(api, "getPost").mockResolvedValue(detail);
    usePlayerStore.setState({
      queue: [existing],
      currentId: existing.id,
      playing: false,
      currentTime: 12,
      duration: 100,
      buffered: 0,
    });

    wrapper(
      <PostCard post={{ ...post, mediaKinds: ["audio"], attachmentCount: 1 }} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Play Sample post" }));

    await waitFor(() => expect(usePlayerStore.getState().queue).toHaveLength(2));
    expect(
      usePlayerStore.getState().queue.map((entry) => entry.fileName),
    ).toEqual(["old.mp3", "clip.mp3"]);
    usePlayerStore.setState({ queue: [], currentId: null, playing: false });
  });

  it("resolves provider attachments before starting card playback", async () => {
    const fast = {
      post: {
        id: "99",
        user: "7",
        service: "fanbox",
        title: "Provider post",
        content: "",
        embed: {},
        attachments: [],
        file: null,
        added: 1700000000,
        published: 1700000000,
      },
      attachments: [
        {
          name: "mega-link",
          path: "https://mega.nz/#P!protected",
          url: "https://mega.nz/#P!protected",
          thumbnailUrl: null,
          kind: "other",
          provider: "mega",
          ext: "",
          previewOnly: false,
          resolving: true,
        },
      ],
      creator: { id: "7", name: "Grace Hopper", service: "fanbox" },
      next: null,
      prev: null,
    } as unknown as PostDetail;
    vi.spyOn(api, "getPost").mockResolvedValue(fast);
    const resolve = vi.spyOn(api, "resolvePostAttachments").mockResolvedValue([
      {
        ...fast.attachments[0],
        name: "resolved.mp4",
        kind: "video",
        resolving: false,
      },
    ]);
    usePlayerStore.setState({ queue: [], currentId: null, playing: false });

    wrapper(
      <PostCard post={{ ...post, mediaKinds: ["video"], attachmentCount: 1 }} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Play Sample post" }));

    await waitFor(() => expect(usePlayerStore.getState().queue).toHaveLength(1));
    expect(resolve).toHaveBeenCalledWith(fast.attachments, {
      signal: expect.any(AbortSignal),
      service: "fanbox",
      creatorId: "7",
      postId: "99",
    });
    expect(usePlayerStore.getState().queue[0]).toMatchObject({
      fileName: "resolved.mp4",
      mediaKind: "video",
    });
    usePlayerStore.setState({ queue: [], currentId: null, playing: false });
  });

  it("hides file and source tags when configured", () => {
    useAppStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        postCardSize: "small",
        hideFileTags: true,
        hideSourceTags: true,
        hidePostPlayButton: true,
      },
    });
    wrapper(
      <>
        <PostCard
          post={{
            ...post,
            mediaKinds: ["audio", "video"],
            attachmentCount: 2,
          }}
        />
        <CreatorCard creator={creator} />
      </>,
    );

    expect(screen.queryByText("Patreon")).not.toBeInTheDocument();
    expect(screen.queryByTitle("audio")).not.toBeInTheDocument();
    expect(screen.queryByTitle("video")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Play Sample post" }),
    ).not.toBeInTheDocument();
    act(() => useAppStore.setState({ settings: DEFAULT_SETTINGS }));
  });

  it("hides the ASMR tag when source tags are hidden", () => {
    saveCreatorFilter("patreon", "42", {
      audioOnly: false,
      mediaFilter: "all",
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: [],
      asmr: true,
    });
    useAppStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        postCardSize: "small",
        hideSourceTags: true,
      },
    });
    wrapper(<CreatorCard creator={creator} />);
    expect(screen.queryByText("ASMR")).not.toBeInTheDocument();
    window.localStorage.removeItem("pawchive-creator-filter:patreon:42");
    act(() => useAppStore.setState({ settings: DEFAULT_SETTINGS }));
  });

  it("marks posts that exceed the archive size limit", () => {
    wrapper(<PostCard post={{ ...post, hasFull: false, exceedsLimit: true }} />);
    expect(
      screen.getByTitle(
        "Some files exceed the archive size limit and weren't saved",
      ),
    ).toBeInTheDocument();
  });
});
