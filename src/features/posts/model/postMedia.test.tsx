import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import type { Attachment, PostDetail } from "../../../shared/types";
import {
  actionableMedia,
  attachmentSignature,
  availableImages,
  clearResolving,
  degradePostMedia,
  imageMedia,
  isArchiveAttachmentBlocked,
  loadPostMedia,
  mergePostMedia,
  playableMedia,
} from "./postMedia";
import { usePostMedia } from "./usePostMedia";

vi.mock("../../../shared/api", () => ({
  api: {
    getPost: vi.fn(),
    resolvePostAttachments: vi.fn(),
  },
}));

function attachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    name: "clip.mp4",
    path: "/clip.mp4",
    url: "https://cdn.example/clip.mp4",
    thumbnailUrl: null,
    kind: "video",
    provider: "pawchive",
    ext: "mp4",
    previewOnly: false,
    ...overrides,
  };
}

function postDetail(overrides: Partial<PostDetail> = {}): PostDetail {
  return {
    post: {
      id: "post-1",
      user: "creator-1",
      service: "patreon",
      title: "Post",
      content: "",
      embed: {},
      shared_file: false,
      added: 1,
      published: 1,
      edited: null,
      file: null,
      attachments: [],
      next: null,
      prev: null,
    },
    attachments: [],
    creator: null,
    next: null,
    prev: null,
    ...overrides,
  };
}

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("post media loader", () => {
  it("returns the fast detail without enriching when nothing is pending", async () => {
    const fast = postDetail({ attachments: [attachment()] });
    vi.mocked(api.getPost).mockResolvedValue(fast);

    const result = await loadPostMedia({
      queryClient: makeClient(),
      service: "patreon",
      creatorId: "creator-1",
      postId: "post-1",
    });

    expect(result).toBe(fast);
    expect(api.resolvePostAttachments).not.toHaveBeenCalled();
  });

  it("runs the enriched pass and keeps the fast post fields", async () => {
    const fast = postDetail({
      attachments: [attachment({ resolving: true })],
    });
    const resolved = [
      attachment({ name: "resolved.mp4", resolving: false }),
    ];
    vi.mocked(api.getPost).mockResolvedValue(fast);
    vi.mocked(api.resolvePostAttachments).mockResolvedValue(resolved);

    const result = await loadPostMedia({
      queryClient: makeClient(),
      service: "patreon",
      creatorId: "creator-1",
      postId: "post-1",
    });

    expect(result.attachments).toEqual(resolved);
    expect(result.post).toBe(fast.post);
    expect(api.resolvePostAttachments).toHaveBeenCalledWith(fast.attachments, {
      signal: expect.any(AbortSignal),
      service: "patreon",
      creatorId: "creator-1",
      postId: "post-1",
    });
  });

  it("reuses the enriched result for a second load", async () => {
    const client = makeClient();
    const fast = postDetail({
      attachments: [attachment({ resolving: true })],
    });
    vi.mocked(api.getPost).mockResolvedValue(fast);
    vi.mocked(api.resolvePostAttachments).mockResolvedValue([
      attachment({ resolving: false }),
    ]);

    await loadPostMedia({
      queryClient: client,
      service: "patreon",
      creatorId: "creator-1",
      postId: "post-1",
    });
    await loadPostMedia({
      queryClient: client,
      service: "patreon",
      creatorId: "creator-1",
      postId: "post-1",
    });

    expect(api.getPost).toHaveBeenCalledTimes(1);
    expect(api.resolvePostAttachments).toHaveBeenCalledTimes(1);
  });

  it("aborts enrichment only after both callers leave", async () => {
    const one = new AbortController();
    const two = new AbortController();
    const args = { queryClient: makeClient(), service: "patreon", creatorId: "1", postId: "2" };
    vi.mocked(api.getPost).mockResolvedValue(postDetail({ attachments: [attachment({ resolving: true })] }));
    vi.mocked(api.resolvePostAttachments).mockReturnValue(new Promise(() => {}));
    const first = loadPostMedia({ ...args, signal: one.signal });
    const second = loadPostMedia({ ...args, signal: two.signal });
    await waitFor(() => expect(api.resolvePostAttachments).toHaveBeenCalledTimes(1));
    const signal = vi.mocked(api.resolvePostAttachments).mock.calls[0][1]!.signal!;
    one.abort();
    expect(signal.aborted).toBe(false);
    two.abort();
    expect(signal.aborted).toBe(true);
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects before starting when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      loadPostMedia({
        queryClient: makeClient(),
        service: "patreon",
        creatorId: "creator-1",
        postId: "post-1",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(api.getPost).not.toHaveBeenCalled();
  });

  it("stops between passes when the signal aborts during the fast pass", async () => {
    const controller = new AbortController();
    vi.mocked(api.getPost).mockImplementation(async () => {
      controller.abort();
      return postDetail({
        attachments: [attachment({ resolving: true })],
      });
    });

    await expect(
      loadPostMedia({
        queryClient: makeClient(),
        service: "patreon",
        creatorId: "creator-1",
        postId: "post-1",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(api.resolvePostAttachments).not.toHaveBeenCalled();
  });

  it("propagates an enrichment failure", async () => {
    vi.mocked(api.getPost).mockResolvedValue(
      postDetail({ attachments: [attachment({ resolving: true })] }),
    );
    vi.mocked(api.resolvePostAttachments).mockRejectedValue(
      new Error("provider down"),
    );

    await expect(
      loadPostMedia({
        queryClient: makeClient(),
        service: "patreon",
        creatorId: "creator-1",
        postId: "post-1",
      }),
    ).rejects.toThrow("provider down");
  });
});

describe("post media hook", () => {
  it("shows the fast detail before the enriched attachments arrive", async () => {
    const fast = postDetail({
      attachments: [attachment({ resolving: true })],
    });
    const resolved = [
      attachment({ name: "resolved.mp4", resolving: false }),
    ];
    let release!: (value: Attachment[]) => void;
    const pending = new Promise<Attachment[]>((resolve) => {
      release = resolve;
    });
    vi.mocked(api.getPost).mockResolvedValue(fast);
    vi.mocked(api.resolvePostAttachments).mockReturnValue(pending);

    const { result } = renderHook(
      () => usePostMedia("patreon", "creator-1", "post-1"),
      { wrapper: makeWrapper(makeClient()) },
    );

    await waitFor(() => expect(result.current.detail).toBeDefined());
    expect(result.current.detail?.attachments[0].name).toBe("clip.mp4");
    expect(result.current.isFast).toBe(true);
    expect(result.current.isEnriching).toBe(true);

    await act(async () => {
      release(resolved);
      await pending;
    });

    await waitFor(() =>
      expect(result.current.detail?.attachments[0].name).toBe("resolved.mp4"),
    );
    expect(result.current.isFast).toBe(false);
    expect(result.current.isEnriching).toBe(false);
  });

  it("degrades to the fast attachments when enrichment fails", async () => {
    const fast = postDetail({
      attachments: [attachment({ resolving: true })],
    });
    vi.mocked(api.getPost).mockResolvedValue(fast);
    vi.mocked(api.resolvePostAttachments).mockRejectedValue(
      new Error("provider down"),
    );

    const { result } = renderHook(
      () => usePostMedia("patreon", "creator-1", "post-1"),
      { wrapper: makeWrapper(makeClient()) },
    );

    await waitFor(() => expect(result.current.enrichmentError).toBeTruthy());
    expect(result.current.detail?.attachments[0].resolving).toBe(false);
    expect(result.current.isFast).toBe(true);
    expect(result.current.isEnriching).toBe(false);
  });

  it("refetches attachments after an enrichment failure", async () => {
    const fast = postDetail({
      attachments: [attachment({ resolving: true })],
    });
    const resolved = [
      attachment({ name: "resolved.mp4", resolving: false }),
    ];
    vi.mocked(api.getPost).mockResolvedValue(fast);
    vi.mocked(api.resolvePostAttachments)
      .mockRejectedValueOnce(new Error("provider down"))
      .mockResolvedValueOnce(resolved);

    const { result } = renderHook(
      () => usePostMedia("patreon", "creator-1", "post-1"),
      { wrapper: makeWrapper(makeClient()) },
    );

    await waitFor(() => expect(result.current.enrichmentError).toBeTruthy());
    await act(async () => {
      await result.current.refetchAttachments();
    });
    await waitFor(() =>
      expect(result.current.detail?.attachments[0].name).toBe("resolved.mp4"),
    );
  });

  it("exposes an error when the fast pass fails", async () => {
    vi.mocked(api.getPost).mockRejectedValue(new Error("not found"));

    const { result } = renderHook(
      () => usePostMedia("patreon", "creator-1", "post-1"),
      { wrapper: makeWrapper(makeClient()) },
    );

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeTruthy();
    expect(result.current.detail).toBeUndefined();
  });

  it("retries the fast pass after an error", async () => {
    vi.mocked(api.getPost)
      .mockRejectedValueOnce(new Error("not found"))
      .mockResolvedValueOnce(postDetail({ attachments: [attachment()] }));

    const { result } = renderHook(
      () => usePostMedia("patreon", "creator-1", "post-1"),
      { wrapper: makeWrapper(makeClient()) },
    );

    await waitFor(() => expect(result.current.isError).toBe(true));
    await act(async () => {
      await result.current.refetchPost();
    });
    await waitFor(() => expect(result.current.detail).toBeDefined());
    expect(result.current.isError).toBe(false);
  });
});

describe("post media merge", () => {
  it("keeps the fast detail when there is no enriched result", () => {
    const fast = postDetail({ attachments: [attachment()] });
    expect(mergePostMedia(fast, undefined)).toBe(fast);
  });

  it("swaps in the enriched attachments and keeps the rest of the detail", () => {
    const fast = postDetail({ attachments: [attachment()] });
    const resolved = [attachment({ name: "resolved.mp4" })];
    const merged = mergePostMedia(fast, resolved);

    expect(merged?.post).toBe(fast.post);
    expect(merged?.attachments).toBe(resolved);
  });

  it("clears resolving markers without touching the other fields", () => {
    const pending = postDetail({
      attachments: [
        attachment({ resolving: true }),
        attachment({ name: "poster.jpg", kind: "image" }),
      ],
    });

    const degraded = degradePostMedia(pending);

    expect(degraded.attachments[0].resolving).toBe(false);
    expect(degraded.attachments[1]).toBe(pending.attachments[1]);
  });

  it("returns the same detail when there is nothing to clear", () => {
    const detail = postDetail({ attachments: [attachment()] });
    expect(degradePostMedia(detail)).toBe(detail);
    expect(clearResolving(detail.attachments)).toBe(detail.attachments);
  });
});

describe("post media selectors", () => {
  it("separates playable media from actionable media", () => {
    const playable = attachment();
    const locked = attachment({ name: "locked.mp4", locked: true });
    const unavailable = attachment({
      name: "gone.mp4",
      unavailable: true,
    });
    const audio = attachment({ name: "voice.mp3", kind: "audio" });
    const image = attachment({ name: "poster.jpg", kind: "image" });
    const all = [playable, locked, unavailable, audio, image];

    expect(playableMedia(all).map((item) => item.name)).toEqual([
      "clip.mp4",
      "locked.mp4",
      "gone.mp4",
      "voice.mp3",
    ]);
    expect(actionableMedia(all).map((item) => item.name)).toEqual([
      "clip.mp4",
      "voice.mp3",
    ]);
    expect(imageMedia(all).map((item) => item.name)).toEqual(["poster.jpg"]);
  });

  it("removes unavailable images from the comic set", () => {
    const image = attachment({ name: "poster.jpg", kind: "image" });
    const gone = attachment({
      name: "gone.jpg",
      kind: "image",
      unavailable: true,
    });

    expect(availableImages([image, gone])).toEqual([image]);
  });

  it("blocks only unimported Pawchive non-image files", () => {
    const kemono = postDetail({
      post: { ...postDetail().post, origin: "Kemono" },
    });
    const video = attachment();
    const image = attachment({ kind: "image" });

    expect(isArchiveAttachmentBlocked(kemono, video)).toBe(true);
    expect(isArchiveAttachmentBlocked(kemono, image)).toBe(false);
    expect(
      isArchiveAttachmentBlocked(kemono, { ...video, provider: "mega" }),
    ).toBe(false);
    expect(isArchiveAttachmentBlocked(postDetail(), video)).toBe(false);
  });

  it("builds the attachment signature from url and resolving state", () => {
    expect(
      attachmentSignature([
        attachment({ url: "https://cdn.example/a.mp4" }),
        attachment({
          url: "https://cdn.example/b.mp4",
          resolving: true,
        }),
      ]),
    ).toBe("https://cdn.example/a.mp4:0|https://cdn.example/b.mp4:1");
    expect(attachmentSignature(undefined)).toBe("");
  });
});
